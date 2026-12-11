import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { feishuMixedTemplate } from '../../apps/control-plane/src/intake/material-templates';
import { canonical } from '../../apps/control-plane/src/intake/scope';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { TaskRecoveryService } from '../../apps/control-plane/src/tasks/task-recovery.service';
import { TaskSchedulerService } from '../../apps/control-plane/src/tasks/task-scheduler.service';
import { requiredTestDatabaseUrl } from './test-database';

const db = createControlPlaneDataSource(requiredTestDatabaseUrl());
const admin = 'test-feishu-console', service = 'test-channel-secret';
const account = {appId:'cli_test',tenantKey:'tenant_test'};
const group = {chatId:'project-1',chatType:'group',...account};
const hash = (s:string) => createHash('sha256').update(s).digest('hex');
let app:NestFastifyApplication, temp:string;
type Payload = Record<string,unknown>;
type Reply = {body:string;statusCode:number;json():any};
function api(token:string,method:'POST'|'GET',url:string,body?:Payload) {
  return app.inject({method,url,headers:{authorization:'Bearer '+token},payload:body});
}
const endpoint = '/v1/intake/feishu/';
function channel(operation:string,body:Payload,token=service) { return api(token,'POST',endpoint+operation,body); }
function ok(r:Reply) { expect(r.statusCode,r.body).toBeLessThan(300); return r.json(); }
function me(secret:string,action?:string,body?:Payload) {
  return api(secret,action?'POST':'GET','/v1/me/feishu'+(action?'/'+action:''),body);
}
async function user() {
  return ok(await api(admin,'POST','/v1/tokens',{name:'飞书测试',role:'user',purpose:'',enabled:true,expiresAt:null,datasetIds:['kb1']}));
}
async function bind() {
  const {secret,token} = await user(), openId = 'ou-'+randomUUID();
  const actor = {...group,openId}, p2p = {...actor,chatType:'p2p',chatId:'dm-'+openId};
  const paired = ok(await me(secret,'pair',{}));
  ok(await channel('bind',{...p2p,codeDigest:hash(paired.code)}));
  ok(await me(secret,'confirm',{id:paired.id}));
  return {secret,token,openId,actor,p2p};
}
async function eventAfterBinding() {
  // PostgreSQL records binding time in microseconds. Feishu sends whole milliseconds.
  const [clock]=await db.query<{stamp:Date}[]>("SELECT date_trunc('milliseconds',clock_timestamp()) + interval '1 millisecond' AS stamp");
  return clock.stamp.toISOString();
}
async function create(actor:Payload,extra:Payload={}) {
  return ok(await channel('create',{...actor,goal:'分析资料',occurredAt:await eventAfterBinding(),messageId:randomUUID(),operationKey:randomUUID(),...extra}));
}
async function waiting(id:string, text:string) {
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2::jsonb WHERE id=$1",[id,{mode:'direct_answer',summary:text}]);
}
async function upload(actor:Payload,target:string,key:string,bytes:string|Buffer,filename='sales.txt',mime='text/plain') {
  const boundary='intake-test';
  const body=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="'+filename+'"\r\nContent-Type: '+mime+'\r\n\r\n'),
    Buffer.from(bytes),Buffer.from('\r\n--'+boundary+'--\r\n')]);
  return app.inject({method:'POST',url:endpoint+'upload',headers:{authorization:'Bearer '+service,'content-type':'multipart/form-data; boundary='+boundary,
    'x-feishu-app-id':account.appId,'x-feishu-tenant-key':account.tenantKey,'x-feishu-chat-id':String(actor.chatId),
    'x-feishu-chat-type':String(actor.chatType),'x-feishu-open-id':String(actor.openId),'x-feishu-target':target,'x-feishu-upload-key':key},payload:body});
}
describe('Feishu service and console boundaries',()=>{
  beforeAll(async()=>{
    temp=await mkdtemp(join(tmpdir(),'mg-feishu-intake-'));
    vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',hash(service));
    vi.stubEnv('MG_FEISHU_APP_ID',account.appId); vi.stubEnv('MG_FEISHU_TENANT_KEY',account.tenantKey);
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,adminTokenHash:hash(admin),
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:join(temp,'workspaces'),ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}}),
      new FastifyAdapter(),{logger:false});
    await app.register(multipart);
    await app.init();
    vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
    vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
    ok(await channel('group',{...group,openId:'bot',event:'join',occurredAt:'2026-12-01T00:00:00Z'}));
  });
  afterAll(async()=>{await app?.close();if(db.isInitialized) await db.destroy();if(temp) await rm(temp,{recursive:true,force:true});vi.unstubAllEnvs();});

  it('claims a single digest in the original private chat and requires same-user confirmation',async()=>{
    const a=await user(), other=await user(), c={...account,chatType:'p2p',chatId:'dm-pair',openId:'ou-pair'};
    expect((await me(admin,'pair',{})).statusCode).toBe(403);
    const pair=ok(await me(a.secret,'pair',{}));
    expect(pair.code).toMatch(/^QZ-[0-9A-F]{12}$/);
    expect((await db.query('SELECT code_hash FROM feishu_pairings WHERE id=$1',[pair.id]))[0].code_hash).toBe(hash(pair.code));
    expect((await channel('bind',{...c,code:pair.code},a.secret)).statusCode).toBe(401);
    expect((await channel('bind',{...c,tenantKey:'elsewhere',code:pair.code})).statusCode).toBe(403);
    expect((await channel('bind',{...c,chatType:'group',code:pair.code})).statusCode).toBe(403);
    ok(await channel('bind',{...c,code:pair.code}));
    expect((await channel('bind',{...c,openId:'ou-intruder',code:pair.code})).statusCode).toBe(409);
    expect(ok(await me(a.secret)).pending).toMatchObject({openId:c.openId,tenantKey:c.tenantKey});
    expect((await me(other.secret,'confirm',{id:pair.id})).statusCode).toBe(409);
    const confirms=await Promise.all([me(a.secret,'confirm',{id:pair.id}),me(a.secret,'confirm',{id:pair.id})]);
    expect(confirms.map(r=>r.statusCode).sort()).toEqual([201,409]);
    const identity=ok(await channel('identity',c));
    expect(identity).toMatchObject({bound:true,bindingId:expect.any(String)});
    const late={...c,occurredAt:'2020-01-01T00:00:00Z',operationKey:'before-binding',messageId:'earlier-demand',goal:'离线时发出的请求'};
    expect(ok(await channel('identity',late))).toEqual({bound:false});
    expect((await channel('create',late)).statusCode).toBe(403);
    ok(await me(a.secret,'unbind',{}));
    expect(ok(await channel('identity',c))).toEqual({bound:false});
    const expired=ok(await me(a.secret,'pair',{}));
    await db.query("UPDATE feishu_pairings SET expires_at=now()-interval '1 second' WHERE id=$1",[expired.id]);
    expect((await channel('bind',{...c,code:expired.code})).statusCode).toBe(409);
  });

  it('checks the original binding, chat and revision on every stop, including replays',async()=>{
    const owner=await bind(), peer=await bind();
    const {taskId}=await create(owner.actor);
    const stop={...owner.actor,taskId,revision:0,occurredAt:await eventAfterBinding()};
    expect((await channel('stop',{...stop,openId:peer.openId})).statusCode).toBe(403);
    expect((await channel('stop',{...stop,chatId:'another-chat'})).statusCode).toBe(404);
    expect((await channel('stop',{...stop,occurredAt:'2001-01-01T00:00:00Z'})).statusCode).toBe(403);
    expect((await channel('stop',{...stop,revision:1})).statusCode).toBe(409);
    expect(await db.query('SELECT state FROM tasks WHERE id=$1',[taskId])).toEqual([{state:'planning'}]);
    const replies = await Promise.all([channel('stop',stop),channel('stop',stop)]);
    expect(replies.map(ok)).toEqual([{state:'cancelled'},{state:'cancelled'}]);
    ok(await me(owner.secret,'unbind',{}));
    expect((await channel('stop',stop)).statusCode).toBe(403);
    expect(await db.query("SELECT 1 FROM task_activity_events WHERE task_id=$1 AND kind='task_cancelled'",[taskId])).toHaveLength(1);
  });

  it('deduplicates confirmed drafts, freezes a group snapshot and keeps individual ownership',async()=>{
    const a=await bind(), b=await bind();
    const candidate={messageId:'confirmed-source',openId:'peer',text:'周五交付',version:'1'};
    const body={...a.actor,occurredAt:await eventAfterBinding(),messageId:'request-1',goal:'本周计划',operationKey:'same-key',candidates:[candidate],ownerTokenId:b.token.id};
    const created=await Promise.all([channel('create',body),channel('create',body)]);
    const [first,second]=created.map(ok);
    expect(first).toEqual(second);
    expect(ok(await channel('result',{...a.actor,operationKey:body.operationKey})).result).toEqual(first);
    expect((await channel('result',{...b.actor,operationKey:body.operationKey})).statusCode).toBe(403);
    expect((await channel('create',{...body,goal:'替换目标'})).statusCode).toBe(409);
    const other=await create(b.actor,{candidates:[candidate],datasetIds:['kb1','not-allowed']});
    const rows=await db.query('SELECT id,transaction_id,owner_token_id,authorized_dataset_ids FROM tasks WHERE id=ANY($1::text[])',[ [first.taskId,other.taskId] ]);
    expect(rows.map((r:{transaction_id:string})=>r.transaction_id)).toEqual([rows[0].transaction_id,rows[0].transaction_id]);
    expect(rows.find((r:{id:string})=>r.id===first.taskId)).toMatchObject({owner_token_id:a.token.id,authorized_dataset_ids:[]});
    expect(rows.find((r:{id:string})=>r.id===other.taskId)).toMatchObject({owner_token_id:b.token.id,authorized_dataset_ids:['kb1']});
    expect((await api(b.secret,'GET','/v1/tasks/'+first.taskId)).statusCode).toBe(404);
    expect((await db.query('SELECT 1 FROM feishu_group_memory WHERE source_message_id=$1',[candidate.messageId]))).toHaveLength(1);
    ok(await channel('retract',{...a.actor,messageId:candidate.messageId,version:'1'}));
    expect((await channel('create',{...body,messageId:'edited',operationKey:'edited'})).statusCode).toBe(409);
    await create(a.actor,{candidates:[{...candidate,text:'周六交付',version:'2'}]});
    ok(await channel('retract',{...a.actor,messageId:candidate.messageId}));
    expect((await channel('create',{...body,messageId:'withdrawn',operationKey:'withdrawn'})).statusCode).toBe(409);
    expect(ok(await channel('create',body))).toEqual(first);
    const after=await create(b.actor);
    expect((await db.query('SELECT 1 FROM feishu_task_memory WHERE task_id=$1',[after.taskId]))).toHaveLength(0);
    const personal=await create(a.p2p);
    expect((await db.query('SELECT transaction_id FROM tasks WHERE id=$1',[personal.taskId]))[0].transaction_id).toBeNull();
    expect((await channel('status',{...a.actor,taskId:personal.taskId})).statusCode).toBe(404);
    expect((await channel('create',{...a.actor,occurredAt:await eventAfterBinding(),openId:'unbound',messageId:'no',goal:'需求',operationKey:'unbound'})).statusCode).toBe(403);
  });

  it('accepts a real scoped upload, allows peer material and requires owner consent on a mixed form',async()=>{
    const a=await bind(), peer={...a.actor,openId:'unbound-peer'};
    const {taskId}=await create(a.actor), q=randomUUID(), plan=randomUUID(), node=randomUUID();
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,node_type) VALUES($1,$2,'collect','awaiting_user_input','human_interaction')",[node,plan]);
    await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
    const t=feishuMixedTemplate;
    await db.query(`INSERT INTO task_interactions(id,task_id,task_node_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
      VALUES($1,$2,$3,'collect','control_plane',$4,$5,$6,$7,$8,'pending')`,[q,taskId,node,t.kind,t.title,t.prompt,t.responseTarget,t.responseSchema]);
    expect(ok(await channel('status',{...peer,taskId})).interactions[0]).toMatchObject({id:q,fields:['material'],ownerOnly:true});
    const f=ok(await upload(peer,q,'resource-1','sales'));
    expect(ok(await upload(peer,q,'resource-1','sales'))).toEqual(f);
    expect((await upload(peer,q,'resource-1','different')).statusCode).toBe(409);
    expect((await upload(peer,'not-a-pending-question','resource-2','ignored')).statusCode).toBe(403);
    const base={taskId,interactionId:q,operationKey:'supply',messageId:'sales-peer',uploadIds:[f.uploadId]};
    expect((await channel('material',{...a.actor,...base,text:'材料'})).statusCode).toBe(400);
    expect((await channel('material',{...peer,...base,fields:{decision:'confirm'}})).statusCode).toBe(403);
    expect((await channel('material',{...peer,...base,ownerAction:true,fields:{decision:'confirm'}})).statusCode).toBe(403);
    expect(ok(await channel('material',{...peer,...base,fields:{material:'销售表'}}))).toEqual({received:true,complete:false});
    expect(ok(await channel('material',{...peer,...base,fields:{material:'销售表'}}))).toEqual({received:true,complete:false});
    expect((await db.query('SELECT state FROM task_interactions WHERE id=$1',[q]))[0].state).toBe('pending');
    const decision={...a.actor,taskId,interactionId:q,operationKey:'confirm-material',messageId:'owner-confirm',fields:{decision:'confirm'},ownerAction:true};
    expect(ok(await channel('material',decision))).toEqual({received:true,complete:true});
    expect((await db.query('SELECT state,answer FROM task_interactions WHERE id=$1',[q]))[0]).toEqual({state:'resumed',answer:{material:'销售表',decision:'confirm'}});
    const [msg]=await db.query("SELECT attachments FROM task_interaction_messages WHERE interaction_id=$1 AND role='user'",[q]);
    expect(msg.attachments).toHaveLength(1);
    expect((await db.query('SELECT actor_open_id FROM feishu_task_inputs WHERE input_id=$1',[msg.attachments[0].id]))[0].actor_open_id).toBe(peer.openId);
    expect((await channel('material',{...peer,...base,messageId:'late',operationKey:'late'})).statusCode).toBe(409);
  });

  it('checks fresh bindings, revisions and exact delivery receipts before sharing texts or files',async()=>{
    const a=await bind(), peer={...a.actor,openId:'viewer'}, {taskId}=await create(a.actor,{datasetIds:['kb1']});
    const [task]=await db.query('SELECT workspace_path FROM tasks WHERE id=$1',[taskId]);
    const plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),file=randomUUID();
    const content='approved deliverable', artifactPath='artifacts/nodes/'+node+'/revision-1/final.txt';
    await mkdir(dirname(join(task.workspace_path,artifactPath)),{recursive:true});await writeFile(join(task.workspace_path,artifactPath),content);
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,output) VALUES($1,$2,'compile','completed',$3::jsonb)",
      [node,plan,{status:'succeeded',output:{answer:'本版定稿'},artifacts:[{path:'final.txt',sha256:hash(content)}]}]);
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$1,1,'temporary-node-token',now(),'completed')",[attempt,node]);
    await db.query(`INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes)
      VALUES($1,$2,$3,$4,1,'final.txt',$5,'final.txt','text/plain',$6,$7)`,[file,taskId,node,attempt,artifactPath,hash(content),content.length]);
    await waiting(taskId,'本版定稿');
    await db.query('UPDATE tasks SET current_plan_version=1 WHERE id=$1',[taskId]);
    const status = ok(await channel('status',{...a.actor,taskId,forDelivery:true}));
    expect(status).not.toHaveProperty('preview');expect(status).not.toHaveProperty('previewFiles');
    const fileReq={...a.actor,taskId,revision:0,deliveryId:file};
    expect((await channel('file',{...fileReq,preview:true})).statusCode).toBe(404);
    const decision={...a.actor,taskId,operationKey:'accept',decision:'accept',reviewId:null,revision:0};
    expect((await channel('review',{...decision,...peer})).statusCode).toBe(403);
    expect((await channel('review',{...decision,revision:1})).statusCode).toBe(409);
    expect((await channel('review',{...decision,reviewId:randomUUID()})).statusCode).toBe(409);
    expect(ok(await channel('review',decision)).state).toBe('accepted');
    expect(ok(await channel('review',decision)).state).toBe('accepted');
    expect(ok(await channel('status',{...peer,taskId})).deliveries).toHaveLength(0);
    const items=ok(await channel('status',{...a.actor,taskId,forDelivery:true})).deliveries;
    expect(items).toHaveLength(2);
    expect((await channel('file',fileReq)).body).toBe(content);
    expect((await channel('file',{...fileReq,deliveryId:randomUUID()})).statusCode).toBe(404);
    expect((await channel('file',{...fileReq,...a.p2p})).statusCode).toBe(404);
    expect((await db.query("SELECT 1 FROM feishu_group_memory WHERE task_id=$1 AND kind='delivery'",[taskId]))).toHaveLength(0);
    const fileReceipt={...fileReq,messageId:'sent-file'};
    ok(await channel('receipt',fileReceipt));ok(await channel('receipt',fileReceipt));
    expect((await channel('receipt',{...fileReceipt,messageId:'double-send'})).statusCode).toBe(409);
    expect(ok(await channel('status',{...a.actor,taskId,forDelivery:true})).deliveries).toEqual([{id:'text-0',kind:'text',text:'本版定稿'}]);
    expect(ok(await channel('status',{...peer,taskId})).deliveries).toEqual([{id:file,kind:'file',filename:'final.txt'}]);
    const next=await create(a.actor);
    const [snapshot]=await db.query(`SELECT s.frozen_file,t.workspace_path FROM feishu_task_memory s JOIN feishu_group_memory m ON m.id=s.memory_id
      JOIN tasks t ON t.id=s.task_id WHERE t.id=$1 AND m.receipt_id='sent-file'`,[next.taskId]);
    expect(await readFile(join(snapshot.workspace_path,snapshot.frozen_file.path),'utf8')).toBe(content);
    await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[a.token.id]);
    expect((await channel('file',fileReq)).statusCode).toBe(403);
    expect((await channel('status',{...a.actor,taskId,forDelivery:true})).statusCode).toBe(403);
    expect((await channel('review',decision)).statusCode).toBe(403);
  });

  it('keeps retired groups paused through delayed messages and recovers the original group transaction',async()=>{
    const a=await bind(), c={...a.actor,chatId:'group-lifecycle'};
    const event=(what:string,stamp:string)=>channel('group',{...c,event:what,occurredAt:stamp});
    const joined=ok(await event('seen','2026-12-01T00:00:00Z'));
    const task=await create(c);
    expect(ok(await event('leave','2026-12-04T00:00:00Z')).active).toBe(false);
    expect(ok(await event('seen','2026-12-05T00:00:00Z')).active).toBe(false);
    expect(ok(await event('join','2026-12-02T00:00:00Z')).active).toBe(false);
    expect((await channel('status',{...c,taskId:task.taskId})).statusCode).toBe(403);
    expect(ok(await event('join','2026-12-06T00:00:00Z'))).toEqual(joined);
    expect(ok(await channel('list-active',{...account,limit:500})).items.some((t:{taskId:string})=>t.taskId===task.taskId)).toBe(true);
    expect(ok(await channel('heartbeat',{...account,connected:true,groupMessages:'mention_only',details:['group permission pending']}))).toEqual({ok:true});
    expect((await db.query('SELECT group_messages FROM feishu_gateway_health'))[0].group_messages).toBe('mention_only');
  });

  it('stores evidence on an unmarked question and recovers an interrupted owner answer without delegating its approval',async()=>{
    const a=await bind(), peer={...a.actor,openId:'unbound-guest'}, {taskId}=await create(a.actor);
    const interactionId=randomUUID(), plan=randomUUID(), node=randomUUID(), t=feishuMixedTemplate;
    await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'publish','awaiting_user_input')",[node,plan]);
    await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
    // An agent cannot grant group approval by echoing a real control-plane template.
    await db.query(`INSERT INTO task_interactions(id,task_id,task_node_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
      VALUES($1,$2,$3,'publish','agent',$4,$5,$6,$7,$8,'pending')`,[interactionId,taskId,node,t.kind,t.title,t.prompt,t.responseTarget,t.responseSchema]);
    expect(ok(await channel('status',{...peer,taskId})).interactions[0].fields).toEqual([]);
    const data={...peer,taskId,interactionId,messageId:'extra-note',operationKey:'extra-note'};
    expect((await channel('material',{...data,fields:{material:'参考资料'}})).statusCode).toBe(403);
    expect(ok(await channel('material',{...data,text:'销售口径说明'}))).toEqual({received:true,complete:false});
    const [note]=await db.query('SELECT i.id,i.workspace_relative_path,t.workspace_path FROM task_inputs i JOIN tasks t ON t.id=i.task_id WHERE i.task_id=$1',[taskId]);
    expect(await readFile(join(note.workspace_path,note.workspace_relative_path),'utf8')).toBe('销售口径说明');
    // The owner's recorded answer survives a failure to change the node. The retry restores the answer file from the journal.
    await db.query("UPDATE task_nodes SET state='interrupted' WHERE id=$1",[node]);
    const answer={...a.actor,taskId,interactionId,messageId:'answer-note',operationKey:'answer-note',ownerAction:true,fields:{material:'参考说明',decision:'confirm'}};
    expect((await channel('material',answer)).statusCode).toBe(500);
    expect((await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId]))[0].state).toBe('answered');
    await db.query("UPDATE task_nodes SET state='awaiting_user_input' WHERE id=$1",[node]);
    await app.get(TaskRecoveryService).recoverInterrupted();
    expect((await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId]))[0].state).toBe('resumed');
    expect(JSON.parse(await readFile(join(note.workspace_path,'interactions',interactionId,'answer.json'),'utf8')).inputIds).toContain(note.id);
    expect(ok(await channel('material',answer))).toEqual({received:true,complete:true});
  });

  it('fences old-generation drafts and old review buttons across rework and simultaneous console acceptance',async()=>{
    const a=await bind(), generation=ok(await channel('identity',a.p2p)).bindingId, {taskId}=await create(a.p2p);
    await waiting(taskId,'第一版');
    const decision={...a.p2p,taskId,reviewId:null,revision:0,operationKey:'first-review',decision:'revise'};
    expect(ok(await channel('review',decision)).state).toBe('planning');
    expect(ok(await channel('review',decision)).state).toBe('planning');
    await waiting(taskId,'第二版');
    expect((await channel('review',{...decision,operationKey:'old-accept',decision:'accept'})).statusCode).toBe(409);
    const concurrent=await Promise.all([
      channel('review',{...decision,revision:1,operationKey:'accept-second',decision:'accept'}),
      app.inject({method:'POST',url:'/v1/tasks/'+taskId+'/review',headers:{authorization:'Bearer '+a.secret,'idempotency-key':'console-race'},
        payload:{decision:'accept',reviewId:null,revisionNumber:1}})]);
    expect(concurrent.map(r=>r.statusCode).sort()).toEqual([201,409]);
    ok(await me(a.secret,'unbind',{}));
    const newer=await user(), pair=ok(await me(newer.secret,'pair',{}));
    ok(await channel('bind',{...a.p2p,code:pair.code})); ok(await me(newer.secret,'confirm',{id:pair.id}));
    expect((await channel('create',{...a.p2p,goal:'旧草稿',messageId:'old-draft',operationKey:'old-draft',occurredAt:await eventAfterBinding(),bindingId:generation})).statusCode).toBe(403);
    expect((await channel('status',{...a.p2p,taskId})).statusCode).toBe(403);
    await db.query("UPDATE console_tokens SET expires_at=now()-interval '1 second' WHERE id=$1",[newer.token.id]);
    expect(ok(await channel('identity',a.p2p))).toEqual({bound:false});
  });

  it.each(['candidate','material'] as const)('keeps cloud document bodies on the source task and shares the other parts of a mixed %s',async route=>{
    const owner=await bind(), nextOwner=await bind(), room='mixed-'+route;
    const actor={...owner.actor,chatId:room}, peer={...actor,openId:'unbound-'+route};
    ok(await channel('group',{...actor,event:'seen',occurredAt:await eventAfterBinding()}));
    const target=randomUUID(), sourceMessage='source-'+route, operationKey='supply-'+route;
    const text='请采用以下资料。\n普通链接 https://public.example.org/table\n两个文档 https://acme.feishu.cn/docx/alpha 和 https://acme.feishu.cn/docx/beta。\n请保留图片与附件。';
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lv5nWQAAAABJRU5ErkJggg==','base64');
    const expected=[['alpha.txt','private document A','text/plain'],['image.png',png,'image/png'],
      ['beta.txt','private document B','text/plain'],['public.csv','quantity,price\n4,5','text/csv']] as const;
    let taskId:string;
    const occurredAt=await eventAfterBinding();
    if (route==='material') {
      taskId=(await create(actor)).taskId;
      const q=feishuMixedTemplate;
      await db.query("UPDATE tasks SET state='awaiting_user_input' WHERE id=$1",[taskId]);
      await db.query(`INSERT INTO task_interactions(id,task_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
        VALUES($1,$2,'mixed','control_plane',$3,$4,$5,$6,$7,'pending')`,[target,taskId,q.kind,q.title,q.prompt,q.responseTarget,q.responseSchema]);
    }
    const uploads:string[]=[];
    for (const [name,bytes,mime] of expected) uploads.push(ok(await upload(route==='candidate'?actor:peer,target,name,bytes,name,mime)).uploadId);
    const send=(docs:string[])=>{
      const item={messageId:sourceMessage,openId:peer.openId,version:'v1',text,uploadIds:uploads,documentUploadIds:docs};
      return route==='candidate'
        ? channel('create',{...actor,occurredAt,goal:'采用混合消息',messageId:target,operationKey,candidates:[item]})
        : channel('material',{...peer,...item,taskId,interactionId:target,operationKey});
    };
    expect((await send([randomUUID()])).statusCode).toBe(400);
    expect((await send([uploads[0],uploads[0]])).statusCode).toBe(400);
    const result=ok(await send([uploads[2],uploads[0]]));
    if (route==='candidate') taskId=result.taskId;
    expect(ok(await send([uploads[0],uploads[2]]))).toEqual(result);
    expect((await send([uploads[2]])).statusCode).toBe(409);

    const frozen=await db.query('SELECT id,original_filename FROM task_inputs WHERE task_id=$1',[taskId!]);
    expect(frozen).toHaveLength(4);
    for (const [name,bytes] of expected) {
      const input=frozen.find((i:{original_filename:string})=>i.original_filename===name);
      const path='/v1/tasks/'+taskId!+'/inputs/'+input.id+'/download';
      expect((await api(owner.secret,'GET',path)).rawPayload).toEqual(Buffer.from(bytes));
      expect((await api(nextOwner.secret,'GET',path)).statusCode).toBe(404);
    }
    const next=await create({...nextOwner.actor,chatId:room});
    const snapshot=await db.query<{summary:string;frozen_file:{title:string;path:string}|null;workspace_path:string}[]>(`
      SELECT m.summary,s.frozen_file,t.workspace_path FROM feishu_task_memory s JOIN feishu_group_memory m ON m.id=s.memory_id
      JOIN tasks t ON t.id=s.task_id WHERE s.task_id=$1 AND m.source_message_id=$2 ORDER BY m.source_key`,[next.taskId,sourceMessage]);
    expect(snapshot.map(r=>r.summary).sort()).toEqual([text,'image.png','public.csv'].sort());
    for (const row of snapshot) if (row.frozen_file) {
      const bytes=expected.find(([name])=>name===row.frozen_file!.title)![1];
      expect(await readFile(join(row.workspace_path,row.frozen_file.path))).toEqual(Buffer.from(bytes));
    }
  });

  it('replays older linkOnly commands with their original hash and upgrades a later selection without rewriting frozen history',async()=>{
    const owner=await bind(), actor={...owner.actor,chatId:'legacy-doc'};
    const occurredAt=await eventAfterBinding(), goal='阅读本群资料', messageId='legacy-create', operationKey='legacy-source';
    const link='https://acme.feishu.cn/docx/report', text='原始说明 '+link+' — https://public.example/extra';
    ok(await channel('group',{...actor,event:'seen',occurredAt}));
    const {uploadId}=ok(await upload(actor,messageId,'old-doc','should stay on original order'));
    const selected={messageId:'legacy-candidate',openId:'author',text,version:'1',uploadIds:[uploadId],linkOnly:true};
    const dto={...actor,goal,occurredAt,messageId,operationKey,candidates:[selected]};
    const original=ok(await channel('create',dto));
    const originalRequest={messageId,goal,selected:[selected],direct:[],datasets:[],occurredAt};
    const [stored]=await db.query("SELECT request_hash FROM feishu_commands WHERE chat_id=$1 AND operation='create' AND operation_key=$2",[actor.chatId,operationKey]);
    expect(stored.request_hash).toBe(hash(canonical([actor.chatType,actor.openId,originalRequest])));
    expect(ok(await channel('create',dto))).toEqual(original);
    const upgraded=await create(actor,{candidates:[{...selected,uploadIds:[],documentUploadIds:[],linkOnly:false}]});
    const captured=(id:string)=>db.query(`SELECT m.summary FROM feishu_task_memory s JOIN feishu_group_memory m ON m.id=s.memory_id
      WHERE s.task_id=$1 AND m.source_message_id=$2`,[id,selected.messageId]);
    expect(await captured(original.taskId)).toEqual([{summary:link}]);
    expect(await captured(upgraded.taskId)).toEqual([{summary:text}]);
    expect(ok(await channel('create',dto))).toEqual(original);

    const interactionId=randomUUID(), q=feishuMixedTemplate;
    await db.query("UPDATE tasks SET state='awaiting_user_input' WHERE id=$1",[upgraded.taskId]);
    await db.query(`INSERT INTO task_interactions(id,task_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
      VALUES($1,$2,'legacy','control_plane',$3,$4,$5,$6,$7,'pending')`,[interactionId,upgraded.taskId,q.kind,q.title,q.prompt,q.responseTarget,q.responseSchema]);
    const material={...actor,taskId:upgraded.taskId,interactionId,messageId:'legacy-material-msg',operationKey:'legacy-material',text,linkOnly:true};
    const receipt=ok(await channel('material',material));
    const legacyAnswer={taskId:upgraded.taskId,interactionId,messageId:material.messageId,version:'1',fields:{},text,uploads:[],ownerAction:false,linkOnly:true};
    const [saved]=await db.query("SELECT request_hash FROM feishu_commands WHERE chat_id=$1 AND operation='material' AND operation_key=$2",[actor.chatId,material.operationKey]);
    expect(saved.request_hash).toBe(hash(canonical([actor.chatType,actor.openId,legacyAnswer])));
    expect(ok(await channel('material',material))).toEqual(receipt);
  });
});
