import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../users/user.entity';

// The live filter half of a research's paper pool; same shape as the chart filters.
export interface ResearchFilters {
  domain?: string;
  yearFrom?: number;
  yearTo?: number;
  field?: string;
  is_oa?: boolean;
  // Papers only, see WorksService SCHOLARLY_TYPES.
  scholarly?: boolean;
  search?: string;
}

export type ResearchItemKind = 'work' | 'author' | 'institution';

@Entity({ name: 'research', schema: 'public', synchronize: false })
export class Research {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 200 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  // Null = the pool is hand-picked works only.
  @Column({ type: 'jsonb', nullable: true })
  filters: ResearchFilters | null;

  // Frozen = the pool is this fixed id list (snapshot for reproducible figures);
  // picks and filters are kept but ignored until unfrozen.
  @Column({ type: 'timestamptz', nullable: true })
  frozenAt: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  frozenIds: string[] | null;

  @OneToMany(() => ResearchItem, (item) => item.research)
  items?: ResearchItem[];

  @OneToMany(() => ResearchShare, (share) => share.research)
  shares?: ResearchShare[];

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

// A work, author or institution saved to a research, by its lakehouse id.
@Entity({ name: 'research_items', schema: 'public', synchronize: false })
@Unique(['researchId', 'kind', 'refId'])
export class ResearchItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  researchId: string;

  @ManyToOne(() => Research, (r) => r.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'researchId' })
  research?: Research;

  @Column({ type: 'varchar', length: 20 })
  kind: ResearchItemKind;

  @Column({ type: 'varchar', length: 200 })
  refId: string;

  // Title/name cached when added, so lists render without a Trino round-trip.
  @Column({ type: 'varchar', length: 500 })
  label: string;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  addedAt: Date;
}

// Read-only access to a research for another user.
@Entity({ name: 'research_shares', schema: 'public', synchronize: false })
export class ResearchShare {
  @PrimaryColumn({ type: 'uuid' })
  researchId: string;

  @PrimaryColumn({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => Research, (r) => r.shares, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'researchId' })
  research?: Research;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user?: User;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
