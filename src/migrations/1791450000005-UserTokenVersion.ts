import { MigrationInterface, QueryRunner } from 'typeorm';

/** Persists refresh-token revocation (logout, password change, "log out everywhere") across restarts. */
export class UserTokenVersion1791450000005 implements MigrationInterface {
  name = 'UserTokenVersion1791450000005';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public.users DROP COLUMN IF EXISTS "tokenVersion";`);
  }
}
