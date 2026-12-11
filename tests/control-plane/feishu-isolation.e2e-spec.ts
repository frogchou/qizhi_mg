import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import type {EntityManager} from 'typeorm';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {CodexPlannerService} from '../../apps/control-plane/src/planning/codex-planner.service';
import {PlanningService} from '../../apps/control-plane/src/planning/planning.service';
import {TaskInputService,type TaskInputSummary} from '../../apps/control-plane/src/tasks/task-input.service';
import {TaskOrchestrationService} from '../../apps/control-plane/src/tasks/task-orchestration.service';
import {TaskWorkspaceService} from '../../apps/control-plane/src/tasks/task-workspace.service';
import {TaskService} from '../../apps/control-plane/src/tasks/tasks.service';
import {feishuTaskContext,publishFeishuMemory,revokeFeishuMemory} from '../../apps/control-plane/src/transactions/feishu-memory';
import {requiredTestDatabaseUrl} from './test-database';

const admin='feishu-core-fixture',db=createControlPlaneDataSource(requiredTestDatabaseUrl());
type Owner={id:string;secret:string};
let app:NestFastifyApplication,root:string,a:Owner,b:Owner;
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const send=(secret:string,url:string,method:'GET'|'POST'='GET',body?:object,key?:string)=>app.inject({
  method,url,payload:body,headers:{authorization:'Bearer '+secret,...(key?{'idempotency-key':key}:{})}
});
async function owner():Promise<Owner> {
  const id=randomUUID(),secret=randomUUID();
  await db.query("INSERT INTO console_tokens(id,role,name,purpose,secret_hash,dataset_ids) VALUES($1,'user','个人','测试',$2,$3)",
    [id,digest(secret),['allowed']]);
  return {id,secret};
}
async function group() {
  const id=randomUUID();
  await db.query(`INSERT INTO factory_transactions(id,name,description,directories,owner_kind) VALUES($1,'项目群','共享记录','[]','channel_group')`,[id]);
  await db.query("INSERT INTO feishu_groups(app_id,tenant_key,chat_id,transaction_id,active) VALUES('app','tenant',$1,$2,true)",[id,id]);
  return id;
}
type Commit=(db:EntityManager,taskId:string,files:TaskInputSummary[])=>Promise<void>;
async function order(person:Owner,transactionId?:string,uploads:string[]=[],after?:Commit,uploadSubject='feishu:draft1') {
  const message=randomUUID();
  return app.get(TaskService).createFeishuTask({goal:'个人需求 '+message,inputIds:uploads,uploadSubject,
    prepare:async()=>({ownerTokenId:person.id,transactionId,scope:{authorizedDatasetIds:[]}}),
    commit:async(tx,taskId,files)=>{
      await tx.query(`INSERT INTO feishu_origins(task_id,app_id,tenant_key,chat_id,chat_type,open_id,owner_token_id,message_id)
        VALUES($1,'app','tenant',$2,$3,$4,$4,$5)`,[taskId,transactionId??person.id,transactionId?'group':'p2p',person.id,message]);
      await after?.(tx,taskId,files);
    }});
}
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'feishu-core-'));
  await db.initialize();await db.dropDatabase();await db.runMigrations();
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:digest(admin),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:join(root,'work'),datasetIds:[],ragflowBaseUrl:'',ragflowApiKey:''}}),
    new FastifyAdapter(),{logger:false});
  await app.init();
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
  vi.spyOn(app.get(TaskOrchestrationService),'enqueueRevision').mockImplementation(()=>undefined);
  [a,b]=await Promise.all([owner(),owner()]);
});
afterAll(async()=>{await app?.close();await db.destroy();await rm(root,{recursive:true,force:true});});

it('freezes selected files and versions, excludes withdrawn sources from new orders and skips terminal notes',async()=>{
  const tx=await group(),inputs=app.get(TaskInputService),workspaces=app.get(TaskWorkspaceService);
  const file=await inputs.stageUpload({ownerSubject:'feishu:draft1',originalFilename:'定稿.txt',stream:Readable.from('群共享样本')});
  const first=await order(a,tx,[file.id],async (db,taskId,[input])=>{
    await publishFeishuMemory(db,{transactionId:tx,taskId,kind:'material',sourceKey:'file',version:'1',
      summary:'共享文件',inputId:input.id,sourceMessageId:'msg-file',actorOpenId:'provider'});
  });
  const [second,third]=await Promise.all([order(a,tx),order(b,tx)]);
  const owners=await db.query('SELECT id,owner_token_id,transaction_id FROM tasks WHERE id=ANY($1)',[[second.taskId,third.taskId]]);
  expect(new Set(owners.map((r:{owner_token_id:string})=>r.owner_token_id))).toEqual(new Set([a.id,b.id]));
  expect(owners.every((r:{transaction_id:string})=>r.transaction_id===tx)).toBe(true);
  const privateRoot=await workspaces.resolveTaskRoot(third.taskId);
  expect(privateRoot).toBe(join(root,'work','.feishu-orders',third.taskId));
  const [record]=await db.query('SELECT id FROM feishu_group_memory WHERE transaction_id=$1',[tx]);
  expect(await readFile(join(privateRoot,'shared-snapshot',record.id,'定稿.txt'),'utf8')).toBe('群共享样本');
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES('notes-plan',$1,1,'{}','compiled')",[first.taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES('notes-node','notes-plan','notes','completed')");
  await db.query("INSERT INTO task_work_notes(task_id,task_node_id,node_key,revision,request_key,body) VALUES($1,'notes-node','notes',0,'one','私有工作笔记')",[first.taskId]);
  await db.query("UPDATE tasks SET state='accepted' WHERE id=$1",[first.taskId]);
  expect(await db.query('SELECT kind FROM transaction_memory WHERE transaction_id=$1',[tx])).toEqual([]);
  expect((await db.query('SELECT memory_id FROM task_work_notes WHERE task_id=$1',[first.taskId]))[0].memory_id).toBeNull();
  await db.transaction(db=>revokeFeishuMemory(db,tx,'msg-file'));
  const later=await order(b,tx);
  expect((await feishuTaskContext(db,later.taskId,await workspaces.resolveTaskRoot(later.taskId))).files).toEqual([]);
  const capture=vi.spyOn(app.get(CodexPlannerService),'plan').mockResolvedValueOnce({
    intent:'查资料',summary:'已读取共享记录',assumptions:[],risks:[],deliverables:[],nodeReasons:{},plan:{version:'v1',nodes:[{id:'finish',type:'end'}]}
  });
  await app.get(PlanningService).createAndCompile(third.taskId);
  const context=capture.mock.calls[0][0].task.transaction!;
  expect(context.root).toBe(privateRoot);
  expect(context.files.map(file=>file.title)).toEqual(['定稿.txt']);
  expect(JSON.stringify(context)).not.toContain('私有工作笔记');
  capture.mockRestore();
});

