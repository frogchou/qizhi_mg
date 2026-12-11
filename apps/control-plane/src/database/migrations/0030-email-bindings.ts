import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailBindings1765123200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE email_bindings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      token_id text NOT NULL UNIQUE REFERENCES console_tokens(id) ON DELETE CASCADE,
      address text COLLATE "C" NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await db.query(`CREATE TABLE email_verifications (
      id uuid PRIMARY KEY, token_id text NOT NULL REFERENCES console_tokens(id) ON DELETE CASCADE,
      action text NOT NULL CHECK (action IN ('bind','unbind')),
      address text COLLATE "C" NOT NULL, original_binding_id uuid,
      code_hash bytea NOT NULL, delivery_code text CHECK (delivery_code ~ '^[0-9]{6}$'),
      attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL, retry_after timestamptz NOT NULL DEFAULT clock_timestamp(),
      sent_at timestamptz, closed_at timestamptz
    );
    CREATE UNIQUE INDEX email_verification_open_token ON email_verifications(token_id) WHERE closed_at IS NULL;
    CREATE INDEX email_verification_token_time ON email_verifications(token_id, created_at);
    CREATE INDEX email_verification_address_time ON email_verifications(address, created_at);
    CREATE INDEX email_verification_dispatch ON email_verifications(retry_after) WHERE delivery_code IS NOT NULL;
    CREATE INDEX email_verification_expiry ON email_verifications(expires_at)`);
    await db.query(`CREATE OR REPLACE FUNCTION revoke_token_email() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.role IS DISTINCT FROM OLD.role OR NEW.secret_hash IS DISTINCT FROM OLD.secret_hash
          OR NOT NEW.enabled OR NOT OLD.enabled OR NEW.expires_at <= clock_timestamp() OR OLD.expires_at <= clock_timestamp() THEN
          DELETE FROM email_bindings WHERE token_id=OLD.id;
          UPDATE email_verifications SET closed_at=clock_timestamp(), delivery_code=NULL WHERE token_id=OLD.id AND closed_at IS NULL;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER revoke_token_email BEFORE UPDATE OF role, secret_hash, enabled, expires_at ON console_tokens
        FOR EACH ROW EXECUTE FUNCTION revoke_token_email()`);
  }

  async down(db: QueryRunner) {
    await db.query(`DROP TRIGGER revoke_token_email ON console_tokens;
      DROP FUNCTION revoke_token_email();
      DROP TABLE email_verifications;
      DROP TABLE email_bindings`);
  }
}
