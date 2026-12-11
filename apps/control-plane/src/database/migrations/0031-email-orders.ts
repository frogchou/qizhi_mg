import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailOrders1765209600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE tasks DROP CONSTRAINT tasks_source_system_check,
      ADD CONSTRAINT tasks_source_system_check CHECK(source_system IN ('api','console','qizhi_desktop','feishu','email')),
      ADD CONSTRAINT email_personal_order CHECK(source_system IS DISTINCT FROM 'email' OR
        (owner_token_id IS NOT NULL AND transaction_id IS NULL AND acceptance_mode='human_review' AND authorized_dataset_ids IS NOT NULL))`);
    // Keep historical origins when an address is unbound. Rebinding creates a new delivery authority.
    await db.query(`CREATE TABLE email_origins (
      task_id text PRIMARY KEY REFERENCES tasks(id), binding_id uuid NOT NULL, owner_token_id text NOT NULL REFERENCES console_tokens(id),
      address text NOT NULL, root_message_id text NOT NULL, subject text NOT NULL, UNIQUE(binding_id,root_message_id)
    );
    CREATE TABLE email_order_receipts (
      binding_id uuid NOT NULL, message_key text NOT NULL, message_id text NOT NULL, request_hash text NOT NULL,
      task_id text NOT NULL REFERENCES tasks(id), notice text, PRIMARY KEY(binding_id,message_key), UNIQUE(binding_id,message_id)
    );
    CREATE TABLE email_review_decisions (
      task_id text NOT NULL REFERENCES tasks(id), request_key text NOT NULL, revision_number integer NOT NULL,
      review_id text, decision text NOT NULL, PRIMARY KEY(task_id,request_key)
    )`);
    await db.query(`CREATE OR REPLACE FUNCTION guard_email_origin() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION '邮件工单来源与归属已经冻结' USING ERRCODE='23514'; END $$;
    CREATE TRIGGER email_origin_immutable BEFORE UPDATE OR DELETE ON email_origins FOR EACH ROW EXECUTE FUNCTION guard_email_origin();
    CREATE TRIGGER email_task_origin_immutable BEFORE UPDATE OF source_system,owner_token_id,transaction_id ON tasks FOR EACH ROW
      WHEN ((OLD.source_system='email' OR NEW.source_system='email') AND
        (OLD.source_system,OLD.owner_token_id,OLD.transaction_id) IS DISTINCT FROM (NEW.source_system,NEW.owner_token_id,NEW.transaction_id))
      EXECUTE FUNCTION guard_email_origin();
    CREATE OR REPLACE FUNCTION require_email_origin() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS(SELECT 1 FROM email_origins o JOIN email_bindings b ON b.id=o.binding_id AND b.token_id=o.owner_token_id AND b.address=o.address
          WHERE o.task_id=NEW.id AND o.owner_token_id=NEW.owner_token_id) THEN
          RAISE EXCEPTION '邮件工单须与原邮箱绑定同时登记' USING ERRCODE='23514';
        END IF;
        RETURN NULL;
      END $$;
    CREATE CONSTRAINT TRIGGER email_task_has_origin AFTER INSERT ON tasks DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.source_system='email') EXECUTE FUNCTION require_email_origin()`);
  }
  async down(db: QueryRunner) {
    await db.query(`DROP TRIGGER email_task_has_origin ON tasks;
      DROP TRIGGER email_task_origin_immutable ON tasks;
      DROP TABLE email_review_decisions,email_order_receipts,email_origins;
      DROP FUNCTION require_email_origin(),guard_email_origin();
      ALTER TABLE tasks DROP CONSTRAINT email_personal_order, DROP CONSTRAINT tasks_source_system_check,
        ADD CONSTRAINT tasks_source_system_check CHECK(source_system IN ('api','console','qizhi_desktop','feishu'))`);
  }
}
