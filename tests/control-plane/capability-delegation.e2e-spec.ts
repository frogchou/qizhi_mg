import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter,type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskSchedulerService } from '../../apps/control-plane/src/tasks/task-scheduler.service';
import { TaskRecoveryService } from '../../apps/control-plane/src/tasks/task-recovery.service';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { CodexPlannerService, type PlannerOutput } from '../../apps/control-plane/src/planning/codex-planner.service';
import { PlanningService } from '../../apps/control-plane/src/planning/planning.service';
import { requiredTestDatabaseUrl } from './test-database';
import type { TaskEnvelope } from '../../packages/agent-protocol/src';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const digest = (s:string) => createHash('sha256').update(s).digest('hex');
const admin = randomUUID();
let app:NestFastifyApplication, root:string, taskId:string;
const starts:TaskEnvelope[] = [];
beforeAll(async()=>{
  await db.initialize();
  root=await mkdtemp(join(tmpdir(),'mg-call-test-'));
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:digest(admin),
    taskRuntime:{workspaceRoot:root,callbackBaseUrl:'http://127.0.0.1',instanceRuntimeRoot:join(root,'runtime'),datasetIds:[],ragflowBaseUrl:'http://invalid.test',ragflowApiKey:''},
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn(),revokeVersion:vi.fn(),stopInstance:vi.fn(),startInstance:async (r:{instanceId:string;envelopePath:string})=>{
      starts.push(JSON.parse(await readFile(r.envelopePath,'utf8')));return {instanceId:r.instanceId,unitName:'stub-'+r.instanceId};
    }} as any}),new FastifyAdapter(),{logger:false});
  await app.init();await app.getHttpAdapter().getInstance().ready();
});
afterAll(async()=>{await app.close();await db.destroy();await rm(root,{recursive:true,force:true});});
beforeEach(async()=>{
  starts.length=0;taskId=randomUUID();
  await db.dropDatabase();await db.runMigrations();
  const work=await app.get(TaskWorkspaceService).create({id:taskId,goal:'写长文',acceptanceMode:'human_review'});
  await db.query("INSERT INTO tasks(id,goal,acceptance_mode,state,workspace_path,authorized_capabilities,delegated_capabilities) VALUES($1,'写长文','human_review','planned',$2,$3,$3)",[taskId,work.root,['documents.write','lookup.read']]);
  for (const [id,capability] of [['writer','documents.write'],['lookup','lookup.read'],['other','outside.read']]) {
    const schema={type:'object',properties:{},additionalProperties:false};
    await db.query('INSERT INTO agents(id,display_name) VALUES($1,$1)',[id]);
    await db.query("INSERT INTO agent_versions(id,agent_id,version,status,manifest) VALUES($1,$2,'1.0.0','ready',$3)",[id+'@1.0.0',id,
      JSON.stringify({protocolFeatures:['capability_calls','verified_files'],capabilities:[{name:capability,effect:'read'}],inputSchema:schema,resultSchema:schema})]);
  }
  const node={id:'write',type:'agent_call',agentId:'writer',agentVersion:'1.0.0',capability:'documents.write',workspace:{mode:'isolated'},input:{}};
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,$3,'compiled')",[randomUUID(),taskId,{version:'v1',nodes:[node,{id:'end',type:'end',dependsOn:['write']}]}]);
  await app.get(TaskSchedulerService).advance(taskId);
});
function post(e:TaskEnvelope, result:Record<string,unknown>, token=e.leaseToken) {
  return app.inject({method:'POST',url:'/internal/v1/instances/'+e.instanceId+'/result',payload:{leaseToken:token,result:{
    protocolVersion:'v1',instanceId:e.instanceId,taskId:e.taskId,taskNodeId:e.taskNodeId,...result}}});
}
async function request(e:TaskEnvelope,capability:string,requestKey='chapter-1',input={}) {
  const source=JSON.stringify({next:'继续撰写',requestKey});
  await writeFile(join(e.workspacePath,'progress.json'),source);
  return {status:'needs_capability',request:{requestKey,capability,input,reason:'核实本章资料'},checkpoint:{schemaVersion:1,resumeKey:requestKey,workspaceRelativePath:'progress.json',sha256:digest(source)}};
}
const emptyResult = {status:'succeeded',output:{},risks:[],evidence:[],artifacts:[]};

