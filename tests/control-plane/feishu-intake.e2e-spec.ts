import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InteractionRequest } from '../../packages/agent-protocol/src/index';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { feishuMaterialTemplate, feishuMixedTemplate } from '../../apps/control-plane/src/intake/material-templates';
import { canonical } from '../../apps/control-plane/src/intake/scope';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { TaskArtifactService } from '../../apps/control-plane/src/tasks/task-artifact.service';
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
  return ok(await channel('create',{...actor,goal:'分析资料',datasetIds:[],occurredAt:await eventAfterBinding(),messageId:randomUUID(),operationKey:randomUUID(),...extra}));
}
async function waiting(id:string, text:string) {
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2::jsonb WHERE id=$1",[id,{mode:'direct_answer',summary:text}]);
}
// The previously deployed release knows only its public-input list, answer subjects and public revisions.
async function previousReleaseCanPreview(taskId:string) {
  const [row]=await db.query(`SELECT cardinality(t.authorized_dataset_ids)=0 AND NOT EXISTS (
    SELECT 1 FROM task_inputs i WHERE i.task_id=t.id AND NOT EXISTS(SELECT 1 FROM feishu_task_inputs f WHERE f.input_id=i.id)
      AND NOT(i.provenance @> '{"feishuGroupMemory":true}') AND NOT(i.source_type='agent_artifact' AND i.provenance ? 'artifactId'))
    AND NOT EXISTS (SELECT 1 FROM task_interactions q WHERE q.task_id=t.id AND q.answered_at IS NOT NULL
      AND coalesce(q.answered_by_subject,'') NOT LIKE 'feishu:%')
    AND NOT EXISTS (SELECT 1 FROM task_revisions r WHERE r.task_id=t.id AND r.revision_number<=t.revision_number
      AND NOT EXISTS(SELECT 1 FROM feishu_public_revisions f WHERE f.task_id=r.task_id AND f.revision=r.revision_number)) AS allowed
    FROM tasks t WHERE t.id=$1`,[taskId]);
  return row.allowed;
}
async function upload(actor:Payload,target:string,key:string,bytes:string|Buffer,filename='sales.txt',mime='text/plain',privateRef?:string) {
  const boundary='intake-test';
  const body=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="'+filename+'"\r\nContent-Type: '+mime+'\r\n\r\n'),
    Buffer.from(bytes),Buffer.from('\r\n--'+boundary+'--\r\n')]);
  return app.inject({method:'POST',url:endpoint+'upload',headers:{authorization:'Bearer '+service,'content-type':'multipart/form-data; boundary='+boundary,
    'x-feishu-app-id':account.appId,'x-feishu-tenant-key':account.tenantKey,'x-feishu-chat-id':String(actor.chatId),
    'x-feishu-chat-type':String(actor.chatType),'x-feishu-open-id':String(actor.openId),'x-feishu-target':target,'x-feishu-upload-key':key,
    ...(privateRef?{'x-feishu-private-ref':privateRef}:{})},payload:body});
}
const editorial:InteractionRequest = {kind:'form',title:'核实采访线索',prompt:'请确认私人采访记录中的发布日期。',responseTarget:'editorial.release',
  responseSchema:{type:'object',properties:{publication:{type:'string',minLength:1},verified:{type:'boolean'}},
    required:['publication','verified'],additionalProperties:false}};
