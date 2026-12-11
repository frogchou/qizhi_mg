import { TaskSchedulerService } from '../../apps/control-plane/src/tasks/task-scheduler.service';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir as makeDir, mkdtemp, rm, writeFile as writeFixture } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { ConsoleTokens } from '../../apps/control-plane/src/config/console-tokens';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { IntakeGateway } from '../../apps/intake-gateway/src/gateway';
import { bindEvents } from '../../apps/intake-gateway/src/main';
import { renderCard } from '../../apps/intake-gateway/src/feishu-events';
import type { Actor, ChannelCard, FeishuTransport, IncomingMessage } from '../../apps/intake-gateway/src/ports';
import { requiredTestDatabaseUrl } from '../control-plane/test-database';

const databaseUrl = requiredTestDatabaseUrl();
const db = createControlPlaneDataSource(databaseUrl);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const account = {appId:'cli_' + randomUUID(), tenantKey:'enterprise-test'};
const li: Actor = {...account,chatId:'oc_project',chatType:'group',openId:'ou_li'};
const wang: Actor = {...li,openId:'ou_wang'};
const privateOwner: Actor = {...li,chatType:'p2p',chatId:'oc_private_'+li.openId};
const sent = new Map<string,ChannelCard>();
const incoming = new Map<string,IncomingMessage>();
const rooms=new Map<string,string>();
const sharedFiles=new Map<string,{chatId:string;filename:string;bytes:string}>();
const transport: FeishuTransport = {
  sendCard: async (chat,card,uuid) => {const id = 'om_' + uuid; sent.set(id,card); rooms.set(id,chat.chatId); return id;},
  updateCard: async (_chat,id,card) => {sent.set(id,card);},
  currentMessage: async src => incoming.get(src.messageId) ?? null,
  history: async () => ({events:[],complete:true}),
  reconcileSend: async () => null,
  readDocument: async () => null,
  async getResource() { throw Error('unexpected attachment'); },
  async sendFile(chat,file,uuid,beforeSend) {
    const bytes:Uint8Array[]=[];
    for await (const part of file.body) bytes.push(part);
    await beforeSend?.();
    const id='file_'+uuid;
    sharedFiles.set(id,{chatId:chat.chatId,filename:file.filename,bytes:Buffer.concat(bytes).toString()});
    return id;
  },
};
let app: NestFastifyApplication, gateway: IntakeGateway, scratch: string;
let dispatcher: ReturnType<typeof bindEvents>;
const consoleApi = async (token:string, suffix:string, post?: object) => {
  const r = await app.inject({method:post ? 'POST':'GET',url:'/v1/me/feishu' + suffix,
    headers:{authorization:'Bearer '+token},...(post ? {payload:post}: {})});
  expect(r.statusCode,r.body).toBeLessThan(300);
  return r.json();
};
async function settle(check: () => Promise<boolean> | boolean) {
  for (let i=0;i<100;i++) {
    await gateway.runOnce();
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve,25));
  }
  throw new Error('未观察到预期的工单或投递状态：' + [...sent.values()].map(c=>c.title).join(' / '));
}
function cardWith(label:string) {
  return [...sent].find(([,c])=>c.buttons?.some(b=>b.label===label));
}
async function message(who:Actor,text:string,mentionsBot=false) {
  // Fixture messages follow the preceding DB commit, even when both occur in one millisecond.
  const [clock]=await db.query<{sentAt:Date}[]>(`SELECT date_trunc('milliseconds',clock_timestamp()) + interval '1 millisecond' AS "sentAt"`);
  const m: IncomingMessage = {...who,kind:'message',occurredAt:clock.sentAt.toISOString(),eventId:randomUUID(),
    messageId:'om_'+randomUUID(),text,mentionsBot,attachments:[],documentUrls:[]};
  incoming.set(m.messageId,m);
  await gateway.receive(m);
  return m;
}
async function click(who:Actor,label:string,answer?:string) {
  const card = cardWith(label);
  expect(card).toBeDefined();
  const [messageId,body] = card!;
  const response = await dispatcher.invoke({
    schema:'2.0',
    header:{event_type:'card.action.trigger',event_id:randomUUID(),create_time:`${Date.now()}123`,
      app_id:who.appId,tenant_key:who.tenantKey},
    event:{operator:{open_id:who.openId,tenant_key:who.tenantKey},context:{open_message_id:messageId,open_chat_id:who.chatId},
      action:{tag:'button',value:{ref:body.buttons!.find(b=>b.label===label)!.ref},
        ...(answer === undefined ? {} : {form_value:{answer}})}},
  }, {needCheck:false});
  expect(response).toMatchObject({toast:{type:'info'}});
}
async function pair(who:Actor) {
  const owner = await app.get(ConsoleTokens).create({name:who.openId,role:'user',purpose:'fixture',enabled:true,expiresAt:null,datasetIds:[]});
  const issued = await consoleApi(owner.secret,'/pair',{});
  await message({...who,chatId:'oc_private_'+who.openId,chatType:'p2p'},issued.code);
  await settle(async ()=>(await consoleApi(owner.secret,'')).pending?.openId===who.openId);
  await consoleApi(owner.secret,'/confirm',{id:issued.id});
  return owner;
}

