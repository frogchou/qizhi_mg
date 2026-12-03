import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DataSource, EntityManager } from 'typeorm';
import type { AgentManifest } from '../../../../packages/agent-protocol/src/index.js';
import { OperationalLogger } from '../observability/operational-logger.js';
import { toTypeBoxSchema } from '../planning/capability-schema.js';
import { newer } from '../registry/managed-release.js';
import type { TaskSessionService } from './task-session.service.js';
import { trialAgent, trialCapability, trialVersion } from '../assembly/rules.js';
import { verifiedTrialRetrySeal, type TrialSeal } from '../assembly/trial-plan.js';

type Query = Pick<EntityManager, 'query'>;
type RetryRequest = { nodeId:string; expectedAttemptId:string; agentVersion?:string };
export type FailedNodeRetryOptions = {
  taskId:string; nodeId:string; nodeKey:string; expectedAttemptId:string; agentId:string;
  capability:string; currentVersion:string; versions:string[];
};
export type FailedNodeRetryReceipt = {
  taskId:string; nodeId:string; expectedAttemptId:string; agentId:string; capability:string;
  previousVersion:string; agentVersion:string; replayed:boolean;
};
type Decision = Omit<FailedNodeRetryReceipt,'replayed'> & {
  planId:string; planVersion:number; revisionNumber:number; nodeKey:string; frozenVersion:string; pinnedVersion:string|null; assemblyTrial?:TrialSeal;
};
type Task = { id:string; state:string; revision_number:number; current_plan_version:number|null;
  workspace_path:string; authorized_capabilities:string[]|null; capability_versions:Record<string,string> };
type Definition = Record<string,unknown> & { id:string; type:string; agentId?:string; agentVersion?:string; capability?:string };
type Plan = { id:string; version:number; definitions:Definition[]; revision:number };
type Node = { id:string; node_key:string; state:string; node_type:string; agent_id:string; agent_version:string;
  capability:string; workspace_path:string|null; input:unknown; definition:Record<string,unknown>;
  depends_on:string[]; child:boolean; attempted:boolean };
type Version = { version:string; status:string; approved_at:Date|null; useRuntimeNative?:boolean|null; nativeSkills?:string[]|null; manifest:AgentManifest & { inputSchema:unknown; resultSchema:unknown } };
type RetryContext = { options:FailedNodeRetryOptions; node:Node; frozen:Definition & {agentVersion:string}; assemblyTrial?:TrialSeal };
type Pin = { taskId:string; nodeId:string; capability:string; agentId:string; agentVersion:string; pinnedVersion:string|null };

const action = 'task.failed_node_retry_requested';
const kind = 'failed_node_retry_requested';
const tag = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const stale = () => new ConflictException({code:'failed_node_retry_unavailable',message:'当前工单、失败尝试或可用版本已变化，无法按此请求重试。'});

function parseRequest(data:unknown): RetryRequest {
  const id = (value:unknown):value is string => typeof value==='string' && value.length>0 && value.length<=160 && !/[\x00-\x1f\x7f]/.test(value);
  const body = data as Partial<RetryRequest>|null;
  if (!body || typeof body!=='object' || Array.isArray(body) || !id(body.nodeId) || !id(body.expectedAttemptId) ||
      (body.agentVersion!==undefined && (!id(body.agentVersion) || !tag.test(body.agentVersion))) ||
      Object.keys(body).some(key=>!['nodeId','expectedAttemptId','agentVersion'].includes(key))) {
    throw new BadRequestException({code:'invalid_failed_node_retry',message:'请提供失败节点、失败尝试标识和可选的已审核版本号。'});
  }
  return {nodeId:body.nodeId,expectedAttemptId:body.expectedAttemptId,agentVersion:body.agentVersion};
}

async function lockTask(manager:EntityManager,taskId:string):Promise<Task> {
  const [task] = await manager.query<Task[]>(`SELECT id,state,workspace_path,revision_number,current_plan_version,authorized_capabilities,capability_versions
    FROM tasks WHERE id=$1 FOR UPDATE`,[taskId]);
  if (!task) throw new NotFoundException('未找到工单。');
  return task;
}

