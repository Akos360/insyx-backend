import { MigrationInterface, QueryRunner } from 'typeorm';

export class ResearchFreezeShare1791450000004 implements MigrationInterface {
  name = 'ResearchFreezeShare1791450000004';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
ALTER TABLE public.research
    ADD COLUMN IF NOT EXISTS "frozenAt" TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS "frozenIds" JSONB;

CREATE TABLE IF NOT EXISTS public.research_shares (
    "researchId"  UUID NOT NULL REFERENCES public.research(id) ON DELETE CASCADE,
    "userId"      UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY ("researchId", "userId")
);
CREATE INDEX IF NOT EXISTS "IDX_research_shares_userId" ON public.research_shares ("userId");
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
DROP TABLE IF EXISTS public.research_shares;
ALTER TABLE public.research DROP COLUMN IF EXISTS "frozenAt", DROP COLUMN IF EXISTS "frozenIds";
    `);
  }
}
