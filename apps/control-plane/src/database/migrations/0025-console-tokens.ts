import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ConsoleTokens1764691200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE console_tokens (
      id text PRIMARY KEY, secret_hash text UNIQUE,
      role text NOT NULL CHECK (role IN ('admin','user')),
      name text NOT NULL, purpose text NOT NULL DEFAULT '',
      expires_at timestamptz, enabled boolean NOT NULL DEFAULT true,
      dataset_ids text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((secret_hash IS NULL) = (id = 'bootstrap-admin'))
    )`);
    await db.query("INSERT INTO console_tokens (id,role,name,purpose) VALUES ('bootstrap-admin','admin','初始管理员','现有中台管理凭证')");
    await db.query('ALTER TABLE tasks ADD COLUMN owner_token_id text REFERENCES console_tokens(id)');
    await db.query('CREATE INDEX tasks_owner_created_idx ON tasks(owner_token_id, created_at DESC)');
  }

  async down(db: QueryRunner) {
    await db.query('ALTER TABLE tasks DROP COLUMN owner_token_id');
    await db.query('DROP TABLE console_tokens');
  }
}
