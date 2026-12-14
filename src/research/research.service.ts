import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';
import { Research, ResearchItem, ResearchShare, type ResearchFilters } from './research.entity';
import { UsersService } from '../users/users.service';
import {
  WorksService,
  MAX_POOL_IDS,
  type WorkFilters,
  type WorkPool,
} from '../works/works.service';
import type {
  AddResearchItemDto,
  CreateResearchDto,
  UpdateResearchDto,
  UpdateResearchItemDto,
} from './dto/research.dto';

// Same names as /works/stats/*.
export const RESEARCH_SERIES = [
  'by-year',
  'by-field',
  'by-type',
  'by-country',
  'scatter',
  'oa-ratio',
  'type-period',
  'apc',
  'apc-citations',
  'topic-trends',
  'emerging-topics',
] as const;
export type ResearchSeries = (typeof RESEARCH_SERIES)[number];

// The frozen id list can be 5,000 ids long: send only its size to clients.
function publicFields(r: Research) {
  const { frozenIds, ...rest } = r;
  return { ...rest, frozenCount: frozenIds ? frozenIds.length : null };
}

function assertNotFrozen(r: Research) {
  if (r.frozenIds)
    throw new BadRequestException('This research is frozen: unfreeze it to change its paper pool');
}

// No filter left = null: the pool is hand-picked works only, not the whole corpus.
export function normalizeFilters(f: ResearchFilters | null | undefined): ResearchFilters | null {
  if (!f) return null;
  const out: ResearchFilters = {};
  if (f.domain) out.domain = f.domain;
  if (f.yearFrom !== undefined && f.yearFrom !== null) out.yearFrom = f.yearFrom;
  if (f.yearTo !== undefined && f.yearTo !== null) out.yearTo = f.yearTo;
  if (f.field) out.field = f.field;
  if (f.is_oa !== undefined && f.is_oa !== null) out.is_oa = f.is_oa;
  if (f.scholarly) out.scholarly = true;
  if (f.search?.trim()) out.search = f.search.trim();
  if (out.yearFrom !== undefined && out.yearTo !== undefined && out.yearFrom > out.yearTo) {
    throw new BadRequestException('yearFrom must not be after yearTo');
  }
  return Object.keys(out).length > 0 ? out : null;
}

@Injectable()
export class ResearchService {
  constructor(
    @InjectRepository(Research) private readonly researches: Repository<Research>,
    @InjectRepository(ResearchItem) private readonly items: Repository<ResearchItem>,
    @InjectRepository(ResearchShare) private readonly shares: Repository<ResearchShare>,
    private readonly works: WorksService,
    private readonly users: UsersService,
  ) {}

  // Owned and shared-with-me researches, newest activity first.
  async list(userId: string) {
    const own = await this.researches.find({ where: { userId } });
    const sharedLinks = await this.shares.find({ where: { userId } });
    const shared = sharedLinks.length
      ? await this.researches.find({ where: { id: In(sharedLinks.map((s) => s.researchId)) } })
      : [];
    const rows = [
      ...own.map((r) => ({ r, role: 'owner' as const })),
      ...shared.map((r) => ({ r, role: 'viewer' as const })),
    ].sort((a, b) => +new Date(b.r.updatedAt) - +new Date(a.r.updatedAt));
    if (rows.length === 0) return [];
    const ownerEmails = await this.ownerEmails(shared);
    const counts = await this.items
      .createQueryBuilder('i')
      .select('i.researchId', 'researchId')
      .addSelect('i.kind', 'kind')
      .addSelect('COUNT(*)', 'count')
      .where('i.researchId IN (:...ids)', { ids: rows.map(({ r }) => r.id) })
      .groupBy('i.researchId')
      .addGroupBy('i.kind')
      .getRawMany<{ researchId: string; kind: string; count: string }>();
    return rows.map(({ r, role }) => {
      const c = (kind: string) =>
        Number(counts.find((x) => x.researchId === r.id && x.kind === kind)?.count ?? 0);
      return {
        ...publicFields(r),
        role,
        ownerEmail: role === 'viewer' ? (ownerEmails.get(r.userId) ?? null) : null,
        counts: { work: c('work'), author: c('author'), institution: c('institution') },
      };
    });
  }

  async create(userId: string, dto: CreateResearchDto) {
    return publicFields(
      await this.researches.save(
        this.researches.create({
          userId,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          notes: null,
          filters: normalizeFilters(dto.filters),
          frozenAt: null,
          frozenIds: null,
        }),
      ),
    );
  }

