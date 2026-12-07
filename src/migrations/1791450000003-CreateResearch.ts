import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateResearch1791450000003 implements MigrationInterface {
  name = 'CreateResearch1791450000003';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
CREATE TABLE IF NOT EXISTS public.research (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "userId"      UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name          VARCHAR(200) NOT NULL,
    description   TEXT,
    notes         TEXT,
    filters       JSONB,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT now(),
    "updatedAt"   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_research_userId" ON public.research ("userId");

CREATE TABLE IF NOT EXISTS public.research_items (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "researchId"  UUID NOT NULL REFERENCES public.research(id) ON DELETE CASCADE,
    kind          VARCHAR(20) NOT NULL CHECK (kind IN ('work', 'author', 'institution')),
    "refId"       VARCHAR(200) NOT NULL,
    label         VARCHAR(500) NOT NULL,
    note          TEXT,
    "addedAt"     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "UQ_research_items_ref" UNIQUE ("researchId", kind, "refId")
);
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
DROP TABLE IF EXISTS public.research_items;
DROP TABLE IF EXISTS public.research;
    `);
  }
}
