import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {TaskOrchestrationService} from '../../apps/control-plane/src/tasks/task-orchestration.service';
import {TaskSchedulerService} from '../../apps/control-plane/src/tasks/task-scheduler.service';
import {TaskService} from '../../apps/control-plane/src/tasks/tasks.service';
import {requiredTestDatabaseUrl} from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const api='/v1/intake/api/orders';
let app:NestFastifyApplication, root:string;
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'api-orders-'));
  await db.initialize();await db.dropDatabase();await db.runMigrations();
  app=await NestFactory.create<NestFastifyApplication>(AppModule.register({dataSource:db,adminTokenHash:hash(randomUUID()),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},
    taskRuntime:{workspaceRoot:join(root,'work'),datasetIds:['mine','private'],ragflowBaseUrl:'',ragflowApiKey:''}}),
    new FastifyAdapter(),{logger:false,abortOnError:false});
  await app.getHttpAdapter().getInstance().register(multipart,{limits:{files:1,fields:4,parts:5}});
  await app.init();
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>{});
  vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
});
afterAll(async()=>{
  await app?.close(); if(db.isInitialized)await db.destroy();
  if(root)await rm(root,{recursive:true,force:true});vi.restoreAllMocks();
});
async function owner(){
  const id=randomUUID(),secret=randomUUID();
  await db.query("INSERT INTO console_tokens(id,role,name,secret_hash,dataset_ids) VALUES($1,'user','业务系统',$2,$3)",[id,hash(secret),['mine']]);
  return {id,secret,authorization:'Bearer '+secret};
}
type User=Awaited<ReturnType<typeof owner>>;
const get=(o:User,path:string)=>app.inject({method:'GET',url:path,headers:{authorization:o.authorization}});
const create=(o:User,body:Record<string,unknown>={requirement:'整理资料'},key?:string)=>
  app.inject({method:'POST',url:api,headers:{authorization:o.authorization,...(key?{'idempotency-key':key}:{})},payload:body});
