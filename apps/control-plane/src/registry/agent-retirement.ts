import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { NodeManagerClient } from './registry.service.js';

/** Caller holds the identity lock and has validated the new version. Old versions stay deleted. */
export async function restoreForReview(db:EntityManager, actor:string, ref:{agentId:string;version:string}, displayName:string) {
  const {agentId,version}=ref;
  await db.query("UPDATE agents SET lifecycle='active',deleted_at=NULL,display_name=$2 WHERE id=$1",[agentId,displayName]);
  await registryAudit(db,actor,'agent.restored',{agentId,version});
}

type Lifecycle = 'active' | 'deleting' | 'deleted';
type Identity = { lifecycle: Lifecycle; deleted_version_count: number };
type Status = { agentId: string; status: Lifecycle; versionCount: number };

export async function lockedIdentity(db: EntityManager, id: string) {
  const [identity] = await db.query<Identity[]>(
    'SELECT lifecycle,deleted_version_count FROM agents WHERE id=$1 FOR UPDATE',
    [id],
  );
  return identity;
}

const unmetDependency = `
  WITH live AS (
    SELECT * FROM tasks WHERE state IN ('assembly_preparing','received','planning','planned','running','awaiting_user_input','awaiting_review','stopping')
  ), plans AS (
    SELECT t.id AS task_id,p.id AS plan_id,p.plan FROM live t JOIN task_plans p ON p.task_id=t.id
      AND p.version=coalesce(t.current_plan_version,(SELECT max(past.version) FROM task_plans past WHERE past.task_id=t.id))
  ), definitions AS (
    SELECT p.task_id,p.plan_id,d.definition FROM plans p CROSS JOIN LATERAL
      jsonb_array_elements(CASE WHEN jsonb_typeof(p.plan->'nodes')='array' THEN p.plan->'nodes' ELSE '[]'::jsonb END) d(definition)
    UNION ALL SELECT p.task_id,p.plan_id,r.supplement_node FROM plans p JOIN task_acceptance_rounds r ON r.task_id=p.task_id
      JOIN tasks t ON t.id=p.task_id AND r.revision_number=t.revision_number WHERE r.supplement_node IS NOT NULL
  ), quality AS (
    SELECT p.plan_id,n.agent_id,n.agent_version,n.node_key,n.depends_on FROM plans p JOIN task_nodes n ON n.plan_id=p.plan_id
      WHERE n.capability='quality.define_and_verify' AND (n.state NOT IN ('completed','cancelled','failed')
        OR (n.output->>'status'='succeeded' AND (n.output#>'{output,passed}')='false'::jsonb))
    UNION ALL SELECT d.plan_id,d.definition->>'agentId',d.definition->>'agentVersion',d.definition->>'id',d.definition->'dependsOn' FROM definitions d
      WHERE d.definition->>'capability'='quality.define_and_verify' AND NOT EXISTS(
        SELECT 1 FROM task_nodes n WHERE n.plan_id=d.plan_id AND n.node_key=d.definition->>'id')
  ), bound AS (
    SELECT live.id FROM live CROSS JOIN LATERAL jsonb_each_text(live.capability_versions) pin
      JOIN agent_versions v ON v.id=pin.value WHERE v.agent_id=$1 AND ($2::text IS NULL OR v.version=$2)
    UNION SELECT p.task_id FROM plans p JOIN task_nodes n ON n.plan_id=p.plan_id
      WHERE n.agent_id=$1 AND ($2::text IS NULL OR n.agent_version=$2) AND
      (n.state NOT IN ('completed','cancelled','failed') OR
       (n.capability='presentation.create' AND EXISTS(SELECT 1 FROM quality q WHERE q.plan_id=n.plan_id AND q.depends_on ? n.node_key)))
    UNION SELECT d.task_id FROM definitions d WHERE d.definition->>'agentId'=$1
      AND ($2::text IS NULL OR d.definition->>'agentVersion'=$2) AND NOT EXISTS(
      SELECT 1 FROM task_nodes n WHERE n.plan_id=d.plan_id AND n.node_key=d.definition->>'id')
    UNION SELECT p.task_id FROM plans p JOIN quality q ON q.plan_id=p.plan_id WHERE q.agent_id=$1 AND ($2::text IS NULL OR q.agent_version=$2)
    UNION SELECT p.task_id FROM plans p JOIN task_capability_calls c ON c.plan_id=p.plan_id AND c.state='waiting'
      JOIN task_nodes n ON n.id IN (c.parent_node_id,c.child_node_id) WHERE n.agent_id=$1 AND ($2::text IS NULL OR n.agent_version=$2)
    UNION SELECT p.task_id FROM task_attempts j JOIN task_nodes n ON n.id=j.task_node_id
      JOIN task_plans p ON p.id=n.plan_id WHERE j.state IN ('leased','stopping') AND n.agent_id=$1 AND ($2::text IS NULL OR n.agent_version=$2)
  )
  SELECT id,count(*) OVER() AS total FROM bound ORDER BY id LIMIT 8`;

export async function identityStatus(db: EntityManager, id: string): Promise<Status> {
  const [row] = await db.query<Array<{ status: Lifecycle; versionCount: number }>>(
    `SELECT a.lifecycle AS status,
    CASE WHEN a.lifecycle='active' THEN (SELECT count(*)::integer FROM agent_versions v WHERE v.agent_id=a.id AND v.status<>'deleted')
      ELSE a.deleted_version_count END AS "versionCount" FROM agents a WHERE a.id=$1`,
    [id],
  );
  if (!row) throw new NotFoundException('未找到该智能体');
  return { agentId: id, ...row };
}

export async function registryAudit(db: EntityManager, actor: string, action: string, payload: object) {
  await db.query('INSERT INTO audit_events(actor,action,payload) VALUES ($1,$2,$3::jsonb)', [
    actor,
    action,
    JSON.stringify(payload),
  ]);
}

async function assertUnused(manager:EntityManager,id:string,version?:string) {
  const blockers=await manager.query<Array<{id:string;total:string}>>(unmetDependency,[id,version ?? null]);
  if(!blockers.length)return;
  const taskIds=blockers.map(row=>row.id);
  throw new ConflictException({code:version?'agent_version_in_use':'agent_in_use',
    message:`还有 ${blockers[0].total} 张工单依赖${version ? '该版本' : '该智能体'}：${taskIds.join('、')}`,taskIds,taskCount:Number(blockers[0].total)});
}

/** Keep the identity active. 'deleting' is a durable version fence and the restart queue for pending revocations. */
export async function retireVersion(db:DataSource,nodes:NodeManagerClient,agentId:string,version:string,recovery=false) {
  const key=agentId+'@'+version;
  const begun=await db.transaction(async manager=>{
    const identity=await lockedIdentity(manager,agentId);
    const [row]=await manager.query<{status:string}[]>('SELECT status FROM agent_versions WHERE agent_id=$1 AND version=$2 FOR UPDATE',[agentId,version]);
    if(!identity || !row)throw new NotFoundException('未找到该智能体版本。');
    if(row.status==='deleted' || identity.lifecycle!=='active')return {status:row.status,finish:false};
    if(row.status==='deleting')return {status:row.status,finish:true};
    if(recovery)return {status:row.status,finish:false};
    if(row.status==='self_checking' || row.status==='draining')
      throw new ConflictException({code:'agent_version_busy',message:'该版本的自检或下线尚未结束。'});
    await assertUnused(manager,agentId,version);
    await manager.query("UPDATE agent_versions SET status='deleting' WHERE id=$1",[key]);
    await registryAudit(manager,'admin','agent.version_delete_requested',{agentId,version});
    return {status:'deleting',finish:true};
  });
  if(!begun.finish)return {agentId,version,status:begun.status};
  return db.transaction(async manager=>{
    const identity=await lockedIdentity(manager,agentId);
    const [row]=await manager.query<{status:string}[]>('SELECT status FROM agent_versions WHERE id=$1 FOR UPDATE',[key]);
    if(identity.lifecycle!=='active' || row.status!=='deleting')return {agentId,version,status:row.status};
    try {
      if(!nodes.revokeVersion)throw new Error();
      await nodes.revokeVersion(agentId,version);
    } catch {throw new ServiceUnavailableException({code:'agent_version_delete_incomplete',message:'节点尚未确认撤销该版本的启动资格，可重试删除。'});}
    await manager.query("UPDATE agent_versions SET status='deleted' WHERE id=$1",[key]);
    await registryAudit(manager,recovery?'system':'admin','agent.version_deleted',{agentId,version});
    return {agentId,version,status:'deleted'};
  });
}

/** The first transaction fences planning and discovery. Revocation is retryable across processes and restarts. */
export async function retireAgent(
  db: DataSource,
  nodes: NodeManagerClient,
  agentId: string,
  recovery = false,
): Promise<Status> {
  const begun = await db.transaction(async (manager) => {
    const identity = await lockedIdentity(manager, agentId);
    if (!identity) throw new NotFoundException('未找到该智能体');
    if (identity.lifecycle !== 'active' || recovery) return identityStatus(manager, agentId);
    const versions = await manager.query<Array<{ status: string }>>(
      'SELECT status FROM agent_versions WHERE agent_id=$1 ORDER BY version FOR UPDATE',
      [agentId],
    );
    if (versions.some((row) => row.status === 'self_checking' || row.status === 'draining')) {
      throw new ConflictException({ code: 'agent_busy', message: '智能体的审核或下线正在进行，请完成后重试删除。' });
    }
    await assertUnused(manager,agentId);
    const [, versionCount] = await manager.query(
      "UPDATE agent_versions SET status='deleting' WHERE agent_id=$1 AND status<>'deleted'",
      [agentId],
    );
    await manager.query("UPDATE agents SET lifecycle='deleting', deleted_version_count=$2 WHERE id=$1", [
      agentId,
      versionCount,
    ]);
    await registryAudit(manager, 'admin', 'agent.delete_requested', { agentId, versionCount });
    return { agentId, status: 'deleting' as const, versionCount: Number(versionCount) };
  });
  if (begun.status !== 'deleting') return begun;
  return db.transaction(async (manager) => {
    const identity = await lockedIdentity(manager, agentId);
    if (identity.lifecycle !== 'deleting') return identityStatus(manager, agentId);
    const versions = await manager.query<Array<{ version: string }>>(
      "SELECT version FROM agent_versions WHERE agent_id=$1 AND status='deleting' ORDER BY version",
      [agentId],
    );
    try {
      if (!nodes.revokeVersion) throw new Error('unsupported revoke');
      for (const row of versions) await nodes.revokeVersion(agentId, row.version);
    } catch {
      throw new ServiceUnavailableException({
        code: 'agent_delete_incomplete',
        message: '节点启动权限尚未全部撤销，删除中，可重试。',
      });
    }
    await manager.query("UPDATE agent_versions SET status='deleted' WHERE agent_id=$1 AND status='deleting'", [
      agentId,
    ]);
    await manager.query("UPDATE agents SET lifecycle='deleted',deleted_at=now() WHERE id=$1", [agentId]);
    await registryAudit(manager, recovery ? 'system' : 'admin', 'agent.deleted', {
      agentId,
      versionCount: identity.deleted_version_count,
    });
    return { agentId, status: 'deleted', versionCount: identity.deleted_version_count };
  });
}