async function openPrivateOrder(): Promise<string> {
  await pair(privateOwner);
  await message(privateOwner,'生成一份测试报告');
  await settle(()=>Boolean(cardWith('查进度')));
  const [task] = await db.query('SELECT id FROM tasks');
  return task.id;
}

async function pendingQuestion(taskId:string) {
  const plan=randomUUID(), node=randomUUID(), attempt=randomUUID(), interactionId=randomUUID(), file=randomUUID();
  const [task]=await db.query('SELECT workspace_path FROM tasks WHERE id=$1',[taskId]);
  const name='source-review.md', content='请核对这一次的拍摄对象', original='outputs/review-1/'+name;
  const storage='artifacts/nodes/'+node+'/revision-1/'+name;
  await makeDir(join(task.workspace_path,'artifacts','nodes',node,'revision-1'),{recursive:true});
  await writeFixture(join(task.workspace_path,storage),content);
  await db.query("INSERT INTO task_plans(id,task_id,version,plan,state) VALUES($1,$2,1,'{}','compiled')",[plan,taskId]);
  await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,node_type) VALUES($1,$2,'film','awaiting_user_input','agent_call')",[node,plan]);
  await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state,result) VALUES($1,$2,$1,1,'fixture-lease',now(),'yielded',$3::jsonb)",
    [attempt,node,{status:'needs_user_input',artifacts:[{path:original,sha256:sha(content)}]}]);
  await db.query("INSERT INTO task_artifacts(id,task_id,task_node_id,task_attempt_id,revision,original_path,storage_path,file_name,media_type,sha256,size_bytes) VALUES($1,$2,$3,$4,1,$5,$6,$7,'text/markdown',$8,$9)",
    [file,taskId,node,attempt,original,storage,name,sha(content),Buffer.byteLength(content)]);
  await db.query("INSERT INTO task_interactions(id,task_id,task_plan_id,task_node_id,requested_by_attempt_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state) VALUES($1,$2,$3,$4,$5,'film','agent','clarification','核对拍摄对象','请在「交付成果」查看本轮待确认文件（1 份）。\n\n请说明拍摄地点和可采用的资料。','answer',$6,'pending')",
    [interactionId,taskId,plan,node,attempt,{type:'object',required:['answer'],properties:{answer:{type:'string',minLength:1,maxLength:4000}},additionalProperties:false}]);
  await db.query("UPDATE tasks SET state='awaiting_user_input',current_plan_version=1 WHERE id=$1",[taskId]);
  return interactionId;
}

async function submitNative(who:Actor,id:string,card:ChannelCard,answer:string) {
  type Component={tag:string;name?:string;elements?:Component[];behaviors?:{value:{ref:string}}[]};
  const elements=renderCard(card).body.elements as Component[];
  const form=elements.find(c=>c.tag==='form')!;
  const widget=form.elements!.find(c=>c.tag==='input')!,button=form.elements!.find(c=>c.tag==='button')!;
  const header={event_type:'card.action.trigger',event_id:randomUUID(),create_time:String(Date.now()*1000),app_id:who.appId,tenant_key:who.tenantKey};
  const callback={schema:'2.0',header,event:{operator:{open_id:who.openId,tenant_key:who.tenantKey},context:{open_message_id:id,open_chat_id:who.chatId},
    action:{tag:'button',value:button.behaviors![0].value,form_value:{[widget.name!]:answer}}}};
  for(let i=0;i<2;i++) await dispatcher.invoke(callback,{needCheck:false});
}

describe('飞书大厅与真实中台 HTTP 往返', () => {
  beforeEach(async () => {
    sent.clear(); incoming.clear(); rooms.clear(); sharedFiles.clear();
    const secret = randomUUID();
    vi.stubEnv('MG_FEISHU_APP_ID',account.appId);
    vi.stubEnv('MG_FEISHU_TENANT_KEY',account.tenantKey);
    vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',sha(secret));
    scratch = await mkdtemp(join(tmpdir(),'qizhi-roundtrip-'));
    await db.initialize(); await db.dropDatabase();
    await db.query('DROP SCHEMA IF EXISTS intake_gateway CASCADE');
    await db.runMigrations();
    app = await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:sha('fixture-admin'),
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:scratch,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}
    }),new FastifyAdapter(),{logger:false});
    await app.register(multipart);
    vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
    await app.listen(0,'127.0.0.1');
    gateway = new IntakeGateway({...account,databaseUrl,controlPlaneUrl:await app.getUrl(),serviceToken:secret,pollIntervalMs:25},transport);
    dispatcher = bindEvents(gateway,{...account,botOpenId:'ou_bot'},()=>{});
    await gateway.init(); await gateway.connected('available');
  },30_000);
  afterEach(async () => {
    if (gateway) await gateway.stop();
    if (app) await app.close();
    if (db.isInitialized) await db.destroy();
    if (scratch) await rm(scratch,{recursive:true,force:true});
    vi.unstubAllEnvs();
  });
  it('拒绝未绑定开单，确认群候选，本人验收后发布送达回执，另一人仍只有自己的单',async()=>{
    await message(wang,'做一份周报',true);
    await settle(()=>[...sent.values()].some(c=>c.lines.some(l=>l.includes('本次未创建工单'))));
    expect(await db.query('SELECT id FROM tasks')).toHaveLength(0);
    const owner = await pair(li);
    await message(wang,'交付日期改到周五');
    const demand = await message(li,'整理季度总结',true);
    await settle(()=>Boolean(cardWith('选取 1')));
    await click(li,'选取 1');
    await settle(()=>Boolean(cardWith('已选 1')));
    await click(li,'采用所选并开单');
    await gateway.receive(demand);
    await settle(async ()=>(await db.query('SELECT id FROM tasks')).length===1);
    const [task] = await db.query('SELECT id,owner_token_id,transaction_id FROM tasks');
    expect(task.owner_token_id).toBe(owner.token.id);
    expect(task.transaction_id).toBeTruthy();
    // Execution workers are outside this fixture. Feed their completed answer to the real acceptance path.
    await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",
      [task.id,JSON.stringify({mode:'direct_answer',summary:'季度总结定稿'})]);
    await settle(()=>Boolean(cardWith('验收并交付到本群')));
    const [reviewMessage,reviewCard]=cardWith('验收并交付到本群')!;
    expect(reviewCard.lines).toContain('季度总结定稿');
    await click(wang,'验收并交付到本群');
    await settle(()=>[...sent.values()].some(c=>c.title.includes('仅限发起人')));
    expect((await db.query('SELECT state FROM tasks WHERE id=$1',[task.id]))[0].state).toBe('awaiting_review');
    await click(li,'验收并交付到本群');
    await settle(async ()=>(await db.query('SELECT receipt_id FROM feishu_delivery_items WHERE task_id=$1 AND receipt_id IS NOT NULL',[task.id])).length>0);
    expect(sent.get(reviewMessage)).toMatchObject({title:'工单已验收',lines:expect.arrayContaining(['季度总结定稿'])});
    expect(sent.get(reviewMessage)?.buttons?.length ?? 0).toBe(0);
    expect([...sent.values()].filter(c=>c.lines.includes('季度总结定稿'))).toHaveLength(1);
    expect(await db.query('SELECT receipt_id FROM feishu_delivery_items WHERE task_id=$1',[task.id])).toEqual([{receipt_id:reviewMessage}]);
    const second = await pair(wang);
    await message(wang,'按本群定稿制作简报',true);
    await settle(async ()=>(await db.query('SELECT id FROM tasks WHERE owner_token_id=$1',[second.token.id])).length===1);
    const list = await app.inject({method:'GET',url:'/v1/tasks',headers:{authorization:'Bearer '+second.secret}});
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0]).toMatchObject({transactionId:task.transaction_id});
    expect(list.json()[0].id).not.toBe(task.id);
    const other = await app.inject({method:'GET',url:'/v1/tasks/'+task.id,headers:{authorization:'Bearer '+second.secret}});
    expect(other.statusCode).toBe(404);
    expect(await db.query('SELECT memory_id FROM feishu_task_memory WHERE task_id=$1',[list.json()[0].id])).not.toHaveLength(0);
  },40_000);

  it('把现有待补消息更新为原生输入框，只投递本轮文件，提交后恢复一次',async()=>{
    const taskId=await openPrivateOrder();
    const question=await pendingQuestion(taskId);
    const oldId='om_existing_question',anchor='interaction/'+taskId+'/'+question;
    const old={title:'工单待补充',lines:['旧卡只有说明']};
    sent.set(oldId,old);rooms.set(oldId,privateOwner.chatId);
    await gateway.store.link(privateOwner,oldId,{taskId,interactionId:question},anchor);
    await settle(()=>sent.get(oldId)!==old);
    const card=sent.get(oldId)!;
    expect(renderCard(card).body.elements).toContainEqual(expect.objectContaining({tag:'form'}));
    expect(card.lines.join('')).not.toContain('JSON');
    expect(card.lines.join('')).not.toContain('请在「交付成果」');
    expect(card.lines.join('')).toContain('请说明拍摄地点和可采用的资料。');
    await settle(()=>sharedFiles.size===1);
    expect([...sharedFiles.values()]).toEqual([{chatId:privateOwner.chatId,filename:'source-review.md',bytes:'请核对这一次的拍摄对象'}]);
    vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
    await submitNative(privateOwner,oldId,card,'拍摄步行街，只采用我上传的资料');
    await settle(async()=>Boolean((await db.query("SELECT 1 FROM task_interactions WHERE id=$1 AND state='resumed'",[question])).length));
    expect(await db.query("SELECT answer FROM task_interactions WHERE id=$1",[question])).toEqual([{answer:{answer:'拍摄步行街，只采用我上传的资料'}}]);
    expect(await db.query("SELECT 1 FROM task_interaction_messages WHERE interaction_id=$1 AND role='user'",[question])).toHaveLength(1);
  },40_000);

  it('已超过飞书更新时限的待补卡只补发一次，原卡的按钮失效',async()=>{
    const taskId=await openPrivateOrder(),question=await pendingQuestion(taskId),anchor='interaction/'+taskId+'/'+question;
    const expired='om_expired';
    await gateway.store.link(privateOwner,expired,{taskId,interactionId:question},anchor);
    const oldRef=await gateway.store.button(privateOwner,anchor,{kind:'progress',taskId});
    const patch=vi.spyOn(transport,'updateCard').mockImplementation(async(_actor,id,card)=>{
      if(id===expired) throw Object.assign(new Error('edit window closed'),{response:{data:{code:230031}}});
      sent.set(id,card);
    });
    try {
      await settle(async()=>{const id=await gateway.store.byAnchor(privateOwner,anchor);return Boolean(id&&id!==expired);});
      const replacement=await gateway.store.byAnchor(privateOwner,anchor);
      for(let i=0;i<3;i++)await gateway.runOnce();
      expect(await gateway.store.byAnchor(privateOwner,anchor)).toBe(replacement);
      expect(await gateway.store.action({...privateOwner,kind:'action',actionRef:oldRef,messageId:expired,eventId:randomUUID(),occurredAt:new Date().toISOString()})).toBeUndefined();
      expect([...sent.values()].filter(c=>c.forms?.length)).toHaveLength(1);
    } finally {patch.mockRestore();}
  },40_000);

  it('两个节点同时等用户回答，先恢复一项后仍能在原卡完成另一项',async()=>{
    const taskId=await openPrivateOrder(), first=await pendingQuestion(taskId), second=randomUUID(), node=randomUUID(),attempt=randomUUID();
    const [{plan}]=await db.query('SELECT task_plan_id AS plan FROM task_interactions WHERE id=$1',[first]);
    await db.query("INSERT INTO task_nodes(id,plan_id,node_key,state,node_type) VALUES($1,$2,'sound','awaiting_user_input','agent_call')",[node,plan]);
    await db.query("INSERT INTO task_attempts(id,task_node_id,instance_id,attempt_number,lease_token,lease_expires_at,state,result) VALUES($1,$2,$1,1,'second-lease',now(),'yielded',$3::jsonb)",[attempt,node,{status:'needs_user_input'}]);
    await db.query(`INSERT INTO task_interactions(id,task_id,task_plan_id,task_node_id,requested_by_attempt_id,plan_node_key,source,kind,title,prompt,response_target,response_schema,state)
      SELECT $1,task_id,task_plan_id,$2,$3,'sound',source,kind,'核对配音','请描述配音要求',response_target,response_schema,'pending' FROM task_interactions WHERE id=$4`,[second,node,attempt,first]);
    const anchor=(id:string)=>gateway.store.byAnchor(privateOwner,'interaction/'+taskId+'/'+id);
    await settle(async()=>!!(await anchor(first)) && !!(await anchor(second)));
    const [a,b]=await Promise.all([anchor(first),anchor(second)]);
    vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
    await submitNative(privateOwner,a!,sent.get(a!)!,'先确认拍摄对象');
    await settle(async()=>!!(await db.query("SELECT 1 FROM task_interactions WHERE id=$1 AND state='resumed'",[first])).length);
    expect(await db.query('SELECT state FROM tasks WHERE id=$1',[taskId])).toEqual([{state:'planned'}]);
    await submitNative(privateOwner,b!,sent.get(b!)!,'采用普通话配音');
    await settle(async()=>!!(await db.query("SELECT 1 FROM task_interactions WHERE id=$1 AND state='resumed'",[second])).length);
    expect(await db.query("SELECT 1 FROM task_interaction_messages WHERE interaction_id IN ($1,$2) AND role='user'",[first,second])).toHaveLength(2);
  },40_000);

  it('已结束的卡片在飞书已删除时清理按钮和投递，不再重试',async()=>{
    const taskId=await openPrivateOrder(),question=await pendingQuestion(taskId),anchor='interaction/'+taskId+'/'+question;
    await settle(async()=>!!(await gateway.store.byAnchor(privateOwner,anchor)));
    const original=(await gateway.store.byAnchor(privateOwner,anchor))!;
    let attempts=0;
    const patch=vi.spyOn(transport,'updateCard').mockImplementation(async(_chat,id,card)=>{
      if (id===original) {
        attempts++;
        throw Object.assign(new Error('deleted'),{response:{data:{code:230110}}});
      }
      sent.set(id,card);
    });
    try {
      await db.query("UPDATE tasks SET state='cancelled' WHERE id=$1",[taskId]);
      await settle(async()=>!(await gateway.store.byAnchor(privateOwner,anchor)));
      await gateway.runOnce();
      expect(attempts).toBe(1);
      expect((await gateway.store.byMessage(privateOwner,[original]))?.target).toMatchObject({taskId,interactionId:question,closed:true});
      expect(await gateway.store.rows("SELECT 1 FROM intake_gateway.outbox WHERE state='pending' AND payload->>'anchor'=$1",[anchor])).toHaveLength(0);
    } finally {patch.mockRestore();}
  },40_000);

  it('群里补资料，原发起人在机器人单聊读取私有核对文件并作答',async()=>{
    await pair(li);await message(li,'做一个演示视频',true);await settle(()=>Boolean(cardWith('查进度')));
    const [{id:taskId}]=await db.query('SELECT id FROM tasks');
    const question=await pendingQuestion(taskId);
    await settle(()=>Boolean(cardWith('私下填写')));
    const groupCard=cardWith('私下填写')!;
    expect(JSON.stringify(groupCard[1])).not.toMatch(/source-review|核对拍摄对象|拍摄地点/);
    await click(wang,'私下填写');
    await settle(()=>[...sent.values()].some(c=>c.title.includes('仅限发起人')));
    expect(sharedFiles.size).toBe(0);
    const material:IncomingMessage={...wang,kind:'message',text:'公开参考链接 https://example.org/street',attachments:[],documentUrls:[],mentionsBot:false,
      occurredAt:new Date().toISOString(),eventId:randomUUID(),messageId:'om_'+randomUUID(),parentId:groupCard[0]};
    incoming.set(material.messageId,material);await gateway.receive(material);
    await settle(async()=>Boolean((await db.query('SELECT 1 FROM feishu_materials WHERE interaction_id=$1 AND message_id=$2',[question,material.messageId])).length));
    expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[question])).toEqual([{state:'pending'}]);
    await click(li,'私下填写');
    const personal=()=>[...sent].find(([msg,card])=>rooms.get(msg)===privateOwner.chatId && renderCard(card).body.elements.some(e=>e.tag==='form'));
    await settle(()=>Boolean(personal())&&sharedFiles.size===1);
    expect([...sharedFiles.values()][0]).toMatchObject({chatId:privateOwner.chatId,filename:'source-review.md'});
    const [id,card]=personal()!;
    const filename='私聊补充说明.txt',bytes=Buffer.from('仅为本单补交的参考资料');
    const attachment:IncomingMessage={...privateOwner,kind:'message',messageId:'om_'+randomUUID(),eventId:randomUUID(),
      occurredAt:new Date().toISOString(),text:'',mentionsBot:false,parentId:id,documentUrls:[],attachments:[{kind:'file',key:'private-file',filename}]};
    const resource=vi.spyOn(transport,'getResource').mockResolvedValueOnce({filename,mimeType:'text/plain',size:bytes.length,body:Readable.from([bytes])});
    try {
      incoming.set(attachment.messageId,attachment);await gateway.receive(attachment);
      await settle(async()=>Boolean((await db.query(`SELECT 1 FROM feishu_materials m JOIN task_inputs f ON f.id=ANY(m.input_ids)
        WHERE m.interaction_id=$1 AND m.message_id=$2 AND m.actor_open_id=$3 AND m.private_contribution AND f.task_id=$4 AND f.sha256=$5`,
        [question,attachment.messageId,privateOwner.openId,taskId,createHash('sha256').update(bytes).digest('hex')])).length));
      expect(await db.query('SELECT state FROM task_interactions WHERE id=$1',[question])).toEqual([{state:'pending'}]);
      expect(await db.query('SELECT 1 FROM feishu_group_memory WHERE source_message_id=$1',[attachment.messageId])).toHaveLength(0);
    } finally {resource.mockRestore();}
    vi.spyOn(app.get(TaskSchedulerService),'advance').mockResolvedValue(undefined);
    await submitNative(privateOwner,id,card,'仅在本单使用资料甲');
    await settle(async()=>Boolean((await db.query("SELECT 1 FROM task_interactions WHERE id=$1 AND state='resumed'",[question])).length));
    expect(await db.query("SELECT 1 FROM feishu_group_memory WHERE summary LIKE '%资料甲%'")).toHaveLength(0);
    expect([...sent].filter(([msg])=>rooms.get(msg)===li.chatId).map(([,c])=>JSON.stringify(c)).join('')).not.toMatch(/source-review|仅在本单使用资料甲|私聊补充说明/);
  },40_000);

  it('单聊点击原卡片的查进度会收到该工单的进度', async () => {
    const taskId = await openPrivateOrder();
    await click(privateOwner,'查进度');
    await settle(()=>[...sent.values()].some(card=>card.title==='工单进度' && card.lines.some(line=>line.includes(taskId))));
  },40_000);

  it.each([privateOwner,li])('$chatType 工单主卡带停止确认，只有发起人能停止', async who => {
    await pair(who);
    await message(who,'生成测试报告',who.chatType==='group');
    await settle(()=>Boolean(cardWith('查进度')));
    const [task] = await db.query('SELECT id FROM tasks');
    const original = cardWith('查进度')![1];
    expect(renderCard(original).body.elements).toContainEqual(expect.objectContaining({
      type:'danger',text:{tag:'plain_text',content:'停止工单'},
      confirm:{title:{tag:'plain_text',content:'确认停止工单？'},text:{tag:'plain_text',content:expect.stringContaining(task.id)}},
    }));
    if (who.chatType==='group') {
      await click(wang,'停止工单');
      await settle(()=>[...sent.values()].some(card=>card.title==='此操作仅限发起人'));
      expect(await db.query('SELECT state FROM tasks WHERE id=$1',[task.id])).toEqual([{state:'planning'}]);
      await db.query("UPDATE tasks SET state='awaiting_review' WHERE id=$1",[task.id]);
      await settle(()=>Boolean(cardWith('查进度')?.[1].lines.some(line=>line.includes('待验收'))));
    }
    await click(who,'停止工单');
    await click(who,'停止工单');
    await settle(()=>Boolean(cardWith('查进度')?.[1].lines.some(line=>line.includes('已停止'))));
    expect(await db.query('SELECT state FROM tasks WHERE id=$1',[task.id])).toEqual([{state:'cancelled'}]);
    expect(cardWith('停止工单')).toBeUndefined();
    expect(await db.query("SELECT 1 FROM task_activity_events WHERE task_id=$1 AND kind='task_cancelled'",[task.id])).toHaveLength(1);
  },40_000);

  it('单聊发起人在验收表单点验收并接收会生成交付回执', async () => {
    const taskId = await openPrivateOrder();
    const summary = '本版清单\n\n| 智能体 | 用途 |\n| --- | --- |\n| 定格动画制作 | 生成短片 |';
    await db.query("UPDATE tasks SET state='awaiting_review',planner_summary=$2 WHERE id=$1",
      [taskId,JSON.stringify({mode:'direct_answer',summary})]);
    await settle(()=>Boolean(cardWith('验收并接收')));
    const [reviewMessage,card]=cardWith('验收并接收')!;
    expect(renderCard(card).body.elements).toContainEqual({tag:'markdown',content:summary});
    await click(privateOwner,'验收并接收','通过');
    await settle(async ()=>(await db.query('SELECT 1 FROM feishu_delivery_items WHERE task_id=$1 AND receipt_id IS NOT NULL',[taskId])).length>0);
    expect(await db.query('SELECT state FROM tasks WHERE id=$1',[taskId])).toEqual([{state:'accepted'}]);
    expect(await db.query('SELECT 1 FROM feishu_review_decisions WHERE task_id=$1',[taskId])).toHaveLength(1);
    const delivered=sent.get(reviewMessage)!;
    expect(delivered.title).toBe('工单已验收');
    expect([...sent.values()].filter(c=>c.lines.includes(summary))).toHaveLength(1);
    expect(renderCard(delivered).body.elements).toContainEqual({tag:'markdown',content:summary});
  },40_000);
});
