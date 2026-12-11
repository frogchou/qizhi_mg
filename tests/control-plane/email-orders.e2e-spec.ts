import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NestFactory} from '@nestjs/core';
import {FastifyAdapter,type NestFastifyApplication} from '@nestjs/platform-fastify';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {AppModule} from '../../apps/control-plane/src/app.module';
import {createControlPlaneDataSource} from '../../apps/control-plane/src/database/data-source';
import {EmailOrders,type EmailContext,type EmailTarget} from '../../apps/control-plane/src/email/orders';
import {taskDatasetScope} from '../../apps/control-plane/src/knowledge/task-dataset-scope';
import {TaskOrchestrationService} from '../../apps/control-plane/src/tasks/task-orchestration.service';
import {TaskSchedulerService} from '../../apps/control-plane/src/tasks/task-scheduler.service';
import {requiredTestDatabaseUrl} from './test-database';

const db=createControlPlaneDataSource(requiredTestDatabaseUrl());
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const admin='email-order-admin';
type Owner={id:string;bindingId:string;address:string;secret:string};
let app:NestFastifyApplication,root:string,orders:EmailOrders;
async function owner():Promise<Owner> {
  const id=randomUUID(),bindingId=randomUUID(),address=id+'@example.test',secret=randomUUID();
  await db.query("INSERT INTO console_tokens(id,role,name,secret_hash,dataset_ids) VALUES($1,'user','邮件用户',$2,$3)",
    [id,hash(secret),['mine']]);
  await db.query("INSERT INTO email_bindings(id,token_id,address,created_at) VALUES($1,$2,$3,now()-interval '1 minute')",
    [bindingId,id,address]);
  return {id,bindingId,address,secret};
}
function mail(o:Owner):EmailContext {
  const key=randomUUID();
  return {from:o.address,bindingId:o.bindingId,messageKey:key,receivedAt:new Date().toISOString(),messageId:'<'+key+'@example.test>'};
}
const attachment=(filename:string,content:string)=>({filename,contentType:'text/plain',content:Buffer.from(content)});
const fetch=(secret:string,url:string)=>app.inject({method:'GET',url,headers:{authorization:'Bearer '+secret}});
async function order(o:Owner) { return (await orders.create(mail(o),'资料整理','整理本次附件，写成报告。',[])).taskId; }
async function question(taskId:string,properties:Record<string,unknown>) {
  const planId=randomUUID(),nodeId=randomUUID(),id=randomUUID();
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[planId,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state) VALUES($1,$2,'clarify','awaiting_user_input')",[nodeId,planId]);
  await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
  await db.query(`INSERT INTO task_interactions(id,task_id,task_plan_id,task_node_id,plan_node_key,source,kind,title,prompt,response_schema,response_target,state)
    VALUES($1,$2,$3,$4,'clarify','control_plane','form','请补充资料','请给出交付要求',$5,'task.requirements','pending')`,
    [id,taskId,planId,nodeId,{type:'object',properties,required:Object.keys(properties),additionalProperties:false}]);
  return id;
}
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'email-orders-'));
  await db.initialize();await db.dropDatabase();await db.runMigrations();
  app=await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:hash(admin),
    nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},
    taskRuntime:{workspaceRoot:join(root,'work'),datasetIds:['mine','private'],ragflowBaseUrl:'',ragflowApiKey:''}}),
    new FastifyAdapter(),{logger:false});
  await app.init();
  vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
  vi.spyOn(app.get(TaskOrchestrationService),'enqueueRevision').mockImplementation(()=>undefined);
  // Resume the real waiting node and write its workspace snapshot without launching another worker.
  vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
  orders=app.get(EmailOrders);
});
afterAll(async()=>{await app?.close();if(db.isInitialized)await db.destroy();if(root)await rm(root,{recursive:true,force:true});});

