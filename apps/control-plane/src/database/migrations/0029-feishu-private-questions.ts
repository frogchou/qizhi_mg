import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeishuPrivateQuestions1765036800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE feishu_pairings ADD COLUMN dm_chat_id text;
      ALTER TABLE feishu_bindings ADD COLUMN dm_chat_id text;
      CREATE UNIQUE INDEX feishu_binding_dm ON feishu_bindings(app_id,tenant_key,dm_chat_id) WHERE dm_chat_id IS NOT NULL;
      ALTER TABLE feishu_origins ADD COLUMN binding_id uuid;
      ALTER TABLE feishu_origins DISABLE TRIGGER feishu_origin_immutable;
      UPDATE feishu_origins o SET binding_id=b.binding_id FROM feishu_bindings b,tasks t
        WHERE t.id=o.task_id AND b.bound_at<=t.created_at
        AND (b.app_id,b.tenant_key,b.open_id,b.token_id)=(o.app_id,o.tenant_key,o.open_id,o.owner_token_id);
      ALTER TABLE feishu_origins ENABLE TRIGGER feishu_origin_immutable;`);
    // An old gateway can still create orders while the two services are rolling forward or back.
    await db.query(`CREATE OR REPLACE FUNCTION snapshot_feishu_origin_binding() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        SELECT b.binding_id INTO NEW.binding_id FROM feishu_bindings b
          WHERE (b.app_id,b.tenant_key,b.open_id,b.token_id)=(NEW.app_id,NEW.tenant_key,NEW.open_id,NEW.owner_token_id);
        RETURN NEW;
      END $$;
      CREATE TRIGGER snapshot_feishu_origin_binding BEFORE INSERT ON feishu_origins
        FOR EACH ROW EXECUTE FUNCTION snapshot_feishu_origin_binding()`);
    await db.query(`WITH observed AS (
        SELECT DISTINCT app_id,tenant_key,binding_id,chat_id FROM feishu_origins WHERE chat_type='p2p' AND binding_id IS NOT NULL
      ), unique_chats AS (
        SELECT *,count(*) OVER (PARTITION BY binding_id) AS chats,
          count(*) OVER (PARTITION BY app_id,tenant_key,chat_id) AS owners FROM observed
      ) UPDATE feishu_bindings b SET dm_chat_id=c.chat_id FROM unique_chats c
        WHERE b.binding_id=c.binding_id AND c.chats=1 AND c.owners=1`);
    await db.query(`CREATE TABLE feishu_private_questions (
      private_ref text PRIMARY KEY DEFAULT gen_random_uuid()::text, task_id text NOT NULL REFERENCES feishu_origins(task_id),
      interaction_id text NOT NULL REFERENCES task_interactions(id), revision integer NOT NULL CHECK(revision>=0),
      binding_id uuid NOT NULL, dm_chat_id text NOT NULL, UNIQUE(task_id,interaction_id,revision,binding_id,dm_chat_id));
      ALTER TABLE feishu_materials ADD COLUMN private_contribution boolean NOT NULL DEFAULT false,
        ADD COLUMN skipped_fields text[] NOT NULL DEFAULT '{}';
      ALTER TABLE feishu_task_inputs ADD COLUMN private_content boolean NOT NULL DEFAULT true;
      UPDATE feishu_task_inputs f SET private_content=false WHERE EXISTS
        (SELECT 1 FROM feishu_group_memory m WHERE m.task_id=f.task_id AND m.input_id=f.input_id AND m.revoked_at IS NULL)`);
    // Legacy receipts do not distinguish private source bytes or certify that a decision was an approved public form.
    await db.query(`UPDATE feishu_materials m SET private_contribution=true FROM task_interactions q
      WHERE m.interaction_id=q.id AND q.answered_at IS NOT NULL AND m.fields<>'{}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM feishu_group_memory g WHERE g.task_id=q.task_id AND g.source_message_id=m.message_id
          AND g.kind='material' AND g.revoked_at IS NULL)`);
  }

  async down(db: QueryRunner) {
    await db.query(`DROP TABLE feishu_private_questions;
      DROP TRIGGER snapshot_feishu_origin_binding ON feishu_origins;
      DROP FUNCTION snapshot_feishu_origin_binding();
      ALTER TABLE feishu_origins DROP COLUMN binding_id;
      ALTER TABLE feishu_task_inputs DROP COLUMN private_content;
      ALTER TABLE feishu_materials DROP COLUMN private_contribution, DROP COLUMN skipped_fields;
      ALTER TABLE feishu_pairings DROP COLUMN dm_chat_id;
      ALTER TABLE feishu_bindings DROP COLUMN dm_chat_id`);
  }
}