  // Someone else's research is a 404, not a 403: its existence isn't revealed.
  async getOwned(userId: string, id: string): Promise<Research> {
    const r = await this.researches.findOne({ where: { id, userId } });
    if (!r) throw new NotFoundException('Research not found');
    return r;
  }

  // Owner or a user it's shared with; anyone else gets the same 404.
  async getReadable(
    userId: string,
    id: string,
  ): Promise<{ research: Research; role: 'owner' | 'viewer' }> {
    const r = await this.researches.findOne({ where: { id } });
    if (r?.userId === userId) return { research: r, role: 'owner' };
    if (r && (await this.shares.findOne({ where: { researchId: id, userId } })))
      return { research: r, role: 'viewer' };
    throw new NotFoundException('Research not found');
  }

  async detail(userId: string, id: string) {
    const { research: r, role } = await this.getReadable(userId, id);
    const items = await this.items.find({ where: { researchId: id }, order: { addedAt: 'DESC' } });
    const ownerEmail =
      role === 'viewer' ? ((await this.ownerEmails([r])).get(r.userId) ?? null) : null;
    return { ...publicFields(r), role, ownerEmail, items };
  }

  async update(userId: string, id: string, dto: UpdateResearchDto) {
    const r = await this.getOwned(userId, id);
    if (dto.name !== undefined) r.name = dto.name.trim();
    if (dto.description !== undefined) r.description = dto.description?.trim() || null;
    if (dto.notes !== undefined) r.notes = dto.notes || null;
    if (dto.filters !== undefined) {
      assertNotFrozen(r);
      r.filters = normalizeFilters(dto.filters);
    }
    return publicFields(await this.researches.save(r));
  }

  async remove(userId: string, id: string) {
    const r = await this.getOwned(userId, id);
    await this.researches.remove(r);
    return { success: true as const };
  }

  // Idempotent: adding an already saved item returns the existing row.
  async addItem(userId: string, id: string, dto: AddResearchItemDto) {
    const r = await this.getOwned(userId, id);
    if (dto.kind === 'work') assertNotFrozen(r);
    const existing = await this.items.findOne({
      where: { researchId: id, kind: dto.kind, refId: dto.refId },
    });
    if (existing) return existing;
    if (dto.kind === 'work') {
      const works = await this.items.count({ where: { researchId: id, kind: 'work' } });
      if (works >= MAX_POOL_IDS)
        throw new BadRequestException(
          `A research holds at most ${MAX_POOL_IDS} hand-picked papers`,
        );
    }
    const saved = await this.items.save(
      this.items.create({
        researchId: id,
        kind: dto.kind,
        refId: dto.refId,
        label: dto.label.trim(),
        note: null,
      }),
    );
    await this.touch(id);
    return saved;
  }

  async updateItem(userId: string, id: string, itemId: string, dto: UpdateResearchItemDto) {
    const item = await this.getOwnedItem(userId, id, itemId);
    if (dto.note !== undefined) item.note = dto.note || null;
    return this.items.save(item);
  }

  async removeItem(userId: string, id: string, itemId: string) {
    const item = await this.getOwnedItem(userId, id, itemId);
    if (item.kind === 'work') assertNotFrozen(await this.getOwned(userId, id));
    await this.items.remove(item);
    await this.touch(id);
    return { success: true as const };
  }

  async poolWorks(userId: string, id: string, limit?: number, offset?: number) {
    const pool = await this.pool(userId, id);
    return this.works.poolWorks(pool, limit, offset);
  }

  // One /works/stats/* series over the pool, narrowed by the usual chart filters.
  async stats(
    userId: string,
    id: string,
    series: ResearchSeries,
    q: WorkFilters & { periods?: string; limit?: number },
  ) {
    const pool = await this.pool(userId, id);
    const f: WorkFilters = {
      yearFrom: q.yearFrom,
      yearTo: q.yearTo,
      field: q.field,
      is_oa: q.is_oa,
      scholarly: q.scholarly,
      domain: q.domain,
      pool,
    };
    switch (series) {
      case 'by-year':
        return this.works.statsByYear(f);
      case 'by-field':
        return this.works.statsByField(f);
      case 'by-type':
        return this.works.statsByType(f);
      case 'by-country':
        return this.works.statsByCountry(f);
      case 'scatter':
        return this.works.scatterSample(f, q.limit);
      case 'oa-ratio':
        return this.works.oaRatioByYear(f);
      case 'type-period':
        return this.works.typePeriodStats(f, q.periods);
      case 'apc':
        return this.works.apcByPublisher(f);
      case 'apc-citations':
        return this.works.citationsByApcBand(f);
      case 'topic-trends':
        return this.works.topicTrends(f);
      case 'emerging-topics':
        return this.works.emergingTopics(f);
    }
  }