// Pause automatic planning so the registry can change between real HTTP intake and real compilation.
async function intake(authorizedCapabilities?: string[]) {
  const blocker = vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(() => {});
  try {
    const res = await app.inject({method:'POST',url:'/v1/tasks',headers:{authorization:'Bearer '+admin},
      payload:{goal:'核实资料后写一份内部报告',acceptanceMode:'human_review',...(authorizedCapabilities ? {authorizedCapabilities} : {})}});
    expect(res.statusCode).toBe(201);
    return res.json<{taskId:string}>().taskId;
  } finally { blocker.mockRestore(); }
}

async function compileWriter(id: string, withLookup: boolean) {
  const call = (id: string, capability: string, dependsOn: string[]) =>
    ({id,type:'agent_call' as const,capability,input:{},dependsOn,workspace:{mode:'isolated' as const}});
  const plan: PlannerOutput = {intent:'写报告',summary:'先核实资料，再撰写报告',deliverables:['报告'],assumptions:[],risks:[],
    nodeReasons:{lookup:'核实资料',write:'完成报告'},plan:{version:'v1',nodes:[
      ...(withLookup ? [call('lookup','lookup.read',[])] : []),
      call('write','documents.write',withLookup ? ['lookup'] : []),
      {id:'end',type:'end',dependsOn:['write']},
    ]}};
  const proposal = vi.spyOn(app.get(CodexPlannerService),'plan').mockResolvedValue(plan);
  try {
    const compiled = await app.get(PlanningService).createAndCompile(id);
    return {compiled,catalog:proposal.mock.calls[0][0].capabilities};
  } finally { proposal.mockRestore(); }
}