async function asking(taskId:string,request:InteractionRequest=editorial,source:'agent'|'control_plane'='agent') {
  const plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),interactionId=randomUUID();
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'collect','awaiting_user_input')",[node,plan]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$1,1,'fixture',now(),'yielded')",[attempt,node]);
  await db.query(`INSERT INTO task_interactions(id,task_id,task_node_id,requested_by_attempt_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
    VALUES($1,$2,$3,$4,'collect',$5,$6,$7,$8,$9,$10,'pending')`,
    [interactionId,taskId,node,attempt,source,request.kind,request.title,request.prompt,request.responseTarget,request.responseSchema]);
  await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
  return {plan,node,attempt,interactionId};
}
async function archive(taskId:string,taskNodeId:string,taskAttemptId:string,path:string,content:string) {
  const [{workspace_path}]=await db.query('SELECT workspace_path FROM tasks WHERE id=$1',[taskId]);
  const nodeWorkspace=join(workspace_path,'nodes',taskNodeId);
  await mkdir(dirname(join(nodeWorkspace,path)),{recursive:true});
  await writeFile(join(nodeWorkspace,path),content);
  const [file]=await app.get(TaskArtifactService).archiveVerifiedArtifacts({taskId,taskNodeId,taskAttemptId,nodeWorkspace,
    artifacts:[{path,sha256:hash(content)}]});
  return file.id;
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

  it('uses the same personal datasets and order workspace for desktop, DM and group requests',async()=>{
    const owner=await bind();
    const desktop=ok(await api(owner.secret,'POST','/v1/tasks',{goal:'查询知识库',sourceSystem:'qizhi_desktop'}));
    const dm=await create(owner.p2p,{datasetIds:undefined});
    const chat=await create(owner.actor,{datasetIds:undefined});
    const empty=await create(owner.p2p,{datasetIds:[]});
    const ids=[desktop,dm,chat,empty].map(t=>t.taskId);
    const rows=await db.query('SELECT id,authorized_dataset_ids,workspace_path FROM tasks WHERE id=ANY($1)',[ids]);
    for (const row of rows) {
      expect(row.authorized_dataset_ids).toEqual(row.id===empty.taskId?[]:['kb1']);
      expect(row.workspace_path).toBe(join(temp,'workspaces',row.id));
      expect(JSON.parse(await readFile(join(row.workspace_path,'task.json'),'utf8')).id).toBe(row.id);
    }
    expect(rows).toHaveLength(4);
    await waiting(chat.taskId,'个人知识库结果');
    const groupStatus=ok(await channel('status',{...owner.actor,taskId:chat.taskId,forDelivery:true}));
    expect(groupStatus.preview).toBe('个人知识库结果');
    expect(groupStatus.reviewItems).toEqual([{kind:'text',id:'text-0',text:'个人知识库结果'}]);
    expect(ok(await channel('status',{...owner.actor,openId:'peer',taskId:chat.taskId})).preview).toBe('个人知识库结果');
    expect((await channel('status',{...owner.actor,chatId:'other-room',taskId:chat.taskId})).statusCode).toBe(404);
    expect(groupStatus.deliveries).toEqual([]);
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
    const body={...a.actor,occurredAt:await eventAfterBinding(),messageId:'request-1',goal:'本周计划',datasetIds:[],operationKey:'same-key',candidates:[candidate],ownerTokenId:b.token.id};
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
    expect(ok(await channel('status',{...peer,taskId})).interactions[0]).toMatchObject({id:q,fields:['material'],ownerOnly:true,
      ownerFields:expect.arrayContaining(['decision','material']),prompt:t.prompt,responseSchema:t.responseSchema});
    const f=ok(await upload(peer,q,'resource-1','sales'));
    expect(ok(await upload(peer,q,'resource-1','sales'))).toEqual(f);
    expect((await upload(peer,q,'resource-1','different')).statusCode).toBe(409);
    expect((await upload(peer,'not-a-pending-question','resource-2','ignored')).statusCode).toBe(403);
    const base={taskId,interactionId:q,operationKey:'supply',messageId:'sales-peer',uploadIds:[f.uploadId]};
    expect((await channel('material',{...a.actor,...base,text:'材料'})).statusCode).toBe(400);
    expect((await channel('material',{...peer,...base,fields:{decision:'confirm'}})).statusCode).toBe(403);
    expect((await channel('material',{...peer,...base,ownerAction:true,fields:{decision:'confirm'}})).statusCode).toBe(403);
    expect(ok(await channel('material',{...peer,...base,fields:{material:'销售表'}}))).toEqual({received:true,complete:false});
    const sharedQuestion=ok(await channel('question',{...peer,taskId,interactionId:q,revision:0})).interaction;
    expect(sharedQuestion.suppliedFields).toEqual(['material']);
    expect(JSON.stringify(sharedQuestion)).not.toContain('销售表');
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

  it('serves only the pending question’s own archived review files to its private-chat owner',async()=>{
    const owner=await bind(), {taskId}=await create(owner.p2p), {node,attempt,interactionId}=await asking(taskId);
    const anotherAttempt=randomUUID();
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$1,2,'fixture',now(),'yielded')",[anotherAttempt,node]);
    const old=await archive(taskId,node,anotherAttempt,'outputs/review-1/old.md','other attempt');
    const work=await archive(taskId,node,attempt,'outputs/work/internal.md','internal notes');
    const file=await archive(taskId,node,attempt,'outputs/review-2/source-review.md','frozen review');
    const request={...owner.p2p,taskId,revision:0,interactionId};
    const question=ok(await channel('status',request)).interactions[0];
    expect(question).toMatchObject({id:interactionId,title:editorial.title,prompt:editorial.prompt,responseSchema:editorial.responseSchema,
      reviewFiles:[{id:file,filename:'source-review.md'}]});
    expect(ok(await channel('question',request))).toEqual({interaction:question});
    const download={...request,preview:true,deliveryId:file};
    expect((await channel('file',download)).body).toBe('frozen review');
    for (const wrong of [old,work]) expect((await channel('file',{...download,deliveryId:wrong})).statusCode).toBe(404);
    expect((await channel('file',{...download,openId:'forwarded'})).statusCode).toBe(403);
    expect((await channel('question',{...request,revision:1})).statusCode).toBe(409);
    const legacy={...owner.p2p,taskId,interactionId,fields:{publication:'周四',verified:false},ownerAction:true,
      messageId:'private-legacy',operationKey:'private-legacy'};
    expect(ok(await channel('material',legacy))).toEqual({received:true,complete:true});
    expect(ok(await channel('material',legacy))).toEqual({received:true,complete:true});
    expect((await channel('file',download)).statusCode).toBe(409);
    await db.query("UPDATE tasks SET revision_number=1 WHERE id=$1",[taskId]);
    expect((await channel('material',legacy)).statusCode).toBe(409);
  });

  it('binds a private question grant to the exact owner, DM, original group, revision and binding generation',async()=>{
    const owner=await bind(), peer=await bind(), {taskId}=await create(owner.actor), {node,attempt,interactionId}=await asking(taskId);
    const file=await archive(taskId,node,attempt,'outputs/review-3/source-review.md','only in the DM');
    const target={taskId,revision:0,interactionId}, occurredAt=await eventAfterBinding();
    const start={...owner.actor,...target,occurredAt,dmChatId:owner.p2p.chatId};
    expect((await channel('private-question',{...start,openId:peer.openId})).statusCode).toBe(403);
    expect((await channel('private-question',{...start,dmChatId:peer.p2p.chatId})).statusCode).toBe(403);
    expect((await channel('private-question',{...start,occurredAt:'2000-01-01T00:00:00Z'})).statusCode).toBe(403);
    const grants=(await Promise.all([channel('private-question',start),channel('private-question',start)])).map(ok);
    expect(grants[0]).toEqual({privateRef:expect.any(String)}); expect(grants[1]).toEqual(grants[0]);
    const privateRequest={...owner.p2p,...target,...grants[0]}, privateFile={...privateRequest,preview:true,deliveryId:file};
    expect(ok(await channel('question',privateRequest)).interaction.reviewFiles).toEqual([{id:file,filename:'source-review.md'}]);
    expect((await channel('file',privateFile)).body).toBe('only in the DM');
    const shared=ok(await channel('question',{...peer.actor,...target})).interaction;
    expect(shared).toMatchObject({id:interactionId,privateOnly:true,ownerOnly:true,fields:[]});
    for (const sensitive of [editorial.title,editorial.prompt,'publication','source-review.md',file])
      expect(JSON.stringify(shared)).not.toContain(sensitive);
    for (const wrong of [{...peer.p2p},{chatId:'other-dm'},{chatType:'group',chatId:owner.actor.chatId},{taskId:randomUUID()},
      {interactionId:randomUUID()},{revision:1},{appId:'foreign'},{tenantKey:'foreign'}]) {
      expect((await channel('question',{...privateRequest,...wrong})).statusCode).toBeGreaterThanOrEqual(400);
      expect((await channel('file',{...privateFile,...wrong})).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect((await upload(peer.p2p,interactionId,'forward','x','test.txt','text/plain',grants[0].privateRef)).statusCode).toBe(403);
    expect((await upload(owner.p2p,randomUUID(),'cross-question','x','test.txt','text/plain',grants[0].privateRef)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await channel('file',{...owner.actor,...target,preview:true,deliveryId:file})).statusCode).toBe(404);
    await db.query("UPDATE tasks SET revision_number=1 WHERE id=$1",[taskId]);
    expect((await channel('question',privateRequest)).statusCode).toBe(409);
    expect((await upload(owner.p2p,interactionId,'stale','x','test.txt','text/plain',grants[0].privateRef)).statusCode).toBe(409);
    expect(ok(await channel('status',{...owner.actor,taskId})).interactions).toEqual([]);
    expect((await channel('private-question',{...start,revision:1})).statusCode).toBeGreaterThanOrEqual(400);
    await db.query("UPDATE tasks SET revision_number=0 WHERE id=$1",[taskId]);
    const clock=await eventAfterBinding();
    ok(await channel('group',{...owner.actor,event:'leave',occurredAt:clock}));
    expect((await channel('file',privateFile)).statusCode).toBe(403);
    ok(await channel('group',{...owner.actor,event:'join',occurredAt:await eventAfterBinding()}));
    ok(await me(owner.secret,'unbind',{}));
    const newPair=ok(await me(owner.secret,'pair',{}));
    ok(await channel('bind',{...owner.p2p,code:newPair.code}));
    ok(await me(owner.secret,'confirm',{id:newPair.id}));
    expect((await channel('private-question',{...start,occurredAt:await eventAfterBinding()})).statusCode).toBe(403);
    expect((await channel('question',privateRequest)).statusCode).toBe(403);
  });

  it('keeps private evidence on the order and shares only its resulting deliverable with the original group',async()=>{
    const owner=await bind(), {taskId}=await create(owner.actor), {interactionId}=await asking(taskId);
    const target={taskId,interactionId,revision:0}, occurredAt=await eventAfterBinding();
    const {privateRef}=ok(await channel('private-question',{...owner.actor,...target,occurredAt,dmChatId:owner.p2p.chatId}));
    const groupMaterial={...owner.actor,...target,openId:'unbound-peer',operationKey:'public-note',messageId:'public-note',text:'公开背景'};
    expect(ok(await channel('material',groupMaterial))).toEqual({received:true,complete:false});
    expect(await previousReleaseCanPreview(taskId)).toBe(true);
    const request={...owner.p2p,...target,privateRef};
    const attachment=ok(await upload(owner.p2p,interactionId,'private-evidence','private attachment','private.txt','text/plain',privateRef));
    const supplement={...request,uploadIds:[attachment.uploadId],operationKey:'dm-note',messageId:'dm-note',text:'私聊来源'};
    expect(ok(await channel('material',supplement))).toEqual({received:true,complete:false});
    expect(ok(await channel('material',supplement))).toEqual({received:true,complete:false});
    expect(await previousReleaseCanPreview(taskId)).toBe(false);
    expect(await db.query(`SELECT m.actor_open_id,m.message_id FROM feishu_materials m JOIN task_inputs i ON i.id=ANY(m.input_ids)
      WHERE i.task_id=$1 AND i.original_filename='private.txt'`,[taskId])).toEqual([{actor_open_id:owner.openId,message_id:'dm-note'}]);
    expect(await db.query("SELECT summary FROM feishu_group_memory WHERE task_id=$1 ORDER BY summary",[taskId])).toEqual([{summary:'公开背景'}]);
    const answer={...request,occurredAt,operationKey:'submit-private',messageId:'submit-private',ownerAction:true,fields:{publication:'机密排期',verified:false}};
    expect((await channel('material',{...answer,...owner.actor,privateRef:undefined})).statusCode).toBe(403);
    expect((await channel('material',{...answer,occurredAt:'2001-01-01T00:00:00Z'})).statusCode).toBe(403);
    const receipt=ok(await channel('material',answer));
    expect(receipt).toEqual({received:true,complete:true});
    expect(ok(await channel('material',answer))).toEqual(receipt);
    expect((await db.query('SELECT answer FROM task_interactions WHERE id=$1',[interactionId]))[0].answer).toEqual(answer.fields);
    const [{attachments}]=await db.query("SELECT attachments FROM task_interaction_messages WHERE interaction_id=$1 AND role='user'",[interactionId]);
    expect(attachments.map((f:{displayName:string})=>f.displayName)).toContain('private.txt');
    await waiting(taskId,'根据私聊来源得出的机密排期');
    const review=ok(await channel('status',{...owner.actor,taskId}));
    expect(review.reviewItems).toEqual([{kind:'text',id:'text-0',text:'根据私聊来源得出的机密排期'}]);
    expect(review.previewFiles).toBeUndefined();
    expect((await channel('question',request)).statusCode).toBe(409);
    ok(await me(owner.secret,'unbind',{}));
    expect((await channel('material',answer)).statusCode).toBe(403);
  });

  it('keeps a parallel question on its waiting node available after the first answer resumes the task',async()=>{
    const owner=await bind(), {taskId}=await create(owner.actor), first=await asking(taskId,feishuMixedTemplate,'control_plane');
    const node=randomUUID(),interactionId=randomUUID(),orphan=randomUUID();
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'second','awaiting_user_input')",[node,first.plan]);
    for (const [qid,nodeId,key] of [[interactionId,node,'second'],[orphan,null,'detached']]) {
      await db.query(`INSERT INTO task_interactions(id,task_id,task_node_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
        VALUES($1,$2,$3,$4,'agent',$5,$6,$7,$8,$9,'pending')`,
        [qid,taskId,nodeId,key,editorial.kind,editorial.title,editorial.prompt,editorial.responseTarget,editorial.responseSchema]);
    }
    const target={taskId,interactionId,revision:0};
    const status=async()=>ok(await channel('status',{...owner.actor,taskId}));
    const answer={...owner.actor,...target,interactionId:first.interactionId,ownerAction:true,operationKey:'first-parallel',messageId:'first-parallel',
      fields:{material:'公开资料',decision:'confirm'}};
    expect(ok(await channel('material',answer))).toEqual({received:true,complete:true});
    const planned=await status();
    expect(planned.state).toBe('planned');
    expect(planned.interactions.map((item:{id:string})=>item.id)).toEqual([interactionId]);
    const {privateRef}=ok(await channel('private-question',{...owner.actor,...target,occurredAt:await eventAfterBinding(),dmChatId:owner.p2p.chatId}));
    const dm={...owner.p2p,...target,privateRef};
    await db.query("UPDATE tasks SET state='running' WHERE id=$1",[taskId]);
    expect(ok(await channel('question',dm)).interaction.id).toBe(interactionId);
    await db.query("UPDATE task_nodes SET state='completed' WHERE id=$1",[node]);
    expect((await status()).interactions).toEqual([]);
    expect((await channel('question',dm)).statusCode).toBe(409);
    await db.query("UPDATE task_nodes SET state='awaiting_user_input' WHERE id=$1",[node]);
    await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
    expect((await status()).interactions).toEqual([]);
    expect((await channel('question',dm)).statusCode).toBe(409);
    await db.query("UPDATE tasks SET state='running' WHERE id=$1",[taskId]);
    await db.query("UPDATE task_interactions SET expires_at=now()-interval '1 second' WHERE id=$1",[interactionId]);
    expect((await status()).interactions).toEqual([]);
    expect((await channel('question',dm)).statusCode).toBe(409);
    await db.query('UPDATE task_interactions SET expires_at=NULL WHERE id=$1',[interactionId]);
    const last={...dm,ownerAction:true,fields:{publication:'周四',verified:true},messageId:'second-parallel',operationKey:'second-parallel'};
    expect(ok(await channel('material',last))).toEqual({received:true,complete:true});
    expect(await db.query("SELECT state FROM task_interactions WHERE id=ANY($1::text[])",[[first.interactionId,interactionId]]))
      .toEqual([{state:'resumed'},{state:'resumed'}]);
  });

  it('keeps a private text-only answer outside the previous release’s group preview after rollback',async()=>{
    const owner=await bind(), {taskId}=await create(owner.actor), {interactionId}=await asking(taskId);
    const target={taskId,interactionId,revision:0};
    const {privateRef}=ok(await channel('private-question',{...owner.actor,...target,occurredAt:await eventAfterBinding(),dmChatId:owner.p2p.chatId}));
    expect(await previousReleaseCanPreview(taskId)).toBe(true);
    const answer={...owner.p2p,...target,privateRef,ownerAction:true,fields:{publication:'周四',verified:false},messageId:'private-text',operationKey:'private-text'};
    expect(ok(await channel('material',answer))).toEqual({received:true,complete:true});
    expect(await previousReleaseCanPreview(taskId)).toBe(false);
    await waiting(taskId,'私聊内容形成的稿件');
    expect(ok(await channel('status',{...owner.actor,taskId})).preview).toBe('私聊内容形成的稿件');
  });

  it('keeps exact material templates private when the task uses personal knowledge, private inputs or a review file',async()=>{
    const owner=await bind();
    for(const restriction of ['dataset','review','cloud']) {
      const msg=randomUUID();
      const uploadIds=restriction==='cloud'?[ok(await upload(owner.actor,msg,'doc','private document body')).uploadId]:[];
      const {taskId}=await create(owner.actor,{messageId:msg,datasetIds:restriction==='dataset'?['kb1']:[],uploadIds,documentUploadIds:uploadIds});
      const {interactionId,node,attempt}=await asking(taskId,feishuMixedTemplate,'control_plane');
      if(restriction==='review')await archive(taskId,node,attempt,'outputs/review-1/protected.md','review only');
      const target={...owner.actor,taskId,interactionId,revision:0};
      const shared=ok(await channel('status',target)).interactions[0];
      expect(shared,restriction).toMatchObject({id:interactionId,privateOnly:true,fields:[]});
      expect(shared).not.toHaveProperty('responseSchema'); expect(shared).not.toHaveProperty('reviewFiles');
      const oldButton={...target,ownerAction:true,fields:{material:'资料',decision:'confirm'},operationKey:'old-button',messageId:'old-button'};
      expect((await channel('material',oldButton)).statusCode,restriction).toBe(403);
    }
  });

  it('keeps a newly fetched private document out of group material fields and requires the owner to finish in private',async()=>{
    const owner=await bind(), {taskId}=await create(owner.actor), {interactionId}=await asking(taskId,feishuMaterialTemplate,'control_plane');
    const {uploadId}=ok(await upload(owner.actor,interactionId,'cloud','private draft','private-draft.txt'));
    const target={...owner.actor,taskId,interactionId,revision:0};
    const body={...target,messageId:'private-document',operationKey:'private-document',uploadIds:[uploadId],documentUploadIds:[uploadId]};
    expect((await channel('material',{...body,ownerAction:true,fields:{material:'已阅'}})).statusCode).toBe(403);
    expect(ok(await channel('material',body))).toEqual({received:true,complete:false});
    expect(await db.query('SELECT summary FROM feishu_group_memory WHERE task_id=$1',[taskId])).toEqual([]);
    expect(ok(await channel('question',target)).interaction).toMatchObject({privateOnly:true,fields:[]});
  });

  it('saves deferred pages and explicit optional skips without closing the question or adding skipped answers',async()=>{
    const owner=await bind(), {taskId}=await create(owner.p2p);
    const form:InteractionRequest={...editorial,responseSchema:{type:'object',properties:{
      requiredText:{type:'string'},optionalNote:{type:'string'},optionalCount:{type:'number'}},required:['requiredText'],additionalProperties:false}};
    const {interactionId}=await asking(taskId,form);
    const target={...owner.p2p,taskId,interactionId,revision:0};
    const page={...target,messageId:'page-1',operationKey:'page-1',ownerAction:true,deferCompletion:true,
      fields:{requiredText:'收到'},skippedFields:['optionalNote']};
    expect(ok(await channel('material',page))).toEqual({received:true,complete:false});
    expect(ok(await channel('material',page))).toEqual({received:true,complete:false});
    expect((await channel('material',{...page,skippedFields:['optionalCount']})).statusCode).toBe(409);
    const empty={...page,fields:{},messageId:'page-2',operationKey:'page-2',skippedFields:['optionalCount']};
    for (const invalid of [{skippedFields:['requiredText']},{skippedFields:['unknown']},
      {fields:{optionalCount:0}},{deferCompletion:false},{skippedFields:['optionalCount','optionalCount']}]) {
      expect((await channel('material',{...empty,...invalid})).statusCode).toBe(400);
    }
    expect((await channel('material',{...empty,ownerAction:false,text:'补充'})).statusCode).toBe(403);
    expect(ok(await channel('material',empty))).toEqual({received:true,complete:false});
    const {interaction}=ok(await channel('question',target));
    expect(interaction.suppliedFields.sort()).toEqual(['optionalCount','optionalNote','requiredText']);
    expect(JSON.stringify(interaction)).not.toContain('收到');
    const last={...target,messageId:'submit',operationKey:'submit',ownerAction:true,fields:{}};
    expect(ok(await channel('material',last))).toEqual({received:true,complete:true});
    expect((await db.query('SELECT answer FROM task_interactions WHERE id=$1',[interactionId]))[0].answer).toEqual({requiredText:'收到'});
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
    expect(status.preview).toBe('本版定稿');
    expect(status.previewFiles).toEqual([{id:file,filename:'final.txt'}]);
    const fileReq={...a.actor,taskId,revision:0,deliveryId:file};
    expect((await channel('file',{...fileReq,preview:true})).body).toBe(content);
    expect((await channel('file',{...fileReq,...a.p2p,preview:true})).statusCode).toBe(404);
    expect((await channel('file',{...fileReq,preview:true,deliveryId:randomUUID()})).statusCode).toBe(404);
    expect((await channel('receipt',{...fileReq,messageId:'draft'})).statusCode).toBe(409);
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
    const answerFields={taskId,interactionId,messageId:'answer-note',operationKey:'answer-note',ownerAction:true,fields:{material:'参考说明',decision:'confirm'}};
    expect((await channel('material',{...a.actor,...answerFields})).statusCode).toBe(403);
    const {privateRef}=ok(await channel('private-question',{...a.actor,taskId,interactionId,revision:0,dmChatId:a.p2p.chatId,occurredAt:await eventAfterBinding()}));
    const answer={...a.p2p,...answerFields,privateRef,revision:0};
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
    const legacyHash=hash(canonical([actor.chatType,actor.openId,originalRequest]));
    expect(stored.request_hash).not.toBe(legacyHash);
    await db.query("UPDATE feishu_commands SET request_hash=$1 WHERE chat_id=$2 AND operation='create' AND operation_key=$3",
      [legacyHash,actor.chatId,operationKey]);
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