it('freezes one private order and one attachment when two deliveries arrive together',async()=>{
  const o=await owner(),other=await owner(),c=mail(o),file=attachment('需求.txt','本单资料');
  const [first,retry]=await Promise.all([1,2].map(()=>orders.create(c,'生成产品演示视频','请使用附件中的素材。',[file])));
  expect(first.taskId).toEqual(retry.taskId);
  const {taskId}=first,base='/v1/tasks/'+taskId;
  const [t]=await db.query('SELECT source_system,acceptance_mode,goal,owner_token_id,transaction_id,workspace_path FROM tasks WHERE id=$1',[taskId]);
  expect(t.goal).toContain('生成产品演示视频');
  expect(t.goal).toContain('请使用附件中的素材。');
  expect(t).toMatchObject({source_system:'email',acceptance_mode:'human_review',owner_token_id:o.id,transaction_id:null,
    workspace_path:join(root,'work',taskId)});
  expect(await taskDatasetScope(db,taskId)).toEqual({ownerScoped:true,ids:['mine']});
  const files=await db.query('SELECT id,workspace_relative_path FROM task_inputs WHERE task_id=$1',[taskId]);
  expect(files).toHaveLength(1);
  expect(await readFile(join(t.workspace_path,files[0].workspace_relative_path),'utf8')).toBe('本单资料');
  for(const secret of [other.secret,admin]) {
    expect((await fetch(secret,base)).statusCode).toBe(404);
    expect((await fetch(secret,base+'/inputs/'+files[0].id+'/download')).statusCode).toBe(404);
    for(const path of ['/v1/tasks','/v1/factory/tasks','/v1/factory/quality','/v1/factory/monitor','/v1/factory/overview'])
      expect((await fetch(secret,path)).body).not.toContain(taskId);
  }
  expect((await fetch(o.secret,base+'/inputs/'+files[0].id+'/download')).body).toBe('本单资料');
  expect((await fetch(o.secret,'/v1/tasks')).json()).toContainEqual(expect.objectContaining({id:taskId,sourceSystem:'email'}));
  await db.query("UPDATE console_tokens SET dataset_ids=ARRAY['other'] WHERE id=$1",[o.id]);
  expect((await taskDatasetScope(db,taskId)).ids).toEqual([]);
  await expect(orders.create({...mail(o),receivedAt:'2001-01-01T00:00:00Z'},'旧来件','需求',[])).rejects.toThrow();
});

it('answers one current question with Chinese field labels, freezes files and resumes exactly once',async()=>{
  const o=await owner(),taskId=await order(o),interactionId=await question(taskId,{audience:{type:'string'},approved:{type:'boolean'},count:{type:'number'}});
  const notice=(await orders.project()).notices.find(n=>n.target.interactionId===interactionId)!;
  expect(notice.markdown).toContain('请给出交付要求');
  expect(notice.markdown).toContain('目标读者');
  const c=mail(o),body='目标读者：项目组\n是否同意：是\n数量：3';
  const files=[attachment('参考.txt','补充材料')];
  await Promise.all([orders.reply(c,notice.target,body,files),orders.reply(c,notice.target,body,files)]);
  const [answer]=await db.query("SELECT * FROM task_interaction_messages WHERE interaction_id=$1 AND role='user'",[interactionId]);
  expect(answer.structured_content).toEqual({audience:'项目组',approved:true,count:3});
  expect(answer.content).toBe(body);
  expect(answer.attachments).toEqual([expect.objectContaining({displayName:'参考.txt'})]);
  expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId])).toEqual([{state:'resumed'}]);
  expect(await orders.current(notice)).toBeNull();
  const stale=await orders.reply(mail(o),notice.target,'旧问题回复',[]);
  expect(stale).toMatchObject({taskId,notice:expect.any(String)});
  expect(await db.query('SELECT id FROM tasks WHERE owner_token_id=$1',[o.id])).toHaveLength(1);
});

it('accepts plain prose for a single question and keeps an unrelated thread reply from applying it',async()=>{
  const o=await owner(),taskId=await order(o),interactionId=await question(taskId,{answer:{type:'string'}});
  const target:EmailTarget={taskId,revision:0,kind:'question',interactionId};
  const old=await orders.reply(mail(o),{taskId,revision:0,kind:'task'},'这是旧确认邮件',[]);
  expect(old.notice).toEqual(expect.any(String));
  expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId])).toEqual([{state:'pending'}]);
  await orders.reply(mail(o),target,'请用中文分三节写给项目组。',[]);
  expect(await db.query('SELECT answer FROM task_interactions WHERE id=$1',[interactionId])).toEqual([{answer:{answer:'请用中文分三节写给项目组。'}}]);
});

