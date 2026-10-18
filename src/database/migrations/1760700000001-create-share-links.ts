import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateShareLinks1760700000001 implements MigrationInterface {
  name = 'CreateShareLinks1760700000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE share_link_status AS ENUM ('active', 'disabled', 'deleted')`);
    await queryRunner.query(`
      CREATE TABLE share_links (
        id                  varchar(11)       NOT NULL,
        submission_id       uuid              NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
        owner_id            uuid              NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status              share_link_status NOT NULL DEFAULT 'active',
        version             bigint            NOT NULL DEFAULT 1,
        view_count          bigint            NOT NULL DEFAULT 0,
        unique_viewers      integer           NOT NULL DEFAULT 0,
        unique_viewers_hll  bytea,
        created_at          timestamptz       NOT NULL DEFAULT now(),
        updated_at          timestamptz       NOT NULL DEFAULT now(),
        disabled_at         timestamptz,
        deleted_at          timestamptz,
        CONSTRAINT share_links_pkey PRIMARY KEY (id),
        CONSTRAINT chk_share_links_id_format CHECK (id ~ '^[0-9A-Za-z]{11}$'),
        CONSTRAINT chk_share_links_deleted_at CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
      )`);
    // At most one non-deleted (active | disabled) link per submission
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_share_links_submission_live
        ON share_links (submission_id) WHERE status <> 'deleted'`);
    await queryRunner.query(`
      CREATE INDEX idx_share_links_owner_created ON share_links (owner_id, created_at DESC)`);
    // Idempotency ledger for the view-count flush job
    await queryRunner.query(`
      CREATE TABLE share_link_view_flushes (
        batch_id   uuid PRIMARY KEY,
        flushed_at timestamptz NOT NULL DEFAULT now()
      )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE share_link_view_flushes`);
    await queryRunner.query(`DROP TABLE share_links`);
    await queryRunner.query(`DROP TYPE share_link_status`);
  }
}