async function order(o:User){
  const r=await create(o);
  expect(r.statusCode,r.body).toBe(202);
  return r.json().orderId as string;
}
it('requires the existing token, rejects overrides and never exposes other users or ordinary tasks',async()=>{
  const a=await owner(), b=await owner();
  expect((await app.inject({method:'POST',url:api,payload:{requirement:'查询'}})).statusCode).toBe(401);
  expect((await create(a,{requirement:'  '})).statusCode).toBe(400);
  expect((await create(a,{requirement:'查询',ownerTokenId:b.id,authorizedDatasetIds:['private']})).statusCode).toBe(400);
  const id=await order(a);
  const [row]=await db.query('SELECT * FROM tasks WHERE id=$1',[id]);
  expect(row).toMatchObject({source_system:'api',owner_token_id:a.id,authorized_dataset_ids:['mine'],acceptance_mode:'platform_auto'});
  expect((await get(a,api+'/'+id)).json()).toMatchObject({orderId:id,status:'running'});
  expect((await get(a,'/v1/tasks/'+id)).statusCode).toBe(200);
  for(const path of ['','/result','/files/'+randomUUID()]) expect((await get(b,api+'/'+id+path)).statusCode).toBe(404);
  expect((await get(a,api+'/'+id+'/result')).statusCode).toBe(409);
  const legacy=await app.get(TaskService).createTask('普通 API','human_review',[],'api',{},undefined,undefined,a.id);
  expect((await get(a,api+'/'+legacy.taskId)).statusCode).toBe(404);
  await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[a.id]);
  expect((await get(a,api+'/'+id)).statusCode).toBe(401);
});
it('deduplicates simultaneous retries per owner and rejects changed content under the same key',async()=>{
  const a=await owner(), b=await owner(), key=randomUUID();
  const results=await Promise.all([create(a,undefined,key),create(a,undefined,key)]);
  for (const r of results) expect(r.statusCode,r.body).toBe(202);
  expect(results[0].json().orderId).toEqual(results[1].json().orderId);
  expect((await create(a,{requirement:'变更内容'},key)).statusCode).toBe(409);
  expect((await create(b,undefined,key)).json().orderId).not.toEqual(results[0].json().orderId);
  expect(await db.query('SELECT id FROM tasks WHERE owner_token_id=$1',[a.id])).toHaveLength(1);
});
it('freezes multipart files once, checks retry bytes and cleans duplicate uploads',async()=>{
  const a=await owner(),key=randomUUID();
  function send(text:string) {
    const part=(value:string)=>'--example\r\nContent-Disposition: form-data; name='+value+'\r\n';
    return app.inject({method:'POST',url:api,headers:{authorization:a.authorization,'idempotency-key':key,
      'content-type':'multipart/form-data; boundary=example'},payload:
      part('"requirement"')+'\r\n分析附件\r\n'+part('"file"; filename="one.txt"')+'Content-Type: text/plain\r\n\r\n'+text+'\r\n'+
      part('"file"; filename="two.txt"')+'Content-Type: text/plain\r\n\r\ntwo\r\n--example--\r\n'});
  }
  const r=await send('one');
  expect(r.statusCode,r.body).toBe(202);
  expect((await send('one')).json().orderId).toBe(r.json().orderId);
  expect((await send('changed')).statusCode).toBe(409);
  expect(await db.query('SELECT display_name,sha256 FROM task_inputs WHERE task_id=$1 ORDER BY display_name',[r.json().orderId]))
    .toEqual([{display_name:'one.txt',sha256:hash('one')},{display_name:'two.txt',sha256:hash('two')}]);
  expect(await db.query("SELECT id FROM task_input_uploads WHERE state='ready'")).toEqual([]);
});
it('only owners can stop active orders, and terminal failures do not become successful deliveries',async()=>{
  const a=await owner(), b=await owner(),id=await order(a);
  const stop=(o:User)=>app.inject({method:'POST',url:api+'/'+id+'/stop',headers:{authorization:o.authorization}});
  expect((await stop(b)).statusCode).toBe(404);
  expect((await stop(a)).json()).toMatchObject({status:'cancelled'});
  expect((await stop(a)).json()).toMatchObject({status:'cancelled'});
  const failed=await order(a);
  await db.query("UPDATE tasks SET state='planning_failed' WHERE id=$1",[failed]);
  expect((await get(a,api+'/'+failed)).json()).toMatchObject({status:'failed',error:{code:'PLANNING_FAILED'}});
  expect((await get(a,api+'/'+failed+'/result')).statusCode).toBe(409);
});
it('delivers only accepted, customer-facing answers and verified files, including via legacy download guards',async()=>{
  const o=await owner(),other=await owner(),id=await order(o),plan=randomUUID(),node=randomUUID(),attempt=randomUUID();
  const file=randomUUID(),internal=randomUUID(),data='交付内容',sha=hash(data);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,id]);
  const output={status:'succeeded',output:{answer:'# 正文',deliveryArtifactPaths:['outputs/result.txt']},artifacts:[
    {path:'outputs/result.txt',sha256:sha},{path:'outputs/trace.txt',sha256:sha}]};
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,output) VALUES($1,$2,'result','completed',$3)",[node,plan,output]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$3,1,'test',now(),'completed')",[attempt,node,randomUUID()]);
  await mkdir(join(root,'work',id,'artifacts'),{recursive:true});
  for(const [artifact,name] of [[file,'result.txt'],[internal,'trace.txt']]){
    await writeFile(join(root,'work',id,'artifacts',name),data);
    await db.query(`INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes)
      VALUES($1,$2,$3,$4,1,$5,$6,$7,'text/plain',$8,$9)`,[artifact,id,node,attempt,'outputs/'+name,'artifacts/'+name,name,sha,Buffer.byteLength(data)]);
  }
  await db.query("UPDATE tasks SET state='accepted',current_plan_version=1 WHERE id=$1",[id]);
  const r=await get(o,api+'/'+id+'/result');
  expect(r.statusCode,r.body).toBe(200);
  expect(r.json().result).toMatchObject({text:'# 正文',files:[{fileId:file,name:'result.txt',downloadUrl:'/api/v1/orders/'+id+'/files/'+file}]});
  expect(r.body).not.toContain('trace.txt');
  expect((await get(o,api+'/'+id+'/files/'+file)).body).toBe(data);
  expect((await get(o,api+'/'+id+'/files/'+internal)).statusCode).toBe(404);
  expect((await get(other,api+'/'+id+'/files/'+file)).statusCode).toBe(404);
  expect((await get(other,'/v1/tasks/'+id+'/artifacts/'+file)).statusCode).toBe(404);
});
async function tick(){
  const {ApiOrderWorker}=await import('../../apps/control-plane/src/api-gateway/worker.js');
  await app.get(ApiOrderWorker).runOnce();
}
async function question(id:string,properties:Record<string,unknown>,prompt='请完善方案',kind='form'){
  const plan=randomUUID(),node=randomUUID(),interaction=randomUUID();
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,id]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'clarify','awaiting_user_input')",[node,plan]);
  await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[id]);
  await db.query(`INSERT INTO task_interactions(id,task_id,task_plan_id,task_node_id,plan_node_key,source,kind,title,prompt,response_schema,response_target,state)
    VALUES($1,$2,$3,$4,'clarify','control_plane',$5,'核对',$6,$7,'task.requirements','pending')`,
    [interaction,id,plan,node,kind,prompt,{type:'object',properties,required:Object.keys(properties),additionalProperties:false}]);
  return interaction;
}
it('accepts a flagged review only for an active gateway owner, logs the real actor and returns the final text',async()=>{
  const a=await owner(),disabled=await owner(),id=await order(a),paused=await order(disabled);
  const others=await Promise.all((['api','console','qizhi_desktop'] as const).map(s=>
    app.get(TaskService).createTask('人工单','human_review',[],s,{},undefined,undefined,a.id)));
  const untouched=[...others.map(r=>r.taskId),paused];
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=ANY($1::text[])",
    [[id,...untouched],{mode:'direct_answer',summary:'## 含待核实事项'}]);
  await db.query(`INSERT INTO task_acceptance_rounds(id,task_id,round,criteria,assessment)
    VALUES($1,$2,1,'{}','{"review":true}')`,[randomUUID(),id]);
  await db.query('UPDATE console_tokens SET enabled=false WHERE id=$1',[disabled.id]);
  await Promise.all([tick(),tick()]);
  expect((await get(a,api+'/'+id+'/result')).json()).toMatchObject({status:'succeeded',result:{text:'## 含待核实事项'}});
  expect(await db.query('SELECT decision FROM task_acceptance_rounds WHERE task_id=$1',[id])).toEqual([{decision:'accept'}]);
  expect(await db.query("SELECT kind FROM task_activity_events WHERE task_id=$1 AND state='accepted'",[id]))
    .toEqual([{kind:'api_auto_accepted'}]);
  expect(await db.query("SELECT id FROM tasks WHERE id=ANY($1::text[]) AND state<>'awaiting_review'",[untouched])).toHaveLength(0);
  await db.query('UPDATE console_tokens SET enabled=true WHERE id=$1',[disabled.id]);
  await tick();
  expect((await get(disabled,api+'/'+paused)).json().status).toBe('succeeded');
});
it('automatically answers forms exactly once, preserves authority boundaries and leaves desktop questions pending',async()=>{
  const a=await owner(),id=await order(a);
  const ordinary=await app.get(TaskService).createTask('桌面工单','human_review',[],'qizhi_desktop',{},undefined,undefined,a.id);
  const fields={decision:{type:'string',enum:['reject','confirm']},answer:{type:'string'}};
  const q=await question(id,fields),manual=await question(ordinary.taskId,fields);
  await Promise.all([tick(),tick()]);
  const [row]=await db.query('SELECT * FROM task_interactions WHERE id=$1',[q]);
  expect(row).toMatchObject({state:'resumed',answer:{decision:'confirm',answer:expect.stringContaining('已有')},answered_by_subject:'api-gateway'});
  expect(await db.query("SELECT id FROM task_interaction_messages WHERE interaction_id=$1 AND role='user'",[q])).toHaveLength(1);
  expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[manual])).toEqual([{state:'pending'}]);
  expect((await get(a,api+'/'+id)).json().status).toBe('running');
});
it('fails explicitly on missing facts, sensitive permissions, or repeated questions without accepting them',async()=>{
  const a=await owner(),ids=await Promise.all([order(a),order(a),order(a)]);
  await question(ids[0],{invoiceTotal:{type:'number'}},'请提供真实开票金额');
  await question(ids[1],{decision:{type:'string',enum:['confirm','reject']}},'是否授权对外发布到公众号？','confirmation');
  const q=await question(ids[2],{answer:{type:'string'}});
  await db.query('UPDATE task_interactions SET resume_round=5 WHERE id=$1',[q]);
  await tick();
  for (const [i,code] of ['MISSING_INPUT','AUTHORIZATION_REQUIRED','INTERACTION_LIMIT'].entries()){
    expect((await get(a,api+'/'+ids[i])).json()).toMatchObject({status:'failed',error:{code}});
    expect(await db.query('SELECT state FROM tasks WHERE id=$1',[ids[i]])).toEqual([{state:'cancelled'}]);
  }
});
it('recovers an interrupted answer reservation and respects an already stopped order',async()=>{
  const a=await owner(),id=await order(a),other=await order(a);
  const q=await question(id,{approved:{type:'boolean'}},'分镜方案可以继续吗？','confirmation');
  await db.query("UPDATE task_interactions SET idempotency_key=$2 WHERE id=$1",[q,'api-'+q]);
  await question(other,{answer:{type:'string'}});
  await app.get(TaskService).stopTask(other);
  await tick();
  expect(await db.query('SELECT state,answer FROM task_interactions WHERE id=$1',[q])).toEqual([{state:'resumed',answer:{approved:true}}]);
  expect((await get(a,api+'/'+other)).json().status).toBe('cancelled');
});
it('serves the public guide, forwards tokens, streams uploads and stops through the real HTTP entry',async()=>{
  const {createApiGateway}=await import('../../apps/api-gateway/src/server.js');
  await app.listen(0,'127.0.0.1');
  const origin=await app.getUrl();
  const gateway=createApiGateway(origin);
  await new Promise<void>((ok,reject)=>gateway.once('error',reject).listen(0,'127.0.0.1',ok));
  try{
    const base='http://127.0.0.1:'+(gateway.address() as import('node:net').AddressInfo).port;
    const a=await owner(),headers={authorization:a.authorization,'Idempotency-Key':randomUUID()};
    const guide=await (await fetch(base+'/info')).json();
    const url=base+'/api/v1/orders';
    expect((await fetch(url,{method:'POST',headers:{authorization:'Bearer invalid','content-type':'application/json'},
      body:JSON.stringify(guide.example.body)})).status).toBe(401);
    const submit=()=>fetch(url,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(guide.example.body)});
    const r=await submit();
    expect(r.status).toBe(202);
    const {orderId}=await r.json();
    expect((await (await submit()).json()).orderId).toEqual(orderId);
    const state=await fetch(url+'/'+orderId,{headers});
    expect((await state.json()).status).toBe('running');
    await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",[orderId,{mode:'direct_answer',summary:'已完成'}]);
    await tick();
    const result=await fetch(url+'/'+orderId+'/result',{headers});
    expect((await result.json()).result.text).toBe('已完成');
    const form=new FormData();
    form.set('requirement','整理材料');
    form.set('file',new Blob(['content']),'doc.txt');
    const upload=await fetch(url,{method:'POST',headers:{authorization:a.authorization},body:form});
    expect(upload.status).toBe(202);
    const uploaded=await upload.json();
    expect(await db.query('SELECT sha256 FROM task_inputs WHERE task_id=$1',[uploaded.orderId])).toEqual([{sha256:hash('content')}]);
    const stopped=await fetch(url+'/'+uploaded.orderId+'/stop',{method:'POST',headers});
    expect((await stopped.json()).status).toBe('cancelled');
  }finally{gateway.close();}
});
