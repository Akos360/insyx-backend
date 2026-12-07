import { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailVerification1791450000002 implements MigrationInterface {
  name = 'EmailVerification1791450000002';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS "verifyTokenHash" VARCHAR,
    ADD COLUMN IF NOT EXISTS "verifyTokenExpiresAt" TIMESTAMPTZ;

-- Login now requires a verified email. Accounts that existed before this rule
-- never got a verification link, so they are trusted instead of locked out.
UPDATE public.users SET "emailVerified" = TRUE WHERE "emailVerified" = FALSE;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
ALTER TABLE public.users
    DROP COLUMN IF EXISTS "verifyTokenHash",
    DROP COLUMN IF EXISTS "verifyTokenExpiresAt";
    `);
  }
}