it('checks the owner for personal projections, downloads, stream tickets, aliases and group transaction routes',async()=>{
  const tx=await group();
  const staged=await app.get(TaskInputService).stageUpload({ownerSubject:'feishu:draft1',originalFilename:'私有.txt',stream:Readable.from('private bytes')});
  await expect(order(a,tx,[staged.id],undefined,'feishu:different-draft')).rejects.toThrow(/附件/);
  const {taskId}=await order(a,tx,[staged.id]);
  const [input]=await db.query('SELECT id FROM task_inputs WHERE task_id=$1',[taskId]);
  const url='/v1/tasks/'+taskId;
  expect((await send(a.secret,url)).json().intakeChatType).toBe('group');
  expect((await send(a.secret,url+'/inputs/'+input.id+'/download')).body).toBe('private bytes');
  expect((await send(a.secret,'/v1/tasks','POST',{goal:'伪造飞书',sourceSystem:'feishu'})).statusCode).toBe(400);
  for(const stranger of [b.secret,admin]) {
    for(const suffix of ['', '/inputs/'+input.id+'/download','/artifacts/unknown','/interactions'])
      expect((await send(stranger,url+suffix)).statusCode).toBe(404);
    for(const suffix of ['/events/stream-ticket','/approve','/review','/stop'])
      expect((await send(stranger,url+suffix,'POST',{decision:'accept',revisionNumber:0},'test')).statusCode).toBe(404);
    expect((await send(stranger,'/v1/tasks')).body).not.toContain(taskId);
    for(const projection of ['tasks','quality','monitor','deliveries','runtimes','overview'])
      expect((await send(stranger,'/v1/factory/'+projection)).body).not.toContain(taskId);
  }
  for(const reader of [a.secret,b.secret,admin]) {
    expect((await send(reader,'/v1/transactions/'+tx)).statusCode).toBe(404);
    expect((await send(reader,'/v1/transactions/'+tx+'/tasks','POST',{goal:'伪造群事务'})).statusCode).toBe(404);
  }
  expect((await send(admin,'/v1/factory/changes?after=0')).body).not.toContain(taskId);
  await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
  expect((await send(a.secret,url+'/approve','POST')).statusCode).toBe(400);
  expect((await send(a.secret,url+'/approve','POST',{revisionNumber:1},'old')).statusCode).toBe(409);
  const accept={decision:'accept',revisionNumber:0,reviewId:null,releaseToGroup:true};
  const [r1,r2]=await Promise.all([send(a.secret,url+'/approve','POST',accept,'same'),send(a.secret,url+'/review','POST',accept,'same')]);
  expect([r1.statusCode,r2.statusCode]).toEqual([201,201]);
  expect(await db.query('SELECT revision FROM feishu_releases WHERE task_id=$1',[taskId])).toEqual([{revision:0}]);
  expect(await db.query('SELECT task_id FROM feishu_review_decisions WHERE task_id=$1',[taskId])).toHaveLength(1);
});

it('fences direct answers with no round and checks the group scope on internal leases',async()=>{
  const tx=await group(),{taskId}=await order(a,tx);
  const url='/v1/tasks/'+taskId+'/review';
  await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
  const revise={decision:'revise',revisionNumber:0,reviewId:null,message:'重新整理'};
  expect((await send(a.secret,url,'POST',revise,'revise')).statusCode).toBe(201);
  expect((await send(a.secret,url,'POST',revise,'revise')).statusCode).toBe(201);
  expect((await send(a.secret,url,'POST',{...revise,message:'内容不同'},'revise')).statusCode).toBe(409);
  await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
  expect((await send(a.secret,url,'POST',{decision:'accept',revisionNumber:0},'old-button')).statusCode).toBe(409);
  const pid=randomUUID(),nid=randomUUID(),iid=randomUUID(),lease=randomUUID();
  await db.query("UPDATE tasks SET state='running',current_plan_version=1 WHERE id=$1",[taskId]);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[pid,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'example','running')",[nid,pid]);
  await db.query(`INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state,transaction_work_files)
    VALUES($1,$2,$3,1,$4,now()+interval '5 minutes','leased',true)`,[randomUUID(),nid,iid,lease]);
  for(const target of ['transaction-files/list','transaction-memory/list','transaction-work-files/checkout'])
    expect((await app.inject({method:'POST',url:'/internal/v1/instances/'+iid+'/'+target,payload:{leaseToken:lease}})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:'/internal/v1/instances/'+iid+'/ragflow/api/v1/datasets',
    headers:{authorization:'Bearer '+lease}})).statusCode).toBe(403);
});
