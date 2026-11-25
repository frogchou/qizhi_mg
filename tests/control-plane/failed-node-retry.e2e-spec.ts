import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { hasAuditedNodeRetryPin } from '../../apps/control-plane/src/tasks/task-node-retry';
import { TaskSchedulerService } from '../../apps/control-plane/src/tasks/task-scheduler.service';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service';
import type { TaskEnvelope } from '../../packages/agent-protocol/src';
import { requiredTestDatabaseUrl } from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const hash=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
const auth={authorization:'Bearer '+randomUUID()};
const starts:Array<{envelope:TaskEnvelope;version:string}>=[];
const old='1.0.0', release='1.0.1', write='document.write', lookup='knowledge.retrieve';
const pins={[write]:'writer@'+old,[lookup]:'search@'+old};
const emptySchema={type:'object',properties:{},additionalProperties:false};
const done={status:'succeeded',output:{},evidence:[],artifacts:[],risks:[]};
const failed={...done,status:'failed',output:{notes:'原始写作失败回执'},risks:['末章校验失败']};
let app:NestFastifyApplication,root:string;

function manifest(agentId:string,version:string,capability=write,effect='compose') {
  return {agentId,version,runtime:'native',protocolFeatures:['capability_calls','verified_files'],resources:{},
    capabilities:[{name:capability,effect}],inputSchema:emptySchema,resultSchema:emptySchema};
}
async function register(agentId:string,version:string,declaration:object,status='ready',approved=true) {
  await db.query('INSERT INTO agents(id,display_name) VALUES($1,$1) ON CONFLICT DO NOTHING',[agentId]);
  await db.query(`INSERT INTO agent_versions(id,agent_id,version,status,approved_at,manifest) VALUES($1,$2,$3,$4,
    CASE WHEN $5::boolean THEN now() END,$6::jsonb)`,[agentId+'@'+version,agentId,version,status,approved,JSON.stringify(declaration)]);
}
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'mg-retry-'));
  await db.initialize(); await db.dropDatabase(); await db.runMigrations();
  const nodeManager={requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),stopInstance:vi.fn(),
    startInstance:async (job:{envelopePath:string;version:string;instanceId:string})=>{
      starts.push({envelope:JSON.parse(await readFile(job.envelopePath,'utf8')),version:job.version});
      return {instanceId:job.instanceId,unitName:'test-'+job.instanceId};
    }};
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:hash(auth.authorization.slice(7)),
    taskRuntime:{workspaceRoot:root,instanceRuntimeRoot:join(root,'instances'),callbackBaseUrl:'http://127.0.0.1',datasetIds:[],ragflowApiKey:'',ragflowBaseUrl:''},
    nodeManager}),new FastifyAdapter(),{logger:false});
  await app.init(); await app.getHttpAdapter().getInstance().ready();
  await register('writer',old,manifest('writer',old));
  await register('writer',release,{...manifest('writer',release),resultSchema:{...emptySchema,description:'整理后的交付结果'}});
  await register('search',old,manifest('search',old,lookup,'read'));
  await register('writer','0.9.0',manifest('writer','0.9.0'));
  await register('writer','1.0.2',manifest('writer','1.0.2'),'pending_review');
  await register('writer','1.0.3',manifest('writer','1.0.3',write,'external_write'));
  await register('writer','1.0.4',{...manifest('writer','1.0.4'),resources:{connections:['ragflow']}});
  await register('writer','1.0.5',manifest('writer','1.0.5','different.capability'));
  await register('writer','1.0.6',manifest('writer','1.0.6'),'ready',false);
  await register('writer','1.0.7',{...manifest('writer','1.0.7'),resources:{mcpTools:['publish.external']}});
  await register('writer','1.0.8',{...manifest('writer','1.0.8'),protocolFeatures:[]});
  await register('writer','1.0.9',{...manifest('writer','1.0.9'),inputSchema:{type:'object',properties:{intro:{type:'string'}},required:['intro']}});
  await register('writer','1.0.10',{...manifest('writer','1.0.10'),resultSchema:{...emptySchema,properties:{description:{type:'string'}}}});
  await register('alternative','2.0.0',manifest('alternative','2.0.0'));
});
afterAll(async()=>{await app?.close(); if (db.isInitialized) await db.destroy(); if (root) await rm(root,{recursive:true,force:true});});

