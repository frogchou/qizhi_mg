import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Feishu state belongs to the control plane. The gateway role has no grants on these tables. */
export class FeishuIntake1764864000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE tasks DROP CONSTRAINT tasks_source_system_check,
      ADD CONSTRAINT tasks_source_system_check CHECK (source_system IN ('api','console','qizhi_desktop','feishu'));
      ALTER TABLE factory_transactions ADD COLUMN owner_kind text NOT NULL DEFAULT 'personal'
        CHECK (owner_kind IN ('personal','channel_group')),
        ADD CHECK (owner_kind <> 'channel_group' OR (owner_token_id IS NULL AND test_candidate_id IS NULL))`);
    await db.query(`CREATE TABLE feishu_bindings (
      app_id text NOT NULL, tenant_key text NOT NULL, open_id text NOT NULL, binding_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
      token_id text NOT NULL REFERENCES console_tokens(id), bound_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (app_id,tenant_key,open_id), UNIQUE (app_id,tenant_key,token_id));
      CREATE TABLE feishu_pairings (
      id uuid PRIMARY KEY, app_id text NOT NULL, tenant_key text NOT NULL, token_id text NOT NULL REFERENCES console_tokens(id),
      code_hash text UNIQUE NOT NULL, open_id text, expires_at timestamptz NOT NULL,
      UNIQUE (app_id,tenant_key,token_id));
      CREATE TABLE feishu_groups (
      app_id text NOT NULL, tenant_key text NOT NULL, chat_id text NOT NULL,
      transaction_id uuid UNIQUE NOT NULL REFERENCES factory_transactions(id), active boolean NOT NULL,
      membership_at timestamptz, PRIMARY KEY (app_id,tenant_key,chat_id));
      CREATE TABLE feishu_origins (
      task_id text PRIMARY KEY REFERENCES tasks(id), app_id text NOT NULL, tenant_key text NOT NULL,
      chat_id text NOT NULL, chat_type text NOT NULL CHECK (chat_type IN ('group','p2p')), open_id text NOT NULL,
      owner_token_id text NOT NULL REFERENCES console_tokens(id), message_id text NOT NULL,
      UNIQUE (app_id,tenant_key,chat_id,message_id));
      CREATE INDEX feishu_orders_by_conversation ON feishu_origins(app_id,tenant_key,chat_id,task_id);
      CREATE TABLE feishu_commands (
      app_id text NOT NULL, tenant_key text NOT NULL, chat_id text NOT NULL, operation text NOT NULL,
      operation_key text NOT NULL, request_hash text NOT NULL, result jsonb NOT NULL,
      PRIMARY KEY (app_id,tenant_key,chat_id,operation,operation_key));
      CREATE TABLE feishu_withdrawals (
      app_id text NOT NULL, tenant_key text NOT NULL, chat_id text NOT NULL, message_id text NOT NULL,
      version text NOT NULL DEFAULT '', PRIMARY KEY (app_id,tenant_key,chat_id,message_id,version));
      CREATE TABLE feishu_uploads (
      subject text NOT NULL, upload_key text NOT NULL, upload_id text UNIQUE NOT NULL REFERENCES task_input_uploads(id),
      PRIMARY KEY(subject,upload_key));
      CREATE TABLE feishu_task_inputs (
      input_id text PRIMARY KEY REFERENCES task_inputs(id), task_id text NOT NULL REFERENCES tasks(id),
      source_message_id text NOT NULL, actor_open_id text NOT NULL);
      CREATE TABLE feishu_materials (
      interaction_id text NOT NULL REFERENCES task_interactions(id), message_id text NOT NULL, actor_open_id text NOT NULL,
      content text NOT NULL, fields jsonb NOT NULL, input_ids text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY(interaction_id,message_id));
      CREATE TABLE feishu_releases (
      task_id text NOT NULL REFERENCES tasks(id), revision integer NOT NULL, PRIMARY KEY(task_id,revision));
      CREATE TABLE feishu_public_revisions (
      task_id text NOT NULL REFERENCES tasks(id), revision integer NOT NULL, PRIMARY KEY(task_id,revision));
      CREATE TABLE feishu_delivery_manifests (
      task_id text NOT NULL REFERENCES tasks(id), revision integer NOT NULL, PRIMARY KEY(task_id,revision));
      CREATE TABLE feishu_delivery_items (
      task_id text NOT NULL REFERENCES tasks(id), revision integer NOT NULL, id text NOT NULL,
      body text, artifact_id text REFERENCES task_artifacts(id), filename text, receipt_id text, receipt_app_id text, receipt_tenant_key text,
      PRIMARY KEY(task_id,revision,id), CHECK ((body IS NULL) <> (artifact_id IS NULL)),
      UNIQUE(receipt_app_id,receipt_tenant_key,receipt_id));
      CREATE TABLE feishu_gateway_health (
      app_id text NOT NULL, tenant_key text NOT NULL, connected boolean NOT NULL,
      group_messages text NOT NULL CHECK (group_messages IN ('available','unverified','mention_only')),
      details text[] NOT NULL, checked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(app_id,tenant_key))`);
    // An owner can finish a mixed or legacy form in the console after a colleague has attached material.
    await db.query(`CREATE OR REPLACE FUNCTION include_feishu_interaction_material() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE extra jsonb;
      BEGIN
        IF NEW.role='user' AND EXISTS(SELECT 1 FROM feishu_materials WHERE interaction_id=NEW.interaction_id) THEN
          SELECT coalesce(jsonb_agg(jsonb_build_object('id',i.id,'displayName',i.display_name,'mediaType',i.media_type,
            'sizeBytes',i.size_bytes,'sha256',i.sha256) ORDER BY i.created_at,i.id),'[]'::jsonb) INTO extra
          FROM task_inputs i JOIN task_interactions q ON q.task_id=i.task_id AND q.id=NEW.interaction_id
          WHERE i.id IN (SELECT unnest(input_ids) FROM feishu_materials WHERE interaction_id=q.id)
            AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.attachments) a WHERE a->>'id'=i.id);
          NEW.attachments := NEW.attachments || extra;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER include_feishu_interaction_material BEFORE INSERT ON task_interaction_messages
        FOR EACH ROW EXECUTE FUNCTION include_feishu_interaction_material()`);
  }

  async down(db: QueryRunner) {
    await db.query(`DROP TRIGGER include_feishu_interaction_material ON task_interaction_messages;
      DROP FUNCTION include_feishu_interaction_material();
      DROP TABLE feishu_gateway_health, feishu_delivery_items, feishu_delivery_manifests, feishu_public_revisions, feishu_releases,
      feishu_materials, feishu_task_inputs, feishu_uploads, feishu_withdrawals, feishu_commands,
      feishu_origins, feishu_groups, feishu_pairings, feishu_bindings;
      ALTER TABLE factory_transactions DROP COLUMN owner_kind;
      ALTER TABLE tasks DROP CONSTRAINT tasks_source_system_check,
        ADD CONSTRAINT tasks_source_system_check CHECK (source_system IN ('api','console','qizhi_desktop'))`);
  }
}
