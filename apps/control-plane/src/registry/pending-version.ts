import type { EntityManager } from 'typeorm';
import { registryAudit } from './agent-retirement.js';

export async function registerPending(db: EntityManager, actor: string, snapshot: { agentId: string; version: string; packagePath: string }) {
  const { agentId, version, packagePath } = snapshot;
  await db.query(`INSERT INTO agent_versions (id,agent_id,version,status,manifest) VALUES ($1,$2,$3,'pending_review',$4::jsonb)`,
    [agentId + '@' + version, agentId, version, JSON.stringify(snapshot)]);
  await registryAudit(db, actor, 'agent.discovered', { agentId, version, packagePath });
}
