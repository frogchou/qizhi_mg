import type { MigrationInterface, QueryRunner } from 'typeorm';

export class KnowledgeReceipts1765814400000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`CREATE TABLE task_knowledge_receipts (
      id bigserial PRIMARY KEY,
      attempt_id text NOT NULL REFERENCES task_attempts(id) ON DELETE CASCADE,
      tool text NOT NULL,
      digest text NOT NULL,
      pages text[] NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(attempt_id,tool,digest)
    )`);
  }
  async down(db:QueryRunner) {
    await db.query('DROP TABLE task_knowledge_receipts');
  }
}