describe('task-scoped dynamic capability scheduling',()=>{
  it.each(['explicit','implicit'] as const)('keeps %s read grants bound in the planner, dispatch and resumed calls across registry changes', async mode => {
    const scope = mode === 'explicit' ? ['documents.write','lookup.read'] : undefined;
    const id = await intake(scope);
    const delayed = await intake(scope);
    const [task] = await db.query('SELECT authorized_capabilities,capability_versions FROM tasks WHERE id=$1',[id]);
    expect(task.authorized_capabilities).toEqual(scope ?? null);
    expect(task.capability_versions['lookup.read']).toBe('lookup@1.0.0');
    // Both a higher version of the same provider and a competing provider become ready after intake.
    await db.query("INSERT INTO agents(id,display_name) VALUES('aaa-alternate','替代检索')");
    await db.query(`INSERT INTO agent_versions(id,agent_id,version,status,approved_at,manifest)
      SELECT 'lookup@2.0.0','lookup','2.0.0','ready',now(),manifest FROM agent_versions WHERE id='lookup@1.0.0'
      UNION ALL
      SELECT 'aaa-alternate@1.0.0','aaa-alternate','1.0.0','ready',now(),manifest FROM agent_versions WHERE id='lookup@1.0.0'`);
    const latest = await app.inject({method:'GET',url:'/v1/tasks/capability-options',headers:{authorization:'Bearer '+admin}});
    expect(latest.json().find((c:{capability:string})=>c.capability==='lookup.read')).toMatchObject({agentId:'aaa-alternate'});
    const {catalog,compiled} = await compileWriter(id,true);
    expect(catalog.filter(c=>c.capability==='lookup.read')).toMatchObject([{agentId:'lookup',version:'1.0.0'}]);
    expect(compiled.nodes.find(n=>n.id==='lookup')).toMatchObject({agentId:'lookup',agentVersion:'1.0.0'});
    await app.get(TaskSchedulerService).advance(id);
    const forTask = () => starts.filter(envelope=>envelope.taskId===id);
    const baseline = forTask()[0];
    expect((await post(baseline,emptyResult)).statusCode).toBe(201);
    const writer = forTask()[1];
    expect(writer.delegation?.capabilities).toContain('lookup.read');
    expect((await post(writer,await request(writer,'lookup.read','first-source'))).statusCode).toBe(201);
    const child = forTask()[2];
    const [binding] = await db.query('SELECT agent_id,agent_version FROM task_nodes WHERE id=$1',[child.taskNodeId]);
    expect(binding).toEqual({agent_id:'lookup',agent_version:'1.0.0'});
    await db.query("UPDATE agent_versions SET status='offline' WHERE id='lookup@1.0.0'");
    expect((await post(child,emptyResult)).statusCode).toBe(201);
    const resumed = forTask()[3];
    expect(resumed.delegation?.capabilities).not.toContain('lookup.read');
    expect((await post(resumed,await request(resumed,'lookup.read','after-offline'))).statusCode).toBe(201);
    expect(forTask()).toHaveLength(5);
    expect(forTask()[4]).toMatchObject({taskNodeId:writer.taskNodeId,capabilityResume:{requestKey:'after-offline',result:{status:'denied'}}});
    const [denied] = await db.query('SELECT state,child_node_id FROM task_capability_calls WHERE parent_node_id=$1 AND request_key=$2',[writer.taskNodeId,'after-offline']);
    expect(denied).toEqual({state:'denied',child_node_id:null});
    // A second task frozen at the same intake generation begins planning only after the original provider is offline.
    expect((await compileWriter(delayed,false)).catalog.filter(c=>c.capability==='lookup.read')).toEqual([]);
  });

  it('accepts concurrent redelivery once and writes just one child, launch and request event', async()=>{
    const writer = starts[0];
    const payload = await request(writer,'lookup.read','concurrent-delivery');
    const replies = await Promise.all(Array.from({length:4},()=>post(writer,payload)));
    expect(replies.map(r=>r.statusCode)).toEqual([201,201,201,201]);
    const rows = await db.query('SELECT id,child_node_id FROM task_capability_calls WHERE parent_node_id=$1 AND request_key=$2',[writer.taskNodeId,'concurrent-delivery']);
    expect(rows).toHaveLength(1);
    expect(starts.map(e=>e.taskNodeId)).toEqual([writer.taskNodeId,rows[0].child_node_id]);
    expect(await db.query(`SELECT n.id FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
      WHERE p.task_id=$1 AND n.capability='lookup.read'`,[taskId])).toEqual([{id:rows[0].child_node_id}]);
    const launches = await db.query(`SELECT e.id FROM task_activity_events e JOIN task_nodes n ON n.node_key=e.detail->>'nodeKey'
      WHERE e.task_id=$1 AND e.kind='agent_launch_requested' AND n.id=$2`,[taskId,rows[0].child_node_id]);
    expect(launches).toHaveLength(1);
    const events = await db.query("SELECT kind FROM task_activity_events WHERE task_id=$1 AND detail->>'requestKey'=$2",[taskId,'concurrent-delivery']);
    expect(events).toEqual([{kind:'capability_waiting'}]);
    const transcript = (await readFile(join(root,taskId,'session/conversation.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(transcript.filter(entry=>entry.detail?.requestKey==='concurrent-delivery').map(entry=>entry.kind)).toEqual(['capability_waiting']);
  });

  it('delivers a bound file to an old v1 provider without adding unnegotiated envelope fields', async()=>{
    const schema = {type:'object',required:['files'],properties:{files:{type:'array',items:{type:'string'},minItems:1}}};
    await db.query("UPDATE agent_versions SET manifest=jsonb_set(manifest-'protocolFeatures','{inputSchema}',$1::jsonb) WHERE id='lookup@1.0.0'",[JSON.stringify(schema)]);
    const parent = starts[0], path = 'outgoing/source.md', content = '旧协议读取的材料';
    await mkdir(join(parent.workspacePath,'outgoing'),{recursive:true});
    await writeFile(join(parent.workspacePath,path),content);
    const payload=await request(parent,'lookup.read','legacy-source',{files:[]});
    expect((await post(parent,{...payload,request:{...payload.request,files:[{target:'files',path,sha256:digest(content)}]}})).statusCode).toBe(201);
    const legacy=starts[1];
    expect(legacy.taskNodeId).not.toBe(parent.taskNodeId);
    const originalFields = ['protocolVersion','taskId','taskNodeId','instanceId','attemptNumber','leaseToken','workspacePath','taskRoot',
      'nodeWorkspacePath','sharingGroup','input','taskInputs','callback','resultCallback','deadlineAt','checkpointRef','resume'];
    expect(Object.keys(legacy).filter(key=>!originalFields.includes(key))).toEqual([]);
    expect(legacy.input.files).toHaveLength(1);
    expect(await readFile(join(legacy.workspacePath,(legacy.input.files as string[])[0]),'utf8')).toBe(content);
    expect((await post(legacy,await request(legacy,'documents.write','unnegotiated'))).statusCode).toBe(400);
    expect(starts).toHaveLength(2);
    expect((await post(legacy,emptyResult)).statusCode).toBe(201);
    expect(starts[2]).toMatchObject({taskNodeId:parent.taskNodeId,capabilityResume:{result:{status:'succeeded'}}});
  });

  it('allows an undeclared preference within the task grant and resumes exactly once with evidence and verified child files after a restart', async()=>{
    const parent=starts[0], payload=await request(parent,'lookup.read');
    expect((await post(parent,payload,'invalid')).statusCode).toBe(403);
    expect((await post(parent,payload)).statusCode).toBe(201);
    expect((await post(parent,payload)).statusCode).toBe(201);
    expect(starts).toHaveLength(2);
    const child=starts[1];
    expect(child.taskId).toBe(parent.taskId);expect(child.workspacePath).not.toBe(parent.workspacePath);
    await app.get(TaskRecoveryService).recoverInterrupted();
    expect(starts).toHaveLength(2);
    await writeFile(join(child.workspacePath,'proof.txt'),'test evidence');
    const evidence=[{source:'test-doc',excerpt:'适用范围已核对'}];
    expect((await post(child,{...emptyResult,evidence,artifacts:[{path:'proof.txt',sha256:digest('test evidence')}]})).statusCode).toBe(201);
    expect(starts).toHaveLength(3);
    const resumed=starts[2],receipt=resumed.capabilityResume!;
    expect(resumed.taskNodeId).toBe(parent.taskNodeId);expect(receipt.result.evidence).toEqual(evidence);
    expect(receipt.result.artifacts[0].path).not.toBe('proof.txt');
    expect(await readFile(join(resumed.workspacePath,receipt.result.artifacts[0].path),'utf8')).toBe('test evidence');
    expect(digest(await readFile(join(resumed.workspacePath,receipt.checkpoint.workspaceRelativePath),'utf8'))).toBe(receipt.checkpoint.sha256);
    expect((await post(resumed,await request(resumed,'lookup.read','chapter-2'))).statusCode).toBe(201);
    expect((await post(starts[3],{...emptyResult,status:'failed',risks:['来源暂时不可用']})).statusCode).toBe(201);
    expect(starts[4].capabilityResume?.result).toMatchObject({status:'failed',risks:['来源暂时不可用']});
    const detail=await app.inject({method:'GET',url:'/v1/tasks/'+taskId,headers:{authorization:'Bearer '+admin}});
    expect(detail.json().capabilityCalls).toHaveLength(2);
    expect(detail.json().task.state).toBe('running');
  });
  it.each([['outside.read',{},'授权范围'],['lookup.read',{unexpected:true},'输入格式'],['documents.write',{},'循环调用']])(
    'continues the parent with a denial for %s',async(capability,input,reason)=>{
      const e=starts[0];expect((await post(e,await request(e,String(capability),'request',input as object))).statusCode).toBe(201);
      expect(starts).toHaveLength(2);expect(starts[1].taskNodeId).toBe(e.taskNodeId);
      expect(starts[1].capabilityResume?.result.status).toBe('denied');expect(starts[1].capabilityResume?.result.risks.join(' ')).toContain(reason);
    });
  it('stops a suspended parent and active child and rejects their late results',async()=>{
    const parent=starts[0]; await post(parent,await request(parent,'lookup.read'));
    const stop=await app.inject({method:'POST',url:'/v1/tasks/'+taskId+'/stop',headers:{authorization:'Bearer '+admin}});
    expect(stop.statusCode).toBe(200);
    expect((await post(starts[1],emptyResult)).statusCode).toBe(409);
    await app.get(TaskRecoveryService).recoverInterrupted();
    expect(starts).toHaveLength(2);
    expect((await db.query('SELECT state FROM task_capability_calls'))[0].state).toBe('cancelled');
  });
  it('passes only explicitly prepared, checksum-verified parent files to a dynamic child',async()=>{
    const schema={type:'object',required:['files'],properties:{files:{type:'array',items:{type:'string'},minItems:1}}};
    await db.query("UPDATE agent_versions SET manifest=jsonb_set(manifest,'{inputSchema}',$1) WHERE agent_id='lookup'",[JSON.stringify(schema)]);
    const parent=starts[0];
    const file=join(parent.workspacePath,'envelope.json');
    const hidden={path:'envelope.json',target:'files',sha256:digest(await readFile(file,'utf8'))};
    const first=await request(parent,'lookup.read','hidden',{files:[]});
    expect((await post(parent,{...first,request:{...first.request,files:[hidden]}})).statusCode).toBe(201);
    expect(starts[1].capabilityResume?.result.status).toBe('denied');
    const resumed=starts[1], path='outgoing/chapter.md';
    await mkdir(join(resumed.workspacePath,'outgoing'),{recursive:true});
    await writeFile(join(resumed.workspacePath,path),'章节初稿');
    const req=await request(resumed,'lookup.read','draft',{files:[]});
    const sha256=digest('章节初稿');
    expect((await post(resumed,{...req,request:{...req.request,files:[{path,target:'files',sha256}]}})).statusCode).toBe(201);
    const grant=starts[2].artifactInputs![0];
    expect(grant).toMatchObject({target:'files',sha256});expect(starts[2].input.files).toEqual([grant.path]);
    expect(await readFile(join(starts[2].workspacePath,grant.path),'utf8')).toBe('章节初稿');
  });
});