// The scheduler also appends the current revision's frozen assessment supplements.
const definitions = `coalesce(p.plan->'nodes','[]'::jsonb) || coalesce((SELECT jsonb_agg(r.supplement_node ORDER BY r.round)
  FROM task_acceptance_rounds r WHERE r.task_id=t.id AND r.revision_number=t.revision_number AND r.supplement_node IS NOT NULL),'[]'::jsonb)`;
const currentPlan = `p.version=(SELECT max(version) FROM task_plans WHERE task_id=t.id)
  AND (t.current_plan_version IS NULL OR p.version=t.current_plan_version) AND p.state='compiled'
  AND coalesce(p.plan->>'revisionNumber','0')=t.revision_number::text`;

async function lockPlan(manager:EntityManager,taskId:string):Promise<Plan|undefined> {
  const [plan] = await manager.query<Plan[]>(`SELECT p.id,p.version,${definitions} AS definitions,t.revision_number AS revision
    FROM task_plans p JOIN tasks t ON t.id=p.task_id WHERE t.id=$1 AND ${currentPlan} FOR SHARE OF p`,[taskId]);
  return plan;
}

/** A runtime definition alone cannot authorize a different version, even if another node uses the same capability. */
export async function hasAuditedNodeRetryPin(db:Query,pin:Pin):Promise<boolean> {
  const [match] = await db.query(`SELECT n.id FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id
    JOIN audit_events a ON a.id::text=n.definition#>>'{retryOverride,auditId}' AND a.actor='administrator' AND a.action=$7
    JOIN task_attempts old ON old.id=a.payload->>'expectedAttemptId' AND old.task_node_id=n.id AND old.state='failed'
    WHERE t.id=$1 AND n.id=$2 AND n.capability=$3 AND n.agent_id=$4 AND n.agent_version=$5 AND ${currentPlan}
      AND n.definition->>'agentVersion'=n.agent_version AND n.definition->>'agentId'=n.agent_id
      AND n.definition->'retryOverride'=(a.payload || jsonb_build_object('auditId',a.id::text))
      AND a.payload @> jsonb_build_object('taskId',t.id,'planId',p.id,'nodeId',n.id,'nodeKey',n.node_key,
        'revisionNumber',t.revision_number,'planVersion',p.version,'capability',n.capability,'agentId',n.agent_id,'agentVersion',n.agent_version)
      AND (a.payload->>'pinnedVersion') IS NOT DISTINCT FROM $6::text
      AND (t.capability_versions->>n.capability) IS NOT DISTINCT FROM $6::text
      AND NOT EXISTS(SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id)
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(${definitions}) d(node) WHERE d.node->>'id'=n.node_key
        AND d.node->>'type'='agent_call' AND d.node->>'agentId'=n.agent_id AND d.node->>'capability'=n.capability
        AND d.node->>'agentVersion'=a.payload->>'frozenVersion'
        AND ($6::text IS NULL OR $6=n.agent_id||'@'||(d.node->>'agentVersion')))`,
  [pin.taskId,pin.nodeId,pin.capability,pin.agentId,pin.agentVersion,pin.pinnedVersion,action]);
  return Boolean(match);
}

// Ignore annotations on schemas, while preserving actual output fields named "title" or "description".
function resultContract(schema:unknown):unknown {
  if (!schema || typeof schema!=='object' || Array.isArray(schema)) return schema;
  const result:Record<string,unknown>=Object.create(null);
  for (const [key,value] of Object.entries(schema)) {
    if (['$comment','title','description','examples'].includes(key)) continue;
    if (key==='properties' && value && typeof value==='object' && !Array.isArray(value))
      result[key]=Object.fromEntries(Object.entries(value).map(([name,field])=>[name,resultContract(field)]));
    else if (key==='items' || key==='additionalProperties') result[key]=resultContract(value);
    else if (key==='required' && Array.isArray(value)) result[key]=[...value].sort();
    else result[key]=value;
  }
  return result;
}

