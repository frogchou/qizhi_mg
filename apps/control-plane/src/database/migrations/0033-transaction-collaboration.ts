import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TransactionCollaboration1765382400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    // owner_kind separates the channel gateway from the console. It is independent of the console audience.
    await db.query(`ALTER TABLE factory_transactions
        ADD COLUMN scope text NOT NULL DEFAULT 'personal' CHECK(scope IN ('personal','members','organization')),
        ADD COLUMN creator_token_id text REFERENCES console_tokens(id),
        ADD COLUMN access_version integer NOT NULL DEFAULT 1,
        ADD COLUMN ever_shared boolean NOT NULL DEFAULT false,
        ADD CHECK(scope='personal' OR (ever_shared AND owner_kind='personal' AND test_candidate_id IS NULL AND owner_token_id IS NOT NULL));
      UPDATE factory_transactions SET creator_token_id=owner_token_id WHERE owner_token_id IS NOT NULL;
      CREATE TABLE transaction_members (
        transaction_id uuid NOT NULL REFERENCES factory_transactions(id) ON DELETE CASCADE,
        token_id text NOT NULL REFERENCES console_tokens(id), PRIMARY KEY(transaction_id,token_id));
      CREATE INDEX transaction_members_by_token ON transaction_members(token_id,transaction_id);
      DROP INDEX transaction_task_request;
      CREATE UNIQUE INDEX transaction_task_request ON tasks(transaction_id,owner_token_id,transaction_request_key)
        WHERE transaction_request_key IS NOT NULL;
      ALTER TABLE transaction_memory
        ADD COLUMN actor_token_id text REFERENCES console_tokens(id),
        ADD COLUMN shared boolean NOT NULL DEFAULT false,
        ADD COLUMN shared_at timestamptz,
        ADD COLUMN revoked_at timestamptz,
        ADD COLUMN replaces_id uuid REFERENCES transaction_memory(id);
      UPDATE transaction_memory m SET actor_token_id=t.owner_token_id FROM tasks t WHERE m.task_id=t.id;
      UPDATE transaction_memory SET shared=true,shared_at=created_at
        WHERE kind IN ('initialized','layout_changed','status_changed','material_added','work_files_updated');
      CREATE INDEX transaction_shared_history ON transaction_memory(transaction_id,created_at DESC,id DESC)
        WHERE published AND shared AND revoked_at IS NULL`);

    await db.query(`CREATE OR REPLACE FUNCTION transaction_participant(p factory_transactions, actor text) RETURNS boolean
      LANGUAGE SQL STABLE AS $$
        SELECT actor IS NOT NULL AND p.owner_kind='personal' AND p.test_candidate_id IS NULL AND
          (p.owner_token_id=actor OR p.scope='organization' OR (p.scope='members' AND EXISTS (
            SELECT 1 FROM transaction_members WHERE transaction_id=p.id AND token_id=actor)))
      $$;
      CREATE OR REPLACE FUNCTION transaction_memory_source() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.task_id IS NOT NULL AND NEW.actor_token_id IS NULL THEN
          SELECT owner_token_id INTO NEW.actor_token_id FROM tasks WHERE id=NEW.task_id;
        END IF;
        IF NEW.kind IN ('material_added','work_files_updated') THEN NEW.shared=true; END IF;
        IF NEW.shared THEN NEW.shared_at=NEW.created_at; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER transaction_memory_source BEFORE INSERT ON transaction_memory
        FOR EACH ROW EXECUTE FUNCTION transaction_memory_source()`);

    // Recheck the audience after acquiring the same lock as membership changes, including revision/retry.
    await db.query(`CREATE OR REPLACE FUNCTION require_open_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE project factory_transactions%ROWTYPE;
      BEGIN
        SELECT * INTO project FROM factory_transactions WHERE id=NEW.transaction_id FOR SHARE;
        IF NOT FOUND OR project.status<>'active' OR
          (project.ever_shared AND transaction_participant(project,NEW.owner_token_id) IS NOT TRUE) THEN
          RAISE EXCEPTION '事务已完成或发起人已退出事务。' USING ERRCODE='23514', CONSTRAINT='transaction_active';
        END IF;
        RETURN NEW;
      END $$`);
  }
  async down(db: QueryRunner) {
    // Rolling back across live collaboration would make old private archives available to the current owner.
    const [shared] = await db.query('SELECT 1 FROM factory_transactions WHERE ever_shared LIMIT 1');
    if (shared) throw new Error('已有多人协作记录，请从升级前的备份恢复，避免将个人工单暴露给其他人。');
    await db.query(`CREATE OR REPLACE FUNCTION require_open_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM id FROM factory_transactions WHERE id=NEW.transaction_id AND status='active' FOR SHARE;
        IF NOT FOUND THEN
          RAISE EXCEPTION '事务已完成，请先恢复事务。' USING ERRCODE='23514', CONSTRAINT='transaction_active';
        END IF;
        RETURN NEW;
      END $$;
      DROP FUNCTION transaction_participant(factory_transactions,text);
      DROP TRIGGER transaction_memory_source ON transaction_memory;
      DROP FUNCTION transaction_memory_source();
      DROP INDEX transaction_task_request;
      CREATE UNIQUE INDEX transaction_task_request ON tasks(transaction_id,transaction_request_key) WHERE transaction_request_key IS NOT NULL;
      ALTER TABLE transaction_memory DROP COLUMN actor_token_id,DROP COLUMN shared,DROP COLUMN shared_at,DROP COLUMN revoked_at,DROP COLUMN replaces_id;
      DROP TABLE transaction_members;
      ALTER TABLE factory_transactions DROP COLUMN scope,DROP COLUMN creator_token_id,DROP COLUMN access_version,DROP COLUMN ever_shared`);
  }
}
