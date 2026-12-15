import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {TaskOrchestrationService} from '../../apps/control-plane/src/tasks/task-orchestration.service';
import {ConsoleTokens} from '../../apps/control-plane/src/config/console-tokens';
import {EmailOutbox} from '../../apps/control-plane/src/email/outbox';
import {ScheduleWorker} from '../../apps/control-plane/src/schedules/worker';
import {nextTime} from '../../apps/control-plane/src/schedules/schedule';
import {requiredTestDatabaseUrl} from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const admin=randomUUID(), service=randomUUID(), tenant={appId:'app',tenantKey:'tenant'};
const api='/v1/schedules', feishu='/v1/intake/feishu/scheduled/';
const form={goal:'搜索昨天的新闻，整理一份简报',cron:'0 10 * * *',channels:['email','feishu']};
let app:NestFastifyApplication,root:string,worker:ScheduleWorker;
beforeAll(async()=>{
  vi.stubEnv('MG_FEISHU_APP_ID',tenant.appId);
  vi.stubEnv('MG_FEISHU_TENANT_KEY',tenant.tenantKey);
  vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',hash(service));
  root=await mkdtemp(join(tmpdir(),'scheduled-'));
  await db.initialize();await db.dropDatabase();await db.runMigrations();
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,adminTokenHash:hash(admin),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},
    taskRuntime:{workspaceRoot:root,datasetIds:['mine','private'],ragflowBaseUrl:'',ragflowApiKey:''}}),
    new FastifyAdapter(),{logger:false,abortOnError:false});
  await app.init();
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>{});
  worker=app.get(ScheduleWorker);
});
afterAll(async()=>{
  await app?.close();if(db.isInitialized)await db.destroy();
  if(root)await rm(root,{recursive:true,force:true});
  vi.restoreAllMocks();vi.unstubAllEnvs();
});
async function person(){
  const id=randomUUID(),secret=randomUUID(),email=id+'@example.org';
  await db.query("INSERT INTO console_tokens(id,role,name,secret_hash,dataset_ids) VALUES($1,'user','业务用户',$2,$3)",[id,hash(secret),['mine']]);
  await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)',[id,email]);
  await db.query("INSERT INTO feishu_bindings(app_id,tenant_key,open_id,token_id) VALUES('app','tenant',$1,$2)",['ou_'+id,id]);
  return {id,secret,email};
}
const get=(secret:string,url=api)=>app.inject({method:'GET',url,headers:{authorization:'Bearer '+secret}});
const post=(secret:string,url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers:{authorization:'Bearer '+secret},payload});
async function schedule(secret:string){
  const r=await post(secret,api,form);
  expect(r.statusCode,r.body).toBe(201);
  return r.json().id as string;
}
const due=(id:string)=>db.query("UPDATE order_schedules SET next_at=date_trunc('minute',now())-interval '3 days' WHERE id=$1",[id]);
const history=async(secret:string,id:string)=>(await get(secret,api+'/'+id+'/runs')).json().items;

it('uses Shanghai calendar time and rejects invalid cron inputs',()=>{
  const now=new Date('2026-01-02T02:00:00Z');
  expect(nextTime('0 10 * * *',now).toISOString()).toBe('2026-01-03T02:00:00.000Z');
  expect(nextTime('*/15 9-17 * * 1-5',now).toISOString()).toBe('2026-01-02T02:15:00.000Z');
  for (const expr of ['@daily','0 0 10 * * *','60 * * * *','0 10 31 2 *','1-2-3 * * * *','*/0 * * * *']) expect(()=>nextTime(expr,now)).toThrow();
});

it('limits reads, edits, channels and history by token, with versioned administrator edits',async()=>{
  const a=await person(),b=await person();
  expect((await app.inject({method:'GET',url:api})).statusCode).toBe(401);
  for (const invalid of [{ownerId:b.id},{channels:[]},{channels:['sms']},{to:b.email},{cron:'99 10 * * *'}])
    expect((await post(a.secret,api,{...form,...invalid})).statusCode).toBe(400);
  const id=await schedule(a.secret);
  expect((await get(b.secret)).json().items).toEqual([]);
  expect((await get(b.secret,api+'/'+id+'/runs')).statusCode).toBe(404);
  expect((await post(b.secret,api+'/'+id,{enabled:false,version:1})).statusCode).toBe(404);
  expect((await get(admin)).json().items[0]).toMatchObject({id,ownerId:a.id});
  expect((await post(admin,api+'/'+id,{ownerId:b.id,version:1})).statusCode).toBe(400);
  expect((await post(admin,api+'/'+id,{enabled:false,goal:'改动',version:1})).statusCode).toBe(201);
  expect((await post(a.secret,api+'/'+id,{enabled:true,version:1})).statusCode).toBe(409);
  await due(id);await worker.runOnce();
  expect(await history(admin,id)).toEqual([]);
  expect((await post(a.secret,api+'/'+id,{enabled:true,version:2})).statusCode).toBe(201);
  await db.query('DELETE FROM email_bindings WHERE token_id=$1',[b.id]);
  expect((await post(b.secret,api,form)).statusCode).toBe(400);
});

it('coalesces concurrent ticks, applies current scope, and sends only the accepted result once',async()=>{
  const a=await person(),b=await person(),id=await schedule(a.secret);
  await db.query("UPDATE console_tokens SET dataset_ids=ARRAY['new'] WHERE id=$1",[a.id]);
  await due(id);
  await Promise.all([worker.runOnce(),worker.runOnce()]);
  const runs=await history(a.secret,id);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({state:'planning',email:'waiting',feishu:'waiting'});
  const taskId=runs[0].taskId;
  expect((await db.query('SELECT * FROM tasks WHERE owner_token_id=$1',[a.id]))).toMatchObject([
    {source_system:'scheduled',authorized_dataset_ids:['new'],acceptance_mode:'platform_auto'}]);
  expect((await get(b.secret,'/v1/tasks/'+taskId)).statusCode).toBe(404);
  const tokens=app.get(ConsoleTokens);
  await expect(tokens.checkTask(await tokens.byId(b.id),taskId,{sharedDownload:true})).rejects.toThrow('工单不存在');
  for(const token of [admin,a.secret]) expect((await get(token,'/v1/tasks/'+taskId)).statusCode).toBe(200);
  await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[taskId]);
  await worker.runOnce();
  const outbox=app.get(EmailOutbox);
  expect((await outbox.next()).mail).toBeNull();
  await db.query("UPDATE tasks SET state='accepted',planner_summary=$2 WHERE id=$1",[taskId,{mode:'direct_answer',summary:'简报正文'}]);
  await Promise.all([worker.runOnce(),worker.runOnce()]);
  await worker.runOnce();
  const mail=(await outbox.next()).mail!;
  expect(mail.to).toBe(a.email);expect(mail.markdown).toContain('简报正文');
  expect(await outbox.begin(mail.id,mail.lease)).toEqual({allowed:true});
  await outbox.finish(mail.id,mail.lease,'sent');
  expect((await outbox.next()).mail).toBeNull();
  expect((await post(a.secret,feishu+'next',tenant)).statusCode).toBe(401);
  expect((await post(service,feishu+'next',{...tenant,appId:'other'})).statusCode).toBe(403);
  const message=(await post(service,feishu+'next',tenant)).json().message;
  expect(message.openId).toBe('ou_'+a.id);expect(message.text).toContain('简报正文');
  expect((await post(service,feishu+'next',tenant)).json().message).toBeNull();
  await post(service,feishu+'finish',{...tenant,id:message.id,outcome:'unknown'});
  expect((await history(admin,id))[0]).toMatchObject({state:'accepted',email:'sent',feishu:'unknown'});
  for (const table of ['api_gateway_orders','email_origins','feishu_origins'])
    expect(await db.query('SELECT * FROM '+table)).toHaveLength(0);
});

it('orders long private messages and cancels remaining parts on unbind',async()=>{
  const a=await person();
  const {id}=(await post(admin,api,{...form,ownerId:a.id,channels:['feishu']})).json();
  await due(id);await worker.runOnce();
  await db.query("UPDATE tasks SET state='accepted',planner_summary=$2 WHERE owner_token_id=$1",
    [a.id,{mode:'direct_answer',summary:'正文'.repeat(3200)}]);
  await worker.runOnce();
  const take=async()=>(await post(service,feishu+'next',tenant)).json().message;
  const first=await take();
  expect(first.text).toContain('（1/3）');
  expect(await take()).toBeNull();
  expect((await post(service,feishu+'finish',{...tenant,id:first.id,outcome:'sent',receipt:'om_1'})).json().recorded).toBe(true);
  expect((await history(a.secret,id))[0].feishu).toBe('queued');
  await db.query('DELETE FROM feishu_bindings WHERE token_id=$1',[a.id]);
  expect(await take()).toBeNull();
  expect((await history(a.secret,id))[0].feishu).toBe('cancelled');
  expect((await app.get(EmailOutbox).next()).mail).toBeNull();
});

it('withholds queued results from both channels after the owner loses data access',async()=>{
  const a=await person(),id=await schedule(a.secret);
  await due(id);await worker.runOnce();
  await db.query("UPDATE tasks SET state='accepted',planner_summary=$2 WHERE owner_token_id=$1",
    [a.id,{mode:'direct_answer',summary:'仅在授权有效时发送'}]);
  await worker.runOnce();
  const outbox=app.get(EmailOutbox),mail=(await outbox.next()).mail!;
  expect(mail.markdown).toContain('仅在授权有效时发送');
  await db.query("UPDATE console_tokens SET dataset_ids='{}' WHERE id=$1",[a.id]);
  expect(await outbox.begin(mail.id,mail.lease)).toEqual({allowed:false});
  expect((await post(service,feishu+'next',tenant)).json().message).toBeNull();
  expect((await history(admin,id))[0]).toMatchObject({state:'accepted',email:'cancelled',feishu:'cancelled'});
});

it('skips revoked tokens and cancels deliveries after a binding change',async()=>{
  const a=await person(),id=await schedule(a.secret);
  await due(id);await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[a.id]);
  await worker.runOnce();
  expect((await history(admin,id))[0]).toMatchObject({taskId:null,error:'所属令牌已停用或到期'});
  const b=await person(),second=await schedule(b.secret);
  await due(second);await worker.runOnce();
  await db.query("UPDATE tasks SET state='failed' WHERE owner_token_id=$1",[b.id]);
  await worker.runOnce();
  const outbox=app.get(EmailOutbox),mail=(await outbox.next()).mail!;
  expect(mail.markdown).toContain('执行失败');
  await db.query('DELETE FROM email_bindings WHERE token_id=$1',[b.id]);
  await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)',[b.id,b.email]);
  await db.query('DELETE FROM feishu_bindings WHERE token_id=$1',[b.id]);
  expect(await outbox.begin(mail.id,mail.lease)).toEqual({allowed:false});
  expect((await post(service,feishu+'next',tenant)).json().message).toBeNull();
  expect((await history(admin,second))[0]).toMatchObject({state:'failed',email:'cancelled',feishu:'cancelled'});
});
