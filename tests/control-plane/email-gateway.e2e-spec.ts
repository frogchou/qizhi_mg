import { createHash,randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { beforeAll,afterAll,expect,it,vi } from 'vitest';
import { join } from 'node:path';
import { mkdir,mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { emailUploadLimit } from '../../apps/control-plane/src/email/gateway-controller';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { requiredTestDatabaseUrl } from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const admin='mail-test-admin', gateway='mail-test-service', hash=(s:string)=>createHash('sha256').update(s).digest('hex');
let app:NestFastifyApplication,dir:string;
const url='/v1/intake/email/';
async function api(path:string,body:Record<string,unknown>,secret=gateway) {
  return app.inject({method:'POST',url:path,headers:{authorization:'Bearer '+secret,'x-qizhi-mailbox':'bot@example.test'},payload:body});
}
async function post(path:string,body:Record<string,unknown>={}) {
  const r=await api(url+path,body);expect(r.statusCode,r.body).toBeLessThan(300);return r.json();
}
const date=()=>new Date(Date.now()+1000).toISOString();
function email(from:string, id:string,verifiedSender=true,refs:string[]=[],text='介绍我的知识库') {
  return {from,messageId:'<'+id+'@example.test>',subject:'邮件需求',receivedAt:date(),references:refs,
    verifiedSender,text,attachments:[]};
}
beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'qizhi-mail-tests-'));
  vi.stubEnv('MG_EMAIL_SERVICE_TOKEN_HASH',hash(gateway));vi.stubEnv('MG_EMAIL_ACCOUNT','bot@example.test');
  vi.stubEnv('MG_WORKSPACE_ROOT',dir);
  await db.initialize(); await db.dropDatabase(); await db.runMigrations();
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,adminTokenHash:hash(admin),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:dir,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}}),new FastifyAdapter(),{logger:false,abortOnError:false});
  app.getHttpAdapter().getInstance().addHook('onRoute',emailUploadLimit);
  await app.init();vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>{});
});
afterAll(async()=>{await app?.close();if(db.isInitialized)await db.destroy();await rm(dir,{recursive:true,force:true});vi.unstubAllEnvs();vi.restoreAllMocks();});
async function owner(address:string) {
  const r=await api('/v1/tokens',{role:'user',name:address,purpose:'',enabled:true,expiresAt:null,datasetIds:['company'],email:address},admin);
  expect(r.statusCode,r.body).toBeLessThan(300);return r.json();
}
async function sent() {
  const claimed=(await post('next')).mail;
  expect(claimed).toBeTruthy();
  expect((await post('begin',{id:claimed.id,lease:claimed.lease})).allowed).toBe(true);
  await post('finish',{id:claimed.id,lease:claimed.lease,outcome:'sent'});return claimed;
}
it('ignores unregistered senders and refuses a console token on the private mail API',async()=>{
  expect((await api(url+'ingest',email('nobody@example.test','no-auth'),admin)).statusCode).toBe(401);
  expect(await post('ingest',email('nobody@example.test','unknown'))).toMatchObject({status:'ignored'});
  expect(await db.query('SELECT id FROM tasks')).toHaveLength(0);
});
it('proves mailbox possession for unverified new mail, preserves attachments, replays once and supports original-thread review',async()=>{
  const from='owner@example.test',u=await owner(from);
  const raw={...email(from,'original',false),attachments:[{filename:'参考.txt',contentType:'text/plain',base64:Buffer.from('内部资料').toString('base64')}]};
  expect(await post('ingest',raw)).toMatchObject({status:'confirmation'});
  const challenge=await sent();expect(challenge.to).toBe(from);expect(challenge.markdown).toContain('确认');
  expect(await db.query('SELECT id FROM tasks')).toHaveLength(0);
  await post('ingest',email(from,'confirm',false,[challenge.messageId],'确认'));
  await post('ingest',raw);
  const [t]=await db.query('SELECT id,source_system,authorized_dataset_ids,owner_token_id FROM tasks WHERE owner_token_id=$1',[u.token.id]);
  expect(t).toMatchObject({source_system:'email',owner_token_id:u.token.id,authorized_dataset_ids:['company']});
  expect(await db.query('SELECT original_filename FROM task_inputs WHERE task_id=$1',[t.id])).toEqual([{original_filename:'参考.txt'}]);
  const ack=await sent();expect(ack.inReplyTo).toBe(raw.messageId);
  expect(challenge.subject).toBe('Re: '+raw.subject);
  expect(ack.subject).toBe(challenge.subject);
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",[t.id,{mode:'direct_answer',summary:'**制度甲**\\n\\n完整正文'}]);
  await post('sync');
  const review=await sent();expect(review.markdown).toContain('完整正文');
  expect(review.subject).toBe(ack.subject);
  const signedReply={...email(from,'review-response',false,[raw.messageId,review.messageId],'通过'),attachments:[
    {filename:'signature.png',contentType:'image/png',inline:true,base64:Buffer.from('signature logo').toString('base64')}]};
  expect(await post('ingest',signedReply)).toMatchObject({status:'confirmation'});
  const confirmReview=await sent();
  expect(await db.query('SELECT state FROM tasks WHERE id=$1',[t.id])).toEqual([{state:'awaiting_review'}]);
  await post('ingest',email(from,'confirm-review',false,[confirmReview.messageId],'确认'));
  await post('sync');const accepted=await sent();expect(accepted.markdown).not.toContain('制度甲');
  expect(accepted.subject).toBe(ack.subject);
  expect(await db.query('SELECT state FROM tasks WHERE id=$1',[t.id])).toEqual([{state:'accepted'}]);
});
it('prevents a disabled token from receiving a prepared notification and keeps uncertain deliveries out of automatic retries',async()=>{
  const from='disabled@example.test',u=await owner(from);
  await post('ingest',email(from,'disable-1'));const claim=(await post('next')).mail;
  expect(claim.to).toBe(from);
  await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[u.token.id]);
  expect(await post('begin',{id:claim.id,lease:claim.lease})).toEqual({allowed:false});
  await owner('later@example.test');await post('ingest',email('later@example.test','unknown-send'));
  const next=(await post('next')).mail;await post('begin',{id:next.id,lease:next.lease});
  await post('finish',{id:next.id,lease:next.lease,outcome:'unknown'});
  expect((await post('next')).mail).toBeNull();
});

