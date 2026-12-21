import { MigrationInterface, QueryRunner } from 'typeorm';

// Null for accounts created before terms acceptance was recorded; they are not forced to re-accept.
export class UserTermsAccepted1791450000006 implements MigrationInterface {
  name = 'UserTermsAccepted1791450000006';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "termsAcceptedAt" TIMESTAMPTZ;`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public.users DROP COLUMN IF EXISTS "termsAcceptedAt";`);
  }
}
