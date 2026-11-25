import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AgentAssembly1763654400000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`ALTER TABLE tasks ADD COLUMN authorized_mcp_tools text[] NOT NULL DEFAULT '{}';
      CREATE TABLE assembly_drafts (
        id text PRIMARY KEY, revision integer NOT NULL DEFAULT 1, description text NOT NULL,
        config jsonb NOT NULL, suggestions jsonb NOT NULL DEFAULT '{}', messages jsonb NOT NULL DEFAULT '[]',
        base_release jsonb, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE assembly_operations (
        id text PRIMARY KEY, draft_id text NOT NULL REFERENCES assembly_drafts(id), revision integer NOT NULL,
        kind text NOT NULL CHECK(kind IN ('suggest','generate','trial')), request_key text NOT NULL, fingerprint text NOT NULL,
        snapshot jsonb NOT NULL, state text NOT NULL DEFAULT 'queued', message text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(draft_id,kind,request_key));
      CREATE INDEX assembly_operations_active ON assembly_operations(created_at) WHERE state IN ('queued','running');
      CREATE TABLE assembly_candidates (
        id text PRIMARY KEY, draft_id text NOT NULL REFERENCES assembly_drafts(id), revision integer NOT NULL,
        config jsonb NOT NULL, package_path text NOT NULL, package_digest text NOT NULL, resource_lock jsonb NOT NULL,
        build_environment text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX assembly_candidates_draft ON assembly_candidates(draft_id,created_at);
      CREATE TABLE assembly_runs (
        id text PRIMARY KEY, candidate_id text NOT NULL REFERENCES assembly_candidates(id), task_id text NOT NULL UNIQUE REFERENCES tasks(id),
        package_digest text NOT NULL, request_key text NOT NULL, fingerprint text NOT NULL, assertions jsonb NOT NULL DEFAULT '[]',
        accepted boolean NOT NULL DEFAULT false, feedback text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(candidate_id,request_key));
      CREATE TABLE assembly_releases (
        agent_id text NOT NULL, version text NOT NULL, candidate_id text NOT NULL UNIQUE REFERENCES assembly_candidates(id),
        run_id text NOT NULL REFERENCES assembly_runs(id), package_digest text NOT NULL, package_path text NOT NULL UNIQUE,
        state text NOT NULL, request_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(agent_id,version));
      CREATE TABLE assembly_resource_versions (
        kind text NOT NULL, id text NOT NULL, version text NOT NULL, label text NOT NULL, description text NOT NULL,
        digest text NOT NULL, state text NOT NULL, definition jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(kind,id,version));
      CREATE TABLE assembly_tool_receipts (
        task_id text NOT NULL REFERENCES tasks(id), caller_id text NOT NULL, request_key text NOT NULL, fingerprint text NOT NULL,
        status text NOT NULL, receipt jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(task_id,caller_id,request_key));`);
  }
  async down(q:QueryRunner) {
    await q.query('DROP TABLE assembly_tool_receipts,assembly_resource_versions,assembly_releases,assembly_runs,assembly_candidates,assembly_operations,assembly_drafts; ALTER TABLE tasks DROP COLUMN authorized_mcp_tools');
  }
}