it('receives a multipart-size input and releases the verified result attachment once through the mail API',async()=>{
  const from='files@example.test';
  await owner(from);
  const input={...email(from,'new-files'),attachments:[{filename:'参考.txt',contentType:'text/plain',base64:Buffer.alloc(1_100_000,65).toString('base64')}]};
  const {taskId}=await post('ingest',input);
  expect(taskId).toBeTruthy();
  const [task]=await db.query('SELECT workspace_path FROM tasks WHERE id=$1',[taskId]);
  expect(await db.query('SELECT size_bytes::int AS size FROM task_inputs WHERE task_id=$1',[taskId])).toEqual([{size:1_100_000}]);
  await sent();
  const plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),artifact=randomUUID();
  const bytes=Buffer.from('验收附件中的内容'),sha=createHash('sha256').update(bytes).digest('hex');
  const output={status:'succeeded',output:{answer:'**交付正文**',deliveryArtifactPaths:['outputs/result.txt']},artifacts:[{path:'outputs/result.txt',sha256:sha}]};
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,output) VALUES($1,$2,'result','completed',$3)",[node,plan,output]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$3,1,'test',now(),'completed')",[attempt,node,randomUUID()]);
  await mkdir(join(task.workspace_path,'artifacts'),{recursive:true});
  await writeFile(join(task.workspace_path,'artifacts','result.txt'),bytes);
  await db.query(`INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes)
    VALUES($1,$2,$3,$4,1,'outputs/result.txt','artifacts/result.txt','结果.txt','text/plain',$5,$6)`,[artifact,taskId,node,attempt,sha,bytes.length]);
  await db.query("UPDATE tasks SET state='awaiting_review',current_plan_version=1 WHERE id=$1",[taskId]);
  await post('sync');
  const review=(await post('next')).mail;
  expect(review.files).toEqual([{id:artifact,filename:'结果.txt'}]);
  expect(review.markdown).toContain('**交付正文**');
  const ticket={id:review.id,lease:review.lease},download=await api(url+'file',{...ticket,fileId:artifact});
  expect(download.statusCode).toBeLessThan(300);
  expect(download.rawPayload).toEqual(bytes);
  expect(download.headers['content-disposition']).toContain(encodeURIComponent('结果.txt'));
  expect((await post('begin',ticket)).allowed).toBe(true);
  await post('finish',{...ticket,outcome:'sent'});
  await post('ingest',email(from,'accept-files',true,[review.messageId],'通过'));
  await post('sync');
  const accepted=await sent();
  expect(accepted.markdown).toContain('已通过验收');
  expect(accepted.markdown).not.toContain('**交付正文**');
  expect(accepted.files).toEqual([]);
});