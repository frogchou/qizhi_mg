import type { DataSource, EntityManager } from 'typeorm';
import { trialAgent, trialVersion, trialCapability, type DraftConfig } from './rules.js';

type NodeScope={config:DraftConfig;trial:boolean;candidateId:string;packageDigest:string;current:boolean};
export function nativeScope(scopes:Pick<NodeScope,'config'|'current'>[],enabled:boolean) {
  const current=scopes.find(s=>s.current);
  if(!current) return undefined;
  return enabled && scopes.every(({config})=>config.useRuntimeNative??config.nativeSkills?.includes('codex.imagegen'))?['codex.imagegen']:[];
}
export function runtimeNativeScope(scopes:Pick<NodeScope,'config'|'current'>[],enabled:boolean) {
  const current=scopes.find(s=>s.current);
  if(current?.config.useRuntimeNative===undefined) return undefined;
  return enabled && scopes.every(({config})=>config.useRuntimeNative===true);
}
/** Resolve scopes from persisted bindings, including all parents of a dynamically launched node. */
export async function assemblyScopes(db:DataSource|EntityManager,nodeId:string):Promise<NodeScope[]> {
  const scopes=await db.query<(NodeScope & {digestMatches:boolean})[]>(`WITH RECURSIVE ancestors(id,task_id,current) AS (
    SELECT n.id,p.task_id,true FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE n.id=$1
    UNION ALL SELECT c.parent_node_id,a.task_id,false FROM ancestors a JOIN task_capability_calls c ON c.child_node_id=a.id)
    SELECT c.config,a.current,r.id IS NOT NULL AS trial,c.id AS "candidateId",c.package_digest AS "packageDigest",
      coalesce(r.package_digest,rel.package_digest)=c.package_digest AS "digestMatches"
    FROM ancestors a JOIN task_nodes n ON n.id=a.id
    LEFT JOIN assembly_runs r ON r.task_id=a.task_id AND n.node_key='candidate' AND n.agent_id=$2 AND n.agent_version=$3 AND n.capability=$4
    LEFT JOIN assembly_releases rel ON rel.agent_id=n.agent_id AND rel.version=n.agent_version
    JOIN assembly_candidates c ON c.id=coalesce(r.candidate_id,rel.candidate_id)`,[nodeId,trialAgent,trialVersion,trialCapability]);
  if(scopes.some(scope=>scope.digestMatches===false)) throw new Error('已固定的候选包摘要与本次执行不符。');
  return scopes;
}
