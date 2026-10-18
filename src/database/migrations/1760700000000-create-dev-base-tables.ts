import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Minimal stand-ins for the YouPass `users` and `submissions` tables so the service runs locally.
 * In the real monolith these tables already exist; the IF NOT EXISTS guards make this a no-op there.
 * Columns match the assumptions in docs/share-link-design.md (A3).
 */
export class CreateDevBaseTables1760700000000 implements MigrationInterface {
  name = 'CreateDevBaseTables1760700000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS users (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        display_name varchar(120) NOT NULL,
        status       varchar(16)  NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'suspended', 'deleted')),
        created_at   timestamptz  NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS submissions (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type            varchar(16) NOT NULL CHECK (type IN ('writing', 'speaking')),
        task_type       varchar(32) NOT NULL,
        prompt          text NOT NULL,
        content         text,
        overall_band    numeric(2,1),
        criteria_scores jsonb,
        feedback        text,
        graded_at       timestamptz,
        deleted_at      timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now()
      )`);
  }

  async down(): Promise<void> {
    // Intentionally empty: never drop tables that may belong to the main application
  }
}
