import { BadRequestException, ConflictException } from '@nestjs/common';
import { Value } from '@sinclair/typebox/value';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import type { AgentResult, InteractionCheckpoint, TaskEnvelope } from '../../../../packages/agent-protocol/src/index.js';
import { CapabilityCatalogService } from '../planning/capability-catalog.service.js';
import { toTypeBoxSchema } from '../planning/capability-schema.js';
import { maxCallDepth, maxTaskCalls } from './capability-scope.js';
import { assemblyScopes } from '../assembly/scopes.js';
import { TaskArtifactService } from './task-artifact.service.js';
import type { TaskWorkspaceService } from './task-workspace.service.js';

type Request = Extract<AgentResult,{status:'needs_capability'}>;
type Context = {taskId:string; planId:string; nodeId:string; nodeKey:string; nodeWorkspace:string; revisionNumber:number; attemptId:string; leaseToken:string};
type ReadyVersion = {agent_id:string; version:string; manifest:{inputSchema:unknown;capabilities:{name:string;effect?:string}[]}};
const budgetExhausted = '本任务的动态调用次数已用完。';

/** Runs under the task row lock. A request binds a reviewed version exactly once. */
type Grants = {source_system?:string;delegated_capabilities:string[];authorized_capabilities:string[]|null;capability_versions:Record<string,string>};
async function resolveRequest(manager: EntityManager, ctx: Context, scope: Grants, request: Request['request'], count: number) {
  if (count >= maxTaskCalls) return {denial:budgetExhausted};
  if (!scope.delegated_capabilities.includes(request.capability)) return {denial:'该能力超出本任务授权范围。'};
  const scopes=await assemblyScopes(manager,ctx.nodeId);
  if(scopes.some(s=>!s.config.capabilities.includes(request.capability))) return {denial:'该能力超出装配版本声明的委托范围。'};
  const ancestors = await manager.query<Array<{capability:string}>>(`WITH RECURSIVE ancestors AS (
    SELECT id,capability FROM task_nodes WHERE id=$1 UNION ALL
    SELECT n.id,n.capability FROM ancestors a JOIN task_capability_calls c ON c.child_node_id=a.id
      JOIN task_nodes n ON n.id=c.parent_node_id
    ) SELECT capability FROM ancestors`,[ctx.nodeId]);
  if (ancestors.length >= maxCallDepth || ancestors.some(n => n.capability === request.capability)) return {denial:'已达到嵌套深度或出现循环调用。'};
  const [version] = await manager.query<ReadyVersion[]>(`SELECT agent_id,version,manifest FROM agent_versions v
    WHERE status='ready' AND manifest->'capabilities' @> $1::jsonb AND ($2::text IS NULL OR id=$2)
      AND (NOT $3::boolean OR NOT EXISTS(SELECT 1 FROM assembly_releases r WHERE r.agent_id=v.agent_id AND r.version=v.version))
    ORDER BY agent_id,approved_at DESC NULLS LAST,created_at DESC,id LIMIT 1 FOR SHARE`,
    [JSON.stringify([{name:request.capability,...(scope.authorized_capabilities===null?{effect:'read'}:{})}]),scope.capability_versions[request.capability]??null,scope.source_system==='feishu']);
  if (!version) return {denial:'请求的能力当前没有就绪版本。'};
  if(scopes.some(s=>s.trial)&&version.manifest.capabilities.find(c=>c.name===request.capability)?.effect==='external_write')
    return {denial:'试跑不能执行真实对外写入，请选用模拟能力。'};
  const filled = structuredClone(request.input);
  for (const file of request.files??[]) {
    if (!Object.hasOwn(request.input,file.target) || !Array.isArray(request.input[file.target]) || (request.input[file.target] as unknown[]).length) return {denial:'文件绑定需要指定空数组输入字段。'};
    (filled[file.target] as string[]).push('input/verified-file');
  }
  if (!Value.Check(toTypeBoxSchema(version.manifest.inputSchema),filled)) return {denial:'请求参数与已审核的能力输入格式不符。'};
  return {version};
}

type BoundFile = NonNullable<TaskEnvelope['artifactInputs']>[number];