function compatible(previous:Version,candidate:Version,node:Node):boolean {
  const old = previous.manifest, next = candidate.manifest;
  if (candidate.status!=='ready' || !candidate.approved_at || !tag.test(candidate.version) ||
      candidate.version!==previous.version && !newer(candidate.version,previous.version) ||
      old.agentId!==node.agent_id || next.agentId!==node.agent_id || next.version!==candidate.version ||
      old.version!==previous.version || old.runtime!==next.runtime) return false;
  const declaration = (m:AgentManifest) => m.capabilities?.filter(c=>c.name===node.capability);
  const source = declaration(old), target = declaration(next);
  const effect = source?.[0]?.effect;
  if (source?.length!==1 || target?.length!==1 || !effect || !['read','compose','simulate'].includes(effect) || target[0].effect!==effect) return false;
  const subset = (items:readonly string[]=[],prior:readonly string[]=[]) => items.every(item=>prior.includes(item));
  const connections = (m:AgentManifest) => [...new Set([...(m.resources?.connections??[]),...(node.agent_id==='ragflow-knowledge'?['ragflow']:[])])];
  if (!subset(connections(old),connections(next)) || !subset(connections(next),connections(old)) ||
      (candidate.useRuntimeNative===true && previous.useRuntimeNative!==true) ||
      (previous.useRuntimeNative!==true && !subset(candidate.nativeSkills??[],previous.nativeSkills??[])) ||
      !subset(next.resources?.mcpTools,old.resources?.mcpTools) || !subset(next.resources?.skills,old.resources?.skills) ||
      !!old.protocolFeatures?.includes('capability_calls')!==!!next.protocolFeatures?.includes('capability_calls') ||
      !!old.protocolFeatures?.includes('transaction_work_files')!==!!next.protocolFeatures?.includes('transaction_work_files') ||
      old.protocolFeatures?.includes('verified_files') && !next.protocolFeatures?.includes('verified_files')) return false;
  try {
    toTypeBoxSchema(next.resultSchema);
    return isDeepStrictEqual(resultContract(old.resultSchema),resultContract(next.resultSchema))
      && Value.Check(toTypeBoxSchema(next.inputSchema),node.input);
  }
  catch { return false; }
}

async function existingWorkspace(task:Task,node:Node):Promise<boolean> {
  if (!node.workspace_path || !node.node_key || node.node_key==='.' || node.node_key==='..' || /[/\\]/.test(node.node_key)) return false;
  try {
    const root=await realpath(task.workspace_path);
    const directory=task.revision_number ? join(root,'revisions',String(task.revision_number),'nodes') : join(root,'nodes');
    return (await lstat(node.workspace_path)).isDirectory() && await realpath(node.workspace_path)===resolve(directory,node.node_key);
  } catch { return false; }
}

