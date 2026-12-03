import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FactoryTransactions1764086400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE task_inputs DROP CONSTRAINT task_inputs_size_bytes_check,
      ADD CONSTRAINT task_inputs_size_bytes_check CHECK (size_bytes > 0 OR (size_bytes = 0 AND source_type='agent_artifact'))`);
    await db.query(`CREATE TABLE factory_transactions (
      id uuid PRIMARY KEY, name text NOT NULL, description text NOT NULL,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
      directories jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await db.query(`ALTER TABLE tasks ADD COLUMN transaction_id uuid REFERENCES factory_transactions(id),
      ADD COLUMN transaction_request_key text, ADD COLUMN transaction_request_hash text`);
    await db.query('CREATE UNIQUE INDEX transaction_task_request ON tasks(transaction_id,transaction_request_key) WHERE transaction_request_key IS NOT NULL');
    await db.query('CREATE INDEX tasks_transaction_created ON tasks(transaction_id,created_at) WHERE transaction_id IS NOT NULL');
    await db.query(`CREATE TABLE transaction_memory (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_id uuid NOT NULL REFERENCES factory_transactions(id),
      task_id text REFERENCES tasks(id), kind text NOT NULL, summary text NOT NULL,
      transaction_status text NOT NULL, snapshot jsonb NOT NULL DEFAULT '{}', results jsonb NOT NULL DEFAULT '[]',
      published boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await db.query('CREATE INDEX transaction_memory_history ON transaction_memory(transaction_id,created_at,id)');
    await db.query('CREATE INDEX transaction_memory_pending ON transaction_memory(transaction_id) WHERE NOT published');
    // Capture terminal transitions in the same commit as acceptance, even if the server exits
    // before it can copy files. Old work orders never enter this queue.
    await db.query(`CREATE OR REPLACE FUNCTION record_transaction_task() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO transaction_memory(transaction_id,task_id,kind,summary,transaction_status,snapshot)
        SELECT NEW.transaction_id,NEW.id,'task_' || NEW.state,coalesce(NEW.effective_goal,NEW.goal),status,
          jsonb_build_object('revision_number',NEW.revision_number,'current_plan_version',NEW.current_plan_version,
                             'state',NEW.state,'planner_summary',NEW.planner_summary)
        FROM factory_transactions WHERE id=NEW.transaction_id;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER record_transaction_task AFTER UPDATE OF state ON tasks
      FOR EACH ROW WHEN (NEW.transaction_id IS NOT NULL AND NEW.state IS DISTINCT FROM OLD.state AND
        NEW.state IN ('accepted','failed','planning_failed','cancelled')) EXECUTE FUNCTION record_transaction_task()`);
    await db.query(`CREATE OR REPLACE FUNCTION require_open_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM id FROM factory_transactions WHERE id=NEW.transaction_id AND status='active' FOR SHARE;
        IF NOT FOUND THEN
          RAISE EXCEPTION '事务已完成，请先恢复事务。' USING ERRCODE='23514', CONSTRAINT='transaction_active';
        END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER require_open_transaction BEFORE UPDATE OF state ON tasks
      FOR EACH ROW WHEN (NEW.transaction_id IS NOT NULL AND OLD.state IN ('accepted','failed','planning_failed','cancelled')
        AND NEW.state NOT IN ('accepted','failed','planning_failed','cancelled')) EXECUTE FUNCTION require_open_transaction()`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP TRIGGER require_open_transaction ON tasks');
    await db.query('DROP FUNCTION require_open_transaction()');
    await db.query(`ALTER TABLE task_inputs DROP CONSTRAINT task_inputs_size_bytes_check,
      ADD CONSTRAINT task_inputs_size_bytes_check CHECK (size_bytes > 0) NOT VALID`);
    await db.query('DROP TRIGGER record_transaction_task ON tasks');
    await db.query('DROP FUNCTION record_transaction_task()');
    await db.query('DROP TABLE transaction_memory');
    await db.query('ALTER TABLE tasks DROP COLUMN transaction_id,DROP COLUMN transaction_request_key,DROP COLUMN transaction_request_hash');
    await db.query('DROP TABLE factory_transactions');
  }
}

