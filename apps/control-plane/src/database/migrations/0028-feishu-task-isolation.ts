import type { MigrationInterface, QueryRunner } from 'typeorm';

const terminalTrigger = (predicate: string) => `CREATE TRIGGER record_transaction_task AFTER UPDATE OF state ON tasks
  FOR EACH ROW WHEN (NEW.transaction_id IS NOT NULL AND NEW.state IS DISTINCT FROM OLD.state AND
    NEW.state IN ('accepted','failed','planning_failed','cancelled') ${predicate}) EXECUTE FUNCTION record_transaction_task()`;

export class FeishuTaskIsolation1764950400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE tasks ADD CONSTRAINT feishu_personal_order CHECK
      (source_system IS DISTINCT FROM 'feishu' OR
       (owner_token_id IS NOT NULL AND acceptance_mode='human_review' AND authorized_dataset_ids IS NOT NULL))`);
    await db.query(`CREATE OR REPLACE FUNCTION guard_feishu_task_origin() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='UPDATE' AND (OLD.source_system='feishu' OR NEW.source_system='feishu') AND
          (OLD.source_system,OLD.owner_token_id,OLD.transaction_id) IS DISTINCT FROM
          (NEW.source_system,NEW.owner_token_id,NEW.transaction_id) THEN
          RAISE EXCEPTION '飞书工单来源与归属已经冻结' USING ERRCODE='23514';
        END IF;
        IF NEW.transaction_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_transactions WHERE id=NEW.transaction_id AND
            ((owner_kind='channel_group') IS DISTINCT FROM (NEW.source_system IS NOT DISTINCT FROM 'feishu'))) THEN
          RAISE EXCEPTION '工单来源与事务归属不匹配' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER feishu_task_origin BEFORE INSERT OR UPDATE OF source_system,owner_token_id,transaction_id ON tasks
      FOR EACH ROW EXECUTE FUNCTION guard_feishu_task_origin()`);
    await db.query(`CREATE OR REPLACE FUNCTION require_feishu_origin() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS(SELECT 1 FROM feishu_origins o WHERE o.task_id=NEW.id AND o.owner_token_id=NEW.owner_token_id
          AND ((NEW.transaction_id IS NULL AND o.chat_type='p2p') OR
            (o.chat_type='group' AND EXISTS(SELECT 1 FROM feishu_groups g WHERE
              (g.app_id,g.tenant_key,g.chat_id)=(o.app_id,o.tenant_key,o.chat_id) AND g.transaction_id=NEW.transaction_id)))) THEN
          RAISE EXCEPTION '飞书工单必须与经验证的发起人及原会话同时保存' USING ERRCODE='23514';
        END IF;
        RETURN NULL;
      END $$`);
    await db.query(`CREATE CONSTRAINT TRIGGER feishu_task_has_origin AFTER INSERT ON tasks DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.source_system='feishu') EXECUTE FUNCTION require_feishu_origin()`);
    await db.query(`CREATE OR REPLACE FUNCTION reject_feishu_origin_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION '飞书工单来源已经冻结' USING ERRCODE='23514'; END $$`);
    await db.query('CREATE TRIGGER feishu_origin_immutable BEFORE UPDATE OR DELETE ON feishu_origins FOR EACH ROW EXECUTE FUNCTION reject_feishu_origin_change()');
    await db.query('DROP TRIGGER record_transaction_task ON tasks');
    await db.query(terminalTrigger("AND NEW.source_system IS DISTINCT FROM 'feishu'"));
    await db.query(`CREATE TABLE feishu_group_memory (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_id uuid NOT NULL REFERENCES factory_transactions(id),
      task_id text NOT NULL REFERENCES tasks(id), kind text NOT NULL CHECK (kind IN ('conclusion','material','delivery')),
      source_key text NOT NULL, version text NOT NULL, source_message_id text NOT NULL, actor_open_id text,
      receipt_id text, summary text NOT NULL, input_id text REFERENCES task_inputs(id), artifact_id text REFERENCES task_artifacts(id),
      sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      revoked_at timestamptz, UNIQUE(transaction_id,source_key,version),
      CHECK(num_nonnulls(input_id,artifact_id)<=1), CHECK(kind<>'delivery' OR receipt_id IS NOT NULL)
    )`);
    await db.query('CREATE INDEX feishu_group_memory_source ON feishu_group_memory(transaction_id,source_message_id)');
    await db.query(`CREATE TABLE feishu_task_memory (
      task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, memory_id uuid NOT NULL REFERENCES feishu_group_memory(id),
      frozen_file jsonb, PRIMARY KEY(task_id,memory_id)
    )`);
    await db.query(`CREATE TABLE feishu_review_decisions (
      task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, request_key text NOT NULL,
      revision_number integer NOT NULL, review_id text, decision text NOT NULL, release_to_group boolean NOT NULL, PRIMARY KEY(task_id,request_key)
    )`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP TABLE feishu_review_decisions,feishu_task_memory,feishu_group_memory');
    await db.query('DROP TRIGGER feishu_task_origin ON tasks');
    await db.query('DROP TRIGGER feishu_task_has_origin ON tasks');
    await db.query('DROP TRIGGER feishu_origin_immutable ON feishu_origins');
    await db.query('DROP FUNCTION require_feishu_origin(),reject_feishu_origin_change()');
    await db.query('DROP FUNCTION guard_feishu_task_origin()');
    await db.query('DROP TRIGGER record_transaction_task ON tasks');
    await db.query(terminalTrigger(''));
    await db.query('ALTER TABLE tasks DROP CONSTRAINT feishu_personal_order');
  }
}