// An instance may share its existing grants or an explicitly prepared outgoing/ file.
// This excludes envelope.json, checkpoints and files belonging to other nodes.
async function readOutgoing(ctx:Context, files:BoundFile[]) {
  if (!files.length) return [];
  const envelope:TaskEnvelope = JSON.parse(await readFile(join(ctx.nodeWorkspace,'envelope.json'),'utf8'));
  const grants = [...(envelope.taskInputs??[]),...(envelope.artifactInputs??[]),...(envelope.capabilityResume?.result.artifacts??[])];
  const base = await realpath(ctx.nodeWorkspace);
  const verified = [];
  let total = 0;
  for (const file of files) {
    const canonical = await realpath(resolve(base,file.path));
    const local = relative(base,canonical);
    const stat = await lstat(canonical);
    if (isAbsolute(file.path) || !local || isAbsolute(local) || local.startsWith('..') || !stat.isFile()
      || canonical!==resolve(base,file.path) || (!local.startsWith('outgoing'+sep) && !grants.some(g=>g.path===file.path && g.sha256===file.sha256))) throw new Error('文件未获授权。');
    total+=stat.size;
    if (total>32*1024*1024) throw new Error('超出传递上限。');
    const bytes=await readFile(canonical);
    if(createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw new Error('文件摘要不一致。');
    verified.push({file,bytes});
  }
  return verified;
}

export async function recordCapabilityCall(db:DataSource, workspaces:TaskWorkspaceService, ctx:Context, result:Request, checkpoint:InteractionCheckpoint) {
  return db.transaction(async manager => {
    const [task] = await manager.query<Array<Grants&{state:string;revision_number:number}>>(
      'SELECT state,source_system,delegated_capabilities,authorized_capabilities,capability_versions,revision_number FROM tasks WHERE id=$1 FOR UPDATE',[ctx.taskId]);
    if (!task || !['running','planned','awaiting_user_input'].includes(task.state) || task.revision_number !== ctx.revisionNumber)
      throw new ConflictException('工单已停止或已转入新版本。');
    const [caller] = await manager.query(`SELECT v.id FROM task_nodes n JOIN agent_versions v ON v.agent_id=n.agent_id AND v.version=n.agent_version
      WHERE n.id=$1 AND v.manifest->'protocolFeatures' ? 'capability_calls'`,[ctx.nodeId]);
    if (!caller && !(await assemblyScopes(manager,ctx.nodeId)).some(s=>s.trial&&s.current)) throw new BadRequestException('该版本未声明支持能力调用和恢复。');
    const [, claimed] = await manager.query(`UPDATE task_attempts SET state='yielded',result=$2::jsonb,result_received_at=now(),updated_at=now()
      WHERE id=$1 AND state='leased' AND lease_token=$3 AND lease_expires_at>now()`,[ctx.attemptId,JSON.stringify({...result,checkpoint}),ctx.leaseToken]);
    if (!claimed) {
      const [same] = await manager.query(`SELECT id FROM task_attempts WHERE id=$1 AND state='yielded' AND lease_token=$2
        AND lease_expires_at>now() AND result->'request'=$3::jsonb
        AND result->'checkpoint'->>'sha256'=$4`,[ctx.attemptId,ctx.leaseToken,JSON.stringify(result.request),checkpoint.sha256]);
      if (same) return {state:'duplicate',childKey:null,explanation:undefined};
      throw new ConflictException('本次执行已交回或租约已失效。');
    }
    const [{count,denials,exhausted}] = await manager.query<Array<{count:number;denials:number;exhausted:boolean}>>(`SELECT count(c.child_node_id)::int AS count,
      count(*) FILTER (WHERE c.parent_node_id=$2 AND c.state='denied')::int AS denials,
      coalesce(bool_or(c.parent_node_id=$2 AND c.explanation=$3),false) AS exhausted
      FROM task_capability_calls c JOIN task_plans p ON p.id=c.plan_id WHERE p.task_id=$1`,[ctx.taskId,ctx.nodeId,budgetExhausted]);
    const [{duplicate}] = await manager.query<Array<{duplicate:boolean}>>('SELECT EXISTS(SELECT 1 FROM task_capability_calls WHERE parent_node_id=$1 AND request_key=$2) AS duplicate',[ctx.nodeId,result.request.requestKey]);
    // A reused key on a *new* execution or a runaway caller must stop visibly. Network redelivery of the same attempt is handled before this point.
    if (duplicate || exhausted || denials>=4) {
      const explanation = duplicate ? '智能体重复提交已处理的调用编号。' : exhausted ? '智能体在收到预算耗尽回执后再次请求调用。' : '该节点累计提交了多次无法执行的请求。';
      await manager.query("UPDATE task_nodes SET state='failed',output=$2::jsonb,updated_at=now() WHERE id=$1",[ctx.nodeId,JSON.stringify({status:'failed',output:{message:explanation},risks:[explanation],evidence:[],artifacts:[]})]);
      return {state:'failed',childKey:null,explanation};
    }

    let {version,denial} = await resolveRequest(manager,ctx,task,result.request,count);
    let outgoing: Awaited<ReturnType<typeof readOutgoing>> = [];
    if (version && result.request.files?.length) {
      try { outgoing=await readOutgoing(ctx,result.request.files); }
      catch {version=undefined;denial='子调用文件超出授权范围、超过大小限制或摘要不符。';}
    }
    const callId = randomUUID();
    let childId: string | null = null;
    let childKey: string | null = null;
    const inputGrants:BoundFile[] = [];
    if (version) {
      childId = randomUUID();
      childKey = 'call-'+callId;
      const directory = await workspaces.createNodeWorkspace(ctx.taskId,childKey,ctx.revisionNumber);
      const input=structuredClone(result.request.input);
      if (outgoing.length) {
        const incoming=join(directory,'input','from-parent');
        await mkdir(incoming,{recursive:true});
        for (const {file,bytes} of outgoing) {
          const path=join(incoming,String(inputGrants.length+1)+'-'+basename(file.path));
          await writeFile(path,bytes,{mode:0o600,flag:'wx'});
          const bound=relative(directory,path);
          (input[file.target] as string[]).push(bound);
          inputGrants.push({target:file.target,path:bound,sha256:file.sha256});
        }
      }
      const definition = {id:childKey,type:'agent_call',capability:result.request.capability,agentId:version.agent_id,
        agentVersion:version.version,input,workspace:{mode:'isolated'},dependsOn:[]};
      await manager.query(`INSERT INTO task_nodes(id,plan_id,node_key,state,node_type,definition,input,capability,agent_id,agent_version,workspace_path,display_title,rationale)
        VALUES($1,$2,$3,'pending','agent_call',$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11)`,[childId,ctx.planId,childKey,JSON.stringify(definition),
        JSON.stringify(definition.input),definition.capability,version.agent_id,version.version,directory,definition.capability,result.request.reason]);
    }
    await manager.query(`INSERT INTO task_capability_calls(id,plan_id,parent_node_id,parent_attempt_id,child_node_id,request_key,capability,reason,checkpoint,state,explanation,settled_at,input_grants)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,CASE WHEN $10='denied' THEN now() END,$12::jsonb)`,
      [callId,ctx.planId,ctx.nodeId,ctx.attemptId,childId,result.request.requestKey,result.request.capability,result.request.reason,JSON.stringify(checkpoint),version?'waiting':'denied',denial??null,JSON.stringify(inputGrants)]);
    await manager.query('UPDATE task_nodes SET state=$2,updated_at=now() WHERE id=$1',[ctx.nodeId,version?'awaiting_capability':'pending']);
    return {state:version?'waiting':'denied',childKey,explanation:denial};
  });
}

/** One transaction claims the child outcome and wakes only its waiting parent. Safe to replay at startup. */
export async function settleCapabilityCalls(db:DataSource,planId:string) {
  return db.transaction(async manager => {
    const [changed] = await manager.query(`UPDATE task_capability_calls c SET state='returned',settled_at=now()
      FROM task_nodes child WHERE c.plan_id=$1 AND c.child_node_id=child.id AND c.state='waiting' AND child.state IN ('completed','failed')
      RETURNING c.id,c.parent_node_id,c.capability,child.state AS child_state,c.request_key`,[planId]) as [Array<{id:string;parent_node_id:string;capability:string;child_state:string;request_key:string}>,number];
    for (const call of changed) await manager.query("UPDATE task_nodes SET state='pending',updated_at=now() WHERE id=$1 AND state='awaiting_capability'",[call.parent_node_id]);
    return changed;
  });
}

export async function delegationForNode(db:DataSource, taskId:string, grants:string[],pins:Record<string,string>,defaultReadOnly:boolean,privateOrder=false): Promise<NonNullable<TaskEnvelope['delegation']>> {
  if (!grants.length) return {capabilities:[],catalog:[],remainingCalls:0};
  const pinned=Object.keys(pins).length>0;
  const [ready,[{count}]] = await Promise.all([new CapabilityCatalogService(db).listReady(pinned?Object.values(pins):undefined,privateOrder),
    db.query<Array<{count:number}>>('SELECT count(c.child_node_id)::int AS count FROM task_capability_calls c JOIN task_plans p ON p.id=c.plan_id WHERE p.task_id=$1',[taskId])]);
  const catalog = ready.filter(c => grants.includes(c.capability) && (!pinned || pins[c.capability]===c.agentId+'@'+c.version) && (!defaultReadOnly || c.effect==='read'))
    .map(({capability,description,inputSchema})=>({capability,description,inputSchema}));
  return {capabilities:[...new Set(catalog.map(c => c.capability))], catalog, remainingCalls:Math.max(0,maxTaskCalls-count)};
}

type Resume = NonNullable<TaskEnvelope['capabilityResume']>;
export async function capabilityResumeForNode(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,nodeId:string,workspace:string):Promise<Resume|undefined> {
  const [call] = await db.query<Array<{id:string;request_key:string;capability:string;checkpoint:Resume['checkpoint'];explanation:string|null;state:string;
    child_node_id:string|null;child_state:string|null;child_output?:Partial<Resume['result']>}>>(`SELECT c.*,child.state AS child_state,child.output AS child_output
    FROM task_capability_calls c LEFT JOIN task_nodes child ON c.child_node_id=child.id
    WHERE c.parent_node_id=$1 AND c.state IN ('denied','returned') AND c.parent_attempt_id=(
      SELECT id FROM task_attempts WHERE task_node_id=$1 AND state='yielded' ORDER BY attempt_number DESC LIMIT 1)`,[nodeId]);
  if (!call) return;
  const child = call.child_output;
  const result:Resume['result'] = {status:call.state==='denied'?'denied':call.child_state==='completed'?'succeeded':'failed',
    output:child?.output??{},evidence:child?.evidence??[],risks:call.explanation?[call.explanation]:child?.risks??[],artifacts:[]};
  if (result.status==='failed' && !result.risks.length) result.risks.push('子调用执行失败。');
  if (call.child_node_id && child?.artifacts?.length) {
    const archive = new TaskArtifactService(db,workspaces);
    const records = await db.query<Array<{id:string;original_path:string;sha256:string}>>(`SELECT f.id,f.original_path,f.sha256 FROM task_artifacts f JOIN task_attempts a ON a.id=f.task_attempt_id
      WHERE f.task_id=$1 AND f.task_node_id=$2 AND a.instance_id=(SELECT output->>'instanceId' FROM task_nodes WHERE id=$2)`,[taskId,call.child_node_id]);
    const directory = join(workspace,'input','capabilities',call.id);
    await mkdir(directory,{recursive:true});
    if (!(await realpath(directory)).startsWith((await realpath(workspace))+sep)) throw new Error('子调用制品目标目录无效。');
    for (const file of child.artifacts) {
      const record = records.find(r=>r.original_path===file.path && r.sha256===file.sha256);
      if (!record) throw new Error('缺少本次子调用的归档制品。');
      const verified = await archive.openForDownload(taskId,record.id);
      const path = join(directory,record.id+'-'+basename(file.path));
      const temporary = path+'.'+randomUUID()+'.tmp';
      await writeFile(temporary,verified.content,{flag:'wx',mode:0o600});
      await rename(temporary,path);
      result.artifacts.push({path:relative(workspace,path),sha256:file.sha256});
    }
  }
  return {requestKey:call.request_key,capability:call.capability,checkpoint:call.checkpoint,result};
}