const getOptions=(id:string)=>app.inject({method:'GET',url:'/v1/tasks/'+id+'/retry-options',headers:auth});
const retry=(id:string,payload:object)=>app.inject({method:'POST',url:'/v1/tasks/'+id+'/retry-failed-node',headers:auth,payload});
const launched=(taskId:string)=>starts.filter(s=>s.envelope.taskId===taskId);
async function result(env:TaskEnvelope,content:Record<string,unknown>) {
  const r=await app.inject({method:'POST',url:'/internal/v1/instances/'+env.instanceId+'/result',payload:{leaseToken:env.leaseToken,
    result:{protocolVersion:'v1',taskId:env.taskId,taskNodeId:env.taskNodeId,instanceId:env.instanceId,...content}}});
  expect(r.statusCode,r.body).toBe(201);
}
async function taskWithFailure() {
  const id=randomUUID(), planId=randomUUID();
  const ws=await app.get(TaskWorkspaceService).create({id,goal:'按检索材料完成草稿并交付',acceptanceMode:'human_review'});
  await db.query(`INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,current_plan_version,authorized_capabilities,
    delegated_capabilities,capability_versions,authorized_dataset_ids) VALUES($1,'撰稿','human_review','planned',$2,1,$3,$3,$4,$5)`,
  [id,ws.root,[write,lookup],pins,['approved-library']]);
  const definition={id:'article',type:'agent_call',agentId:'writer',agentVersion:old,capability:write,input:{},workspace:{mode:'isolated'}};
  const frozen={version:'v1',nodes:[definition,{...definition,id:'delivery',dependsOn:['article']},{id:'end',type:'end',dependsOn:['delivery']}]};
  await db.query("INSERT INTO task_plans(id,task_id,version,state,plan) VALUES($1,$2,1,'compiled',$3)",[planId,id,frozen]);
  await app.get(TaskSchedulerService).advance(id);
  const initial=launched(id)[0].envelope;
  const chapter='已经写完且应当保留的章节';
  const cp=JSON.stringify({chapter:1,completed:true});
  await writeFile(join(initial.workspacePath,'chapter.md'),chapter);
  await writeFile(join(initial.workspacePath,'writer-progress.json'),cp);
  await result(initial,{status:'needs_capability',request:{requestKey:'chapter-source',capability:lookup,input:{},reason:'查证本章资料'},
    checkpoint:{schemaVersion:1,resumeKey:'chapter-source',workspaceRelativePath:'writer-progress.json',sha256:hash(cp)}});
  const child=launched(id)[1].envelope;
  await result(child,{...done,evidence:[{source:'knowledge:approved-library/fragment',excerpt:'历史检索证据'}]});
  const resumed=launched(id)[2].envelope;
  await result(resumed,{...failed,artifacts:[{path:'chapter.md',sha256:hash(chapter)}]});
  const [attempt]=await db.query('SELECT id,result FROM task_attempts WHERE instance_id=$1',[resumed.instanceId]);
  const [file]=await db.query('SELECT id FROM task_artifacts WHERE task_attempt_id=$1',[attempt.id]);
  const [downstream]=await db.query("SELECT id FROM task_nodes WHERE plan_id=$1 AND node_key='delivery'",[planId]);
  return {id,planId,frozen,initial,child,resumed,attempt,file,downstream,chapter,cp,
    body:{nodeId:resumed.taskNodeId,expectedAttemptId:attempt.id,agentVersion:release}};
}

