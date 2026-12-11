import type {MigrationInterface,QueryRunner} from 'typeorm';

export class EmailIntakeQueue1765296000000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`CREATE TABLE email_inbox (
      message_key text PRIMARY KEY, binding_id uuid NOT NULL, sender text NOT NULL, original_id text NOT NULL,
      received_at timestamptz NOT NULL, state text NOT NULL CHECK(state IN ('confirmation','ready','done','expired')),
      payload jsonb, target jsonb, task_id text, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX email_inbox_pending ON email_inbox(created_at) WHERE state IN ('confirmation','ready');
    CREATE TABLE email_outbox (
      event_key text PRIMARY KEY, binding_id uuid, to_address text NOT NULL, message_id text NOT NULL UNIQUE,
      parent_id text, kind text NOT NULL, target jsonb, data jsonb NOT NULL,
      state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','sending','sent','cancelled','failed','unknown')),
      lease_id uuid, lease_until timestamptz, ready_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
      prepared_hash text, delivery_hash text, file_ids text[] NOT NULL DEFAULT '{}', sent_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), error_class text
    );
    CREATE INDEX email_outbox_ready ON email_outbox(ready_at,created_at) WHERE state IN ('queued','leased','sending');
    CREATE INDEX email_outbox_task ON email_outbox(binding_id,(target->>'taskId'),(target->>'revision')) WHERE kind='notice';
    CREATE TABLE email_gateway_health (
      account text PRIMARY KEY, connected boolean NOT NULL, checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );`);
  }
  async down(db:QueryRunner) {
    await db.query('DROP TABLE email_gateway_health,email_outbox,email_inbox');
  }
}