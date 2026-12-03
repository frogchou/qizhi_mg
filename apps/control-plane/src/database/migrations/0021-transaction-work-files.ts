import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TransactionWorkFiles1764345600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query('ALTER TABLE task_attempts ADD COLUMN transaction_work_files boolean NOT NULL DEFAULT false');
    await db.query('ALTER TABLE factory_transactions ADD COLUMN work_revision integer NOT NULL DEFAULT 0 CHECK(work_revision >= 0)');
    await db.query(`CREATE TABLE transaction_work_files (
      transaction_id uuid NOT NULL REFERENCES factory_transactions(id) ON DELETE CASCADE,
      path text NOT NULL, content bytea NOT NULL, sha256 text NOT NULL,
      PRIMARY KEY (transaction_id,path)
    )`);
    // The memory event is also the idempotency receipt, including before archive publication.
    await db.query(`CREATE UNIQUE INDEX transaction_work_revision ON transaction_memory(transaction_id,((snapshot->>'revision')::integer))
      WHERE kind='work_files_updated'`);
  }
  async down(db: QueryRunner) {
    // A code rollback can leave these additive columns and tables in place.
    // Do not destroy project data or leave journal revisions that a second upgrade could collide with.
    await db.query(`DO $$ BEGIN
      IF EXISTS(SELECT 1 FROM factory_transactions WHERE work_revision>0) THEN
        RAISE EXCEPTION 'Cannot downgrade transaction work files after a project revision has been committed';
      END IF;
    END $$`);
    await db.query('DROP INDEX transaction_work_revision');
    await db.query('DROP TABLE transaction_work_files');
    await db.query('ALTER TABLE factory_transactions DROP COLUMN work_revision');
    await db.query('ALTER TABLE task_attempts DROP COLUMN transaction_work_files');
  }
}