describe('administrator retry of one terminal failed task node',()=>{
  it('lists only compatible reviewed versions, reuses chapters and evidence once under concurrent POSTs, and leaves a sibling on its own pin',async()=>{
    const s=await taskWithFailure();
    const options=await getOptions(s.id);
    expect(options.statusCode).toBe(200);
    expect(options.json()).toEqual({taskId:s.id,nodeId:s.body.nodeId,nodeKey:'article',expectedAttemptId:s.attempt.id,
      agentId:'writer',capability:write,currentVersion:old,versions:[release,old]});
    const anonymous=await app.inject({method:'POST',url:'/v1/tasks/'+s.id+'/retry-failed-node',payload:s.body});
    expect([401,403]).toContain(anonymous.statusCode);
    const held=await db.createQueryRunner();
    await held.connect(); await held.startTransaction();
    let requests:ReturnType<typeof retry>[];
    try {
      await held.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[s.id]);
      requests=[retry(s.id,s.body),retry(s.id,s.body),retry(s.id,s.body)];
    } finally { await held.commitTransaction(); await held.release(); }
    const replies=await Promise.all(requests);
    for (const r of replies) expect(r.statusCode,r.body).toBe(200);
    expect(replies.map(r=>r.json().replayed).sort()).toEqual([false,true,true]);
    expect(launched(s.id).map(l=>l.version)).toEqual([old,old,old,release]);
    const resumed=launched(s.id)[3].envelope;
    expect(resumed.taskNodeId).toBe(s.initial.taskNodeId);
    expect(resumed.workspacePath).toBe(s.initial.workspacePath);
    expect(resumed.attemptNumber).toBe(s.resumed.attemptNumber+1);
    expect(resumed.capabilityResume).toEqual(s.resumed.capabilityResume);
    expect(resumed.delegation).toEqual(s.resumed.delegation);
    expect(await readFile(join(resumed.workspacePath,resumed.capabilityResume!.checkpoint.workspaceRelativePath),'utf8')).toBe(s.cp);
    expect(await readFile(join(resumed.workspacePath,'chapter.md'),'utf8')).toBe(s.chapter);
    expect((await app.inject({method:'GET',url:'/v1/tasks/'+s.id+'/artifacts/'+s.file.id,headers:auth})).body).toBe(s.chapter);
    expect(await db.query('SELECT result FROM task_attempts WHERE id=$1',[s.attempt.id])).toEqual([{result:s.attempt.result}]);
    expect(await db.query('SELECT state,child_node_id FROM task_capability_calls WHERE plan_id=$1',[s.planId])).toEqual([{state:'returned',child_node_id:s.child.taskNodeId}]);
    expect(await db.query('SELECT plan FROM task_plans WHERE id=$1',[s.planId])).toEqual([{plan:s.frozen}]);
    expect(await db.query('SELECT authorized_capabilities,delegated_capabilities,capability_versions,authorized_dataset_ids FROM tasks WHERE id=$1',[s.id]))
      .toEqual([{authorized_capabilities:[write,lookup],delegated_capabilities:[write,lookup],capability_versions:pins,authorized_dataset_ids:['approved-library']}]);
    const audit=await db.query("SELECT actor,payload FROM audit_events WHERE action='task.failed_node_retry_requested' AND payload->>'taskId'=$1",[s.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({actor:'administrator',payload:{expectedAttemptId:s.attempt.id,previousVersion:old,agentVersion:release,planId:s.planId}});
    const session=(await readFile(join(root,s.id,'session','conversation.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(session.filter(e=>e.kind==='failed_node_retry_requested')).toHaveLength(1);
    expect(session.find(e=>e.kind==='failed_node_retry_requested').detail.auditId).toBeTruthy();
    expect((await getOptions(s.id)).json()).toBeNull();
    expect((await retry(s.id,{...s.body,agentVersion:old})).statusCode).toBe(409);
    const pin={taskId:s.id,nodeId:s.body.nodeId,capability:write,agentId:'writer',agentVersion:release,pinnedVersion:pins[write]};
    expect(await hasAuditedNodeRetryPin(db,pin)).toBe(true);
    expect(await hasAuditedNodeRetryPin(db,{...pin,nodeId:s.downstream.id})).toBe(false);
    expect(await hasAuditedNodeRetryPin(db,{...pin,pinnedVersion:'writer@2.0.0'})).toBe(false);
    await result(resumed,done);
    expect(launched(s.id)[4]).toMatchObject({version:old,envelope:{taskNodeId:s.downstream.id,attemptNumber:1}});
    expect(launched(s.id)).toHaveLength(5);
  });

  it('rejects conflicting, stale, dynamic child, unreviewed, wider, cancelled and historical requests before dispatch',async()=>{
    const s=await taskWithFailure();
    const [childAttempt]=await db.query('SELECT id FROM task_attempts WHERE task_node_id=$1',[s.child.taskNodeId]);
    for (const body of [{...s.body,nodeId:s.child.taskNodeId,expectedAttemptId:childAttempt.id},{...s.body,nodeId:s.downstream.id},
      {...s.body,expectedAttemptId:'earlier-attempt'},...['0.9.0','1.0.2','1.0.3','1.0.4','1.0.5','1.0.6','1.0.7','1.0.8','1.0.9','1.0.10','2.0.0'].map(agentVersion=>({...s.body,agentVersion}))]) {
      expect((await retry(s.id,body)).statusCode).toBe(409);
    }
    expect((await retry(s.id,{...s.body,authorizedDatasetIds:['other']})).statusCode).toBe(400);
    expect((await retry(s.id,{nodeId:s.body.nodeId})).statusCode).toBe(400);
    await db.query("UPDATE tasks SET state='cancelled' WHERE id=$1",[s.id]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query("UPDATE tasks SET state='failed',current_plan_version=2,revision_number=1 WHERE id=$1",[s.id]);
    await db.query("INSERT INTO task_plans(id,task_id,version,state,plan) VALUES($1,$2,2,'compiled',$3)",[randomUUID(),s.id,{...s.frozen,revisionNumber:1}]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    expect(launched(s.id)).toHaveLength(3);
  });

  it('refuses ambiguous ownership and a second blocker, including leases on older plan rows',async()=>{
    const s=await taskWithFailure();
    await db.query("UPDATE task_nodes SET state='failed' WHERE id=$1",[s.downstream.id]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query("UPDATE task_nodes SET state='completed' WHERE id=$1",[s.downstream.id]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query("UPDATE task_nodes SET state='pending' WHERE id=$1",[s.downstream.id]);
    const pastPlan=randomUUID(),pastNode=randomUUID(),pastAttempt=randomUUID();
    await db.query("INSERT INTO task_plans(id,task_id,version,state,plan) VALUES($1,$2,0,'compiled',$3)",[pastPlan,s.id,s.frozen]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'prior','running')",[pastNode,pastPlan]);
    await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state)
      VALUES($1,$2,$1,1,'prior',now()+interval '1 minute','stopping')`,[pastAttempt,pastNode]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query("UPDATE task_attempts SET state='cancelled' WHERE id=$1",[pastAttempt]);
    await db.query('UPDATE task_attempts SET result_received_at=NULL WHERE id=$1',[s.attempt.id]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query('UPDATE task_attempts SET result_received_at=now() WHERE id=$1',[s.attempt.id]);
    const workspace=s.resumed.workspacePath;
    await db.query('UPDATE task_nodes SET workspace_path=$2 WHERE id=$1',[s.body.nodeId,join(workspace,'missing')]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    await db.query('UPDATE task_nodes SET workspace_path=$2 WHERE id=$1',[s.body.nodeId,workspace]);
    await db.query('UPDATE tasks SET authorized_capabilities=$2 WHERE id=$1',[s.id,[lookup]]);
    expect((await retry(s.id,s.body)).statusCode).toBe(409);
    expect(launched(s.id)).toHaveLength(3);
  });

  it('defaults to the failed version and permits a later explicit retry only against its new failed attempt',async()=>{
    const s=await taskWithFailure();
    const plain={nodeId:s.body.nodeId,expectedAttemptId:s.attempt.id};
    const replay=await retry(s.id,plain);
    expect(replay.statusCode,replay.body).toBe(200);
    expect(replay.json()).toMatchObject({agentVersion:old,previousVersion:old,replayed:false});
    const continued=launched(s.id)[3].envelope;
    await result(continued,failed);
    expect((await retry(s.id,plain)).json()).toMatchObject({replayed:true,agentVersion:old});
    expect(launched(s.id)).toHaveLength(4);
    const current=(await getOptions(s.id)).json();
    expect(current.expectedAttemptId).not.toBe(s.attempt.id);
    const upgrade=await retry(s.id,{...s.body,expectedAttemptId:current.expectedAttemptId});
    expect(upgrade.statusCode,upgrade.body).toBe(200);
    expect(launched(s.id).at(-1)).toMatchObject({version:release,envelope:{taskNodeId:s.body.nodeId}});
  });
});