it('revises then approves the matching delivery and only releases current files to the original binding',async()=>{
  const o=await owner(),taskId=await order(o);
  await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",[taskId,{mode:'direct_answer',summary:'初稿正文'}]);
  const first=(await orders.project()).notices.find(n=>n.target.taskId===taskId)!;
  expect(first).toMatchObject({deliveryMarkdown:'初稿正文',rootMessageId:expect.stringContaining('@'),target:{kind:'review',reviewId:null,revision:0}});
  const reply=mail(o);
  await Promise.all([1,2].map(()=>orders.reply(reply,first.target,'要求修改 增加案例',[attachment('案例.txt','示例')])));
  expect(await db.query('SELECT revision_number,message FROM task_revisions WHERE task_id=$1',[taskId])).toEqual([{revision_number:1,message:'增加案例'}]);
  expect(await orders.current(first)).toBeNull();
  const plan=randomUUID(),node=randomUUID(),attempt=randomUUID(),artifact=randomUUID(),bytes='交付内容',sha=hash(bytes);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
  await db.query("UPDATE task_revisions SET plan_version=1 WHERE task_id=$1",[taskId]);
  const nodeOutput={status:'succeeded',output:{answer:'修改后正文',deliveryArtifactPaths:['outputs/result.txt']},artifacts:[{path:'outputs/result.txt',sha256:sha}]};
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,output) VALUES($1,$2,'result','completed',$3)",[node,plan,nodeOutput]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state) VALUES($1,$2,$3,1,'test',now(),'completed')",[attempt,node,randomUUID()]);
  const path='artifacts/result.txt';
  await mkdir(join(root,'work',taskId,'artifacts'),{recursive:true});
  await writeFile(join(root,'work',taskId,path),bytes);
  await db.query(`INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes)
    VALUES($1,$2,$3,$4,1,'outputs/result.txt',$5,'结果.txt','text/plain',$6,$7)`,[artifact,taskId,node,attempt,path,sha,Buffer.byteLength(bytes)]);
  await db.query("UPDATE tasks SET state='awaiting_review',current_plan_version=1 WHERE id=$1",[taskId]);
  const current=(await orders.project()).notices.find(n=>n.target.taskId===taskId)!;
  expect(current.deliveryMarkdown).toBe('修改后正文');
  expect(current.files).toEqual([{id:artifact,filename:'结果.txt',size:Buffer.byteLength(bytes)}]);
  expect((await orders.file(current,artifact)).content.toString()).toBe(bytes);
  expect((await orders.file(current,artifact,{start:3,bytes:3})).content.toString()).toBe('付');
  await expect(orders.file(current,artifact,{start:10,bytes:9})).rejects.toThrow();
  await expect(orders.file({...current,bindingId:randomUUID()},artifact)).rejects.toThrow();
  const old=await orders.reply(mail(o),first.target,'通过',[]);
  expect(old.notice).toEqual(expect.any(String));
  await orders.reply(mail(o),current.target,'通过',[]);
  const accepted=(await orders.project()).notices.find(n=>n.target.taskId===taskId)!;
  expect(accepted).toMatchObject({key:'accepted:'+taskId+':1',deliveryMarkdown:'修改后正文',files:current.files});
  expect(await orders.current(current)).toBeNull();
  await db.query('DELETE FROM email_bindings WHERE id=$1',[o.bindingId]);
  await db.query('INSERT INTO email_bindings(token_id,address) VALUES($1,$2)',[o.id,o.address]);
  expect(await orders.current(accepted)).toBeNull();
  await expect(orders.file(accepted,artifact)).rejects.toThrow();
  await expect(orders.reply(mail(o),accepted.target,'收到',[])).rejects.toThrow();
});

it('stops scanning terminal orders after their notice is durably queued, while the queued notice stays readable',async()=>{
  const o=await owner();
  for(const state of ['accepted','failed','planning_failed','cancelled']){
    const taskId=await order(o);
    await db.query('UPDATE tasks SET state=$2 WHERE id=$1',[taskId,state]);
    const event=(await orders.project()).notices.find(n=>n.target.taskId===taskId)!;
    expect(event.key).toBe(state+':'+taskId+':0');
    await db.query(`INSERT INTO email_outbox(event_key,binding_id,to_address,message_id,kind,target,data)
      VALUES($1,$2,$3,$4,'notice',$5,$6)`,['fixture:'+randomUUID(),o.bindingId,o.address,randomUUID(),event.target,{noticeKey:event.key,part:0}]);
    expect((await orders.project()).notices.some(n=>n.target.taskId===taskId)).toBe(false);
    expect(await orders.current(event)).toEqual(event);
  }
});

it('requires the binding to have been valid at the time of a reply',async()=>{
  const o=await owner(),taskId=await order(o),interactionId=await question(taskId,{answer:{type:'string'}});
  const target:EmailTarget={taskId,interactionId,revision:0,kind:'question'};
  await db.query("UPDATE console_tokens SET expires_at=now()+interval '1 hour' WHERE id=$1",[o.id]);
  await expect(orders.reply({...mail(o),receivedAt:new Date(Date.now()+86_400_000).toISOString()},target,'过期后的回复',[])).rejects.toThrow();
  expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId])).toEqual([{state:'pending'}]);
});

it('recovers a submitted answer after a scheduler interruption and preserves multiline prose containing a field name',async()=>{
  const o=await owner(),taskId=await order(o),interactionId=await question(taskId,{answer:{type:'string'}});
  const target:EmailTarget={taskId,interactionId,revision:0,kind:'question'};
  const c=mail(o),text='先请分析下列接口。\nanswer: 这是接口名，请连同说明一起保留。',file=attachment('原文.txt','接口说明');
  const resume=vi.spyOn(app.get(TaskSchedulerService),'resumeInteraction').mockRejectedValueOnce(new Error('网络临时中断'));
  try {
    await expect(orders.reply(c,target,text,[file])).rejects.toThrow('网络临时中断');
    expect((await db.query('SELECT state FROM task_interactions WHERE id=$1',[interactionId]))[0].state).toBe('answered');
    await orders.reply(c,target,text,[file]);
  } finally {resume.mockRestore();}
  expect(await db.query('SELECT state,answer FROM task_interactions WHERE id=$1',[interactionId])).toEqual([{state:'resumed',answer:{answer:text}}]);
  expect(await db.query('SELECT id FROM task_inputs WHERE task_id=$1',[taskId])).toHaveLength(1);
});