async function retryContext(manager:EntityManager,task:Task,plan:Plan):Promise<RetryContext|null> {
  if (task.state!=='failed') return null;
  const nodes = await manager.query<Node[]>(`SELECT n.id,n.node_key,n.state,n.node_type,n.agent_id,n.agent_version,n.capability,
    n.workspace_path,n.input,n.definition,n.depends_on,EXISTS(SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id) AS child,
    EXISTS(SELECT 1 FROM task_attempts a WHERE a.task_node_id=n.id) AS attempted
    FROM task_nodes n WHERE n.plan_id=$1 ORDER BY n.id FOR UPDATE OF n`,[plan.id]);
  const top = nodes.filter(n=>!n.child), failed = top.filter(n=>n.state==='failed');
  if (failed.length!==1 || nodes.some(n=>!['pending','completed','failed'].includes(n.state) || (n.state==='pending' && (n.child || n.attempted)))) return null;
  const node = failed[0];
  if (node.node_type!=='agent_call' || !node.agent_id || !node.agent_version || !node.capability ||
      (task.authorized_capabilities && !task.authorized_capabilities.includes(node.capability)) || !await existingWorkspace(task,node)) return null;
  // A completed descendant could already include a delivery. Require every previously executed node's prerequisites to remain satisfied.
  const completed = new Set(top.filter(n=>n.state==='completed').map(n=>n.node_key));
  if (top.some(n=>n.state!=='pending' && n.depends_on.some(key=>!completed.has(key)))) return null;
  const matches = plan.definitions.filter(d=>d.id===node.node_key);
  const frozen = matches[0];
  if (matches.length!==1 || frozen.type!=='agent_call' || frozen.agentId!==node.agent_id ||
      frozen.capability!==node.capability || typeof frozen.agentVersion!=='string' || !tag.test(frozen.agentVersion)) return null;
  if (Object.entries({id:node.node_key,type:'agent_call',agentId:node.agent_id,capability:node.capability,agentVersion:node.agent_version})
      .some(([key,value])=>Object.hasOwn(node.definition,key) && node.definition[key]!==value)) return null;
  const pinnedVersion = task.capability_versions[node.capability]??null;
  if (pinnedVersion && pinnedVersion!==node.agent_id+'@'+frozen.agentVersion) return null;
  if (node.agent_version!==frozen.agentVersion && !await hasAuditedNodeRetryPin(manager,{
    taskId:task.id,nodeId:node.id,agentId:node.agent_id,capability:node.capability,agentVersion:node.agent_version,pinnedVersion,
  })) return null;
  const [busy] = await manager.query(`SELECT 1 FROM task_attempts a JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id
    WHERE p.task_id=$1 AND a.state IN ('leased','stopping') LIMIT 1 FOR SHARE OF a`,[task.id]);
  const [unsettled] = await manager.query(`SELECT 1 FROM task_capability_calls WHERE plan_id=$1 AND state='waiting' LIMIT 1 FOR SHARE`,[plan.id]);
  if (busy || unsettled) return null;
  const [attempt] = await manager.query<Array<{id:string;state:string;terminal:boolean}>>(`SELECT id,state,
    result_received_at IS NOT NULL AND result->>'status'='failed' AS terminal
    FROM task_attempts WHERE task_node_id=$1 ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE`,[node.id]);
  // An ambiguous launch timeout may still own a process and its workspace. Only a confirmed terminal failure is replayable.
  if (!attempt || attempt.state!=='failed' || !attempt.terminal) return null;
  const options={taskId:task.id,nodeId:node.id,nodeKey:node.node_key,expectedAttemptId:attempt.id,
    agentId:node.agent_id,capability:node.capability,currentVersion:node.agent_version};
  const binding={...frozen,agentVersion:frozen.agentVersion};
  if(node.agent_id===trialAgent) {
    if(node.node_key!=='candidate'||node.capability!==trialCapability||node.agent_version!==trialVersion||frozen.agentVersion!==trialVersion) return null;
    const assemblyTrial=await verifiedTrialRetrySeal(manager,task.id,plan.id);
    return assemblyTrial?{node,frozen:binding,assemblyTrial,options:{...options,versions:[trialVersion]}}:null;
  }
  const [identity] = await manager.query('SELECT lifecycle FROM agents WHERE id=$1 FOR SHARE',[node.agent_id]);
  if (identity?.lifecycle!=='active') return null;
  const versions = await manager.query<Version[]>(`SELECT v.version,v.status,v.approved_at,v.manifest,c.config->'nativeSkills' AS "nativeSkills",c.config->'useRuntimeNative' AS "useRuntimeNative" FROM agent_versions v
    LEFT JOIN assembly_releases rel ON rel.agent_id=v.agent_id AND rel.version=v.version
    LEFT JOIN assembly_candidates c ON c.id=rel.candidate_id AND c.package_digest=rel.package_digest
    WHERE v.agent_id=$1 AND (v.version=$2 OR v.status='ready') ORDER BY v.version FOR SHARE OF v`,[node.agent_id,node.agent_version]);
  const previous = versions.find(item=>item.version===node.agent_version);
  if (!previous?.approved_at || !tag.test(previous.version)) return null;
  const allowed = versions.filter(v=>compatible(previous,v,node)).map(v=>v.version);
  if (!allowed.length) return null;
  allowed.sort((a,b)=>newer(a,b)?-1:newer(b,a)?1:a.localeCompare(b));
  return {node,frozen:binding,options:{...options,versions:allowed}};
}

export async function getFailedNodeRetryOptions(db:DataSource,taskId:string):Promise<FailedNodeRetryOptions|null> {
  return db.transaction(async manager=>{
    const task = await lockTask(manager,taskId);
    if (task.state!=='failed') return null;
    const plan = await lockPlan(manager,taskId);
    return plan ? (await retryContext(manager,task,plan))?.options??null : null;
  });
}

function receipt(decision:Decision,replayed:boolean):FailedNodeRetryReceipt {
  const {taskId,nodeId,expectedAttemptId,agentId,capability,previousVersion,agentVersion}=decision;
  return {taskId,nodeId,expectedAttemptId,agentId,capability,previousVersion,agentVersion,replayed};
}

/** The caller advances the normal scheduler after commit, including a replay after a crash. */
export async function retryFailedNode(db:DataSource,sessions:Pick<TaskSessionService,'append'>,taskId:string,body:unknown):Promise<FailedNodeRetryReceipt> {
  const request = parseRequest(body);
  const result = await db.transaction(async manager=>{
    const task = await lockTask(manager,taskId);
    const plan = await lockPlan(manager,taskId);
    if (!plan || ['cancelled','stopping'].includes(task.state)) throw stale();
    const [prior] = await manager.query<Array<{decision:Decision}>>(`SELECT payload->'detail' AS decision FROM task_sessions
      WHERE task_id=$1 AND kind=$2 AND payload#>>'{detail,expectedAttemptId}'=$3 ORDER BY id DESC LIMIT 1`,
    [task.id,kind,request.expectedAttemptId]);
    if (prior) {
      const d=prior.decision;
      if (d.nodeId!==request.nodeId || d.planId!==plan.id || d.revisionNumber!==task.revision_number ||
          d.agentVersion!==(request.agentVersion??d.previousVersion)) throw stale();
      return {receipt:receipt(d,true)};
    }
    const context=await retryContext(manager,task,plan);
    if (!context) throw stale();
    const {options,node,frozen}=context;
    const selected=request.agentVersion??options.currentVersion;
    if (options.nodeId!==request.nodeId || options.expectedAttemptId!==request.expectedAttemptId || !options.versions.includes(selected)) throw stale();
    const decision:Decision={taskId,nodeId:node.id,nodeKey:node.node_key,expectedAttemptId:request.expectedAttemptId,
      agentId:node.agent_id,capability:node.capability,previousVersion:node.agent_version,agentVersion:selected,
      planId:plan.id,planVersion:plan.version,revisionNumber:plan.revision,frozenVersion:frozen.agentVersion,
      pinnedVersion:task.capability_versions[node.capability]??null,...(context.assemblyTrial?{assemblyTrial:context.assemblyTrial}:{})};
    const [audit]=await manager.query<Array<{id:string}>>('INSERT INTO audit_events(actor,action,payload) VALUES($1,$2,$3::jsonb) RETURNING id::text',
      ['administrator',action,JSON.stringify(decision)]);
    const entry={kind,message:`管理员从已有工作区重试节点 ${node.node_key}，保留失败尝试及其资料。执行版本从 ${decision.previousVersion} 选定为 ${selected}。`,
      detail:{...decision,auditId:audit.id}};
    const definition={...frozen,...node.definition,agentVersion:selected,retryOverride:entry.detail};
    await manager.query("UPDATE task_nodes SET state='pending',agent_version=$2,definition=$3::jsonb,updated_at=now() WHERE id=$1",
      [node.id,selected,JSON.stringify(definition)]);
    await manager.query("UPDATE tasks SET state='running',updated_at=now() WHERE id=$1",[taskId]);
    await manager.query('INSERT INTO task_sessions(task_id,kind,payload) VALUES($1,$2,$3::jsonb)',[taskId,kind,JSON.stringify(entry)]);
    return {receipt:receipt(decision,false),entry};
  }).catch((error: unknown) => {
    if ((error as {driverError?:{constraint?:string}})?.driverError?.constraint === 'transaction_active')
      throw new ConflictException('请先恢复事务，再重试工单。');
    throw error;
  });
  if (result.entry) {
    try { await sessions.append(taskId,result.entry); }
    catch { new OperationalLogger().warn('task_retry','workspace_session_append_failed',{taskId,nodeId:result.receipt.nodeId}); }
  }
  return result.receipt;
}
