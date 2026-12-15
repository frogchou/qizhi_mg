import type {MigrationInterface, QueryRunner} from 'typeorm';

export class ScheduledOrders1765641600000 implements MigrationInterface {
  async up(db:QueryRunner) {
    await db.query(`
      ALTER TABLE tasks DROP CONSTRAINT tasks_source_system_check,
        ADD CONSTRAINT tasks_source_system_check CHECK(source_system IN ('api','console','qizhi_desktop','feishu','email','scheduled')),
        ADD CONSTRAINT scheduled_personal_order CHECK(source_system IS DISTINCT FROM 'scheduled' OR
          (owner_token_id IS NOT NULL AND transaction_id IS NULL AND authorized_dataset_ids IS NOT NULL));

      CREATE TABLE order_schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL REFERENCES console_tokens(id),
        cron text NOT NULL, goal text NOT NULL, channels text[] NOT NULL,
        enabled boolean NOT NULL DEFAULT true, next_at timestamptz NOT NULL,
        version integer NOT NULL DEFAULT 1, updated_by text NOT NULL REFERENCES console_tokens(id),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (cardinality(channels)>0 AND channels <@ ARRAY['email','feishu'])
      );
      CREATE INDEX order_schedules_due ON order_schedules(next_at) WHERE enabled;
      CREATE INDEX order_schedules_owner ON order_schedules(owner_id);
      CREATE TABLE schedule_runs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES order_schedules(id),
        due_at timestamptz NOT NULL, started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        goal text NOT NULL, channels text[] NOT NULL, task_id text UNIQUE REFERENCES tasks(id),
        error text, email_binding uuid, feishu_binding uuid, processed_at timestamptz,
        UNIQUE(schedule_id,due_at), CHECK((task_id IS NULL) <> (error IS NULL))
      );
      CREATE INDEX schedule_results_pending ON schedule_runs(task_id) WHERE processed_at IS NULL;
      CREATE TABLE schedule_feishu_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES schedule_runs(id),
        part integer NOT NULL, body text NOT NULL, UNIQUE(run_id,part),
        state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','unknown','sent','failed','cancelled')),
        started_at timestamptz, receipt text, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX schedule_messages_pending ON schedule_feishu_messages(created_at) WHERE state IN ('queued','sending');
    `);
  }
  async down(db:QueryRunner) {
    await db.query(`
      DROP TABLE schedule_feishu_messages,schedule_runs,order_schedules;
      ALTER TABLE tasks DROP CONSTRAINT scheduled_personal_order, DROP CONSTRAINT tasks_source_system_check;
      UPDATE tasks SET source_system='console' WHERE source_system='scheduled';
      ALTER TABLE tasks ADD CONSTRAINT tasks_source_system_check CHECK(source_system IN ('api','console','qizhi_desktop','feishu','email'));
    `);
  }
}