  async institutions(userId: string, id: string) {
    const pool = await this.pool(userId, id);
    const saved = await this.items.find({ where: { researchId: id, kind: 'institution' } });
    const savedIds = new Set(saved.map((s) => s.refId));
    const rows = await this.works.poolInstitutions(pool, [...savedIds]);
    return rows.map((r) => ({ ...r, saved: savedIds.has(r.id) }));
  }

  // A fixed id list, so later data imports don't change the figures.
  async freeze(userId: string, id: string) {
    const r = await this.getOwned(userId, id);
    if (r.frozenIds) return publicFields(r);
    const ids = await this.works.poolIds(await this.livePool(r));
    if (ids.length > MAX_POOL_IDS) {
      throw new BadRequestException(
        `Only pools of up to ${MAX_POOL_IDS} papers can be frozen; narrow the filters first`,
      );
    }
    r.frozenIds = ids;
    r.frozenAt = new Date();
    return publicFields(await this.researches.save(r));
  }

  async unfreeze(userId: string, id: string) {
    const r = await this.getOwned(userId, id);
    r.frozenIds = null;
    r.frozenAt = null;
    return publicFields(await this.researches.save(r));
  }

  async listShares(userId: string, id: string) {
    await this.getOwned(userId, id);
    const rows = await this.shares.find({
      where: { researchId: id },
      relations: { user: true },
      order: { createdAt: 'ASC' },
    });
    return rows.map((s) => ({
      userId: s.userId,
      email: s.user?.email ?? '',
      name: s.user?.name ?? null,
      createdAt: s.createdAt,
    }));
  }

  // Owner only, so revealing that an account is missing is fine here.
  async share(userId: string, id: string, email: string) {
    await this.getOwned(userId, id);
    const target = await this.users.findByEmail(email.trim().toLowerCase());
    if (!target)
      throw new NotFoundException('No Insyx account uses that email; they need to register first');
    if (target.id === userId) throw new BadRequestException('You already own this research');
    if (await this.shares.findOne({ where: { researchId: id, userId: target.id } })) {
      throw new ConflictException('Already shared with that account');
    }
    await this.shares.save(this.shares.create({ researchId: id, userId: target.id }));
    return { userId: target.id, email: target.email, name: target.name };
  }

  async unshare(userId: string, id: string, targetUserId: string) {
    await this.getOwned(userId, id);
    await this.shares.delete({ researchId: id, userId: targetUserId });
    return { success: true as const };
  }

  async exportCsv(userId: string, id: string) {
    const { research } = await this.getReadable(userId, id);
    return {
      name: research.name,
      csv: await this.works.exportCsv({ pool: await this.pool(userId, id) }),
    };
  }

  async citations(userId: string, id: string) {
    return this.works.poolCitations(await this.pool(userId, id));
  }

  private async pool(userId: string, id: string): Promise<WorkPool> {
    const { research } = await this.getReadable(userId, id);
    return this.livePool(research);
  }

  private async livePool(r: Research): Promise<WorkPool> {
    if (r.frozenIds) return { ids: r.frozenIds, filters: null };
    const id = r.id;
    const picked = await this.items.find({
      where: { researchId: id, kind: 'work' },
      select: { refId: true },
    });
    return { ids: picked.map((p) => p.refId), filters: r.filters };
  }

  private async ownerEmails(rows: Research[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const ownerId of new Set(rows.map((r) => r.userId))) {
      const u = await this.users.findById(ownerId);
      if (u) out.set(ownerId, u.email);
    }
    return out;
  }

  private async getOwnedItem(userId: string, id: string, itemId: string) {
    await this.getOwned(userId, id);
    const item = await this.items.findOne({ where: { id: itemId, researchId: id } });
    if (!item) throw new NotFoundException('Item not found');
    return item;
  }

  // Lists sort by updatedAt, so adding/removing an item bumps the research to the top.
  private async touch(id: string) {
    await this.researches.update({ id }, { updatedAt: new Date() });
  }
}
