import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AccessTokenPayload } from '../auth/auth.types';
import { ScatterQueryDto } from '../works/dto/chart-filter.dto';
import { ResearchService, RESEARCH_SERIES, type ResearchSeries } from './research.service';
import {
  AddResearchItemDto,
  CreateResearchDto,
  PoolWorksQueryDto,
  ShareResearchDto,
  UpdateResearchDto,
  UpdateResearchItemDto,
} from './dto/research.dto';

type AuthedRequest = Request & { user?: AccessTokenPayload };

/**
 * A user's saved research workspaces (notes/RESEARCH_PLAN.md). Reads are open to
 * the owner and to users it's shared with; every write is owner-only.
 */
@ApiTags('research')
@UseGuards(AuthGuard)
@Controller('research')
export class ResearchController {
  constructor(private readonly research: ResearchService) {}

  @Get()
  @ApiOperation({ summary: 'My researches, newest activity first, with item counts' })
  list(@Req() req: AuthedRequest) {
    return this.research.list(req.user!.sub);
  }

  @Post()
  create(@Req() req: AuthedRequest, @Body() dto: CreateResearchDto) {
    return this.research.create(req.user!.sub, dto);
  }

  @Get(':id')
  detail(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.detail(req.user!.sub, id);
  }

  @Patch(':id')
  update(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateResearchDto,
  ) {
    return this.research.update(req.user!.sub, id, dto);
  }

  @Delete(':id')
  remove(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.remove(req.user!.sub, id);
  }

  @Post(':id/items')
  @ApiOperation({ summary: 'Save a work, author or institution to the research (idempotent)' })
  addItem(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddResearchItemDto,
  ) {
    return this.research.addItem(req.user!.sub, id, dto);
  }

  @Patch(':id/items/:itemId')
  updateItem(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateResearchItemDto,
  ) {
    return this.research.updateItem(req.user!.sub, id, itemId, dto);
  }

  @Delete(':id/items/:itemId')
  removeItem(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ) {
    return this.research.removeItem(req.user!.sub, id, itemId);
  }

  @Get(':id/works')
  @ApiOperation({ summary: "The research pool's works, most cited first" })
  works(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: PoolWorksQueryDto,
  ) {
    return this.research.poolWorks(req.user!.sub, id, q.limit, q.offset);
  }

  @Get(':id/institutions')
  @ApiOperation({
    summary: "Institutions of the pool's works plus saved institutions, for the map",
  })
  institutions(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.institutions(req.user!.sub, id);
  }

  @Get(':id/stats/:series')
  @ApiOperation({ summary: 'A /works/stats/* series computed over the research pool' })
  stats(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('series') series: string,
    @Query() q: ScatterQueryDto,
  ) {
    if (!(RESEARCH_SERIES as readonly string[]).includes(series))
      throw new BadRequestException('Unknown series');
    return this.research.stats(req.user!.sub, id, series as ResearchSeries, q);
  }

  @Post(':id/freeze')
  @ApiOperation({
    summary: 'Snapshot the current pool as a fixed paper list (reproducible figures)',
  })
  freeze(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.freeze(req.user!.sub, id);
  }

  @Delete(':id/freeze')
  unfreeze(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.unfreeze(req.user!.sub, id);
  }

  @Get(':id/shares')
  listShares(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.listShares(req.user!.sub, id);
  }

  // The answer says whether an email has an account, so keep the rate low
  // enough that checking a list of emails is impractical.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/shares')
  @ApiOperation({ summary: 'Give another Insyx account read-only access' })
  share(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShareResearchDto,
  ) {
    return this.research.share(req.user!.sub, id, dto.email);
  }

  @Delete(':id/shares/:userId')
  unshare(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.research.unshare(req.user!.sub, id, userId);
  }

  @Get(':id/export.csv')
  @ApiOperation({ summary: "The pool's works as CSV" })
  async exportCsv(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { name, csv } = await this.research.exportCsv(req.user!.sub, id);
    const file =
      name
        .replace(/[^A-Za-z0-9 _-]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .slice(0, 80) || 'research';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="insyx-${file}.csv"`);
    res.send(csv);
  }

  @Get(':id/citations')
  @ApiOperation({ summary: 'What BibTeX needs for each pool work (the frontend builds the .bib)' })
  citations(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.research.citations(req.user!.sub, id);
  }
}
