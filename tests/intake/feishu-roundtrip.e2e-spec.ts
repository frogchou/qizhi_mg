import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import multipart from '@fastify/multipart';
import { AppModule } from '../../apps/control-plane/src/app.module';
import { ConsoleTokens } from '../../apps/control-plane/src/config/console-tokens';
import { createControlPlaneDataSource } from '../../apps/control-plane/src/database/data-source';
import { TaskOrchestrationService } from '../../apps/control-plane/src/tasks/task-orchestration.service';
import { IntakeGateway } from '../../apps/intake-gateway/src/gateway';
import type { Actor, ChannelCard, FeishuTransport, IncomingMessage } from '../../apps/intake-gateway/src/ports';
import { requiredTestDatabaseUrl } from '../control-plane/test-database';

const databaseUrl = requiredTestDatabaseUrl();
const db = createControlPlaneDataSource(databaseUrl);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const account = {appId:'cli_' + randomUUID(), tenantKey:'enterprise-test'};
const li: Actor = {...account,chatId:'oc_project',chatType:'group',openId:'ou_li'};
const wang: Actor = {...li,openId:'ou_wang'};
const sent = new Map<string,ChannelCard>();
const incoming = new Map<string,IncomingMessage>();
const transport: FeishuTransport = {
  sendCard: async (_chat,card,uuid) => {const id = 'om_' + uuid; sent.set(id,card); return id;},
  updateCard: async (_chat,id,card) => {sent.set(id,card);},
  currentMessage: async src => incoming.get(src.messageId) ?? null,
  history: async () => ({events:[],complete:true}),
  reconcileSend: async () => null,
  readDocument: async () => null,
  async getResource() { throw Error('unexpected attachment'); },
  async sendFile() { throw Error('unexpected file'); },
};
let app: NestFastifyApplication, gateway: IntakeGateway, scratch: string;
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
  const m: IncomingMessage = {...who,kind:'message',occurredAt:new Date().toISOString(),eventId:randomUUID(),
    messageId:'om_'+randomUUID(),text,mentionsBot,attachments:[],documentUrls:[]};
  incoming.set(m.messageId,m);
  await gateway.receive(m);
  return m;
}
async function click(who:Actor,label:string) {
  const card = cardWith(label);
  expect(card).toBeDefined();
  const [messageId,body] = card!;
  await gateway.receive({...who,kind:'action',eventId:randomUUID(),occurredAt:new Date().toISOString(),messageId,
    actionRef:body.buttons!.find(b=>b.label===label)!.ref});
}
async function pair(who:Actor) {
  const owner = await app.get(ConsoleTokens).create({name:who.openId,role:'user',purpose:'fixture',enabled:true,expiresAt:null,datasetIds:[]});
  const issued = await consoleApi(owner.secret,'/pair',{});
  await message({...who,chatId:'oc_private_'+who.openId,chatType:'p2p'},issued.code);
  await settle(async ()=>(await consoleApi(owner.secret,'')).pending?.openId===who.openId);
  await consoleApi(owner.secret,'/confirm',{id:issued.id});
  return owner;
}

describe('飞书大厅与真实中台 HTTP 往返', () => {
  beforeAll(async () => {
    const secret = randomUUID();
    vi.stubEnv('MG_FEISHU_APP_ID',account.appId);
    vi.stubEnv('MG_FEISHU_TENANT_KEY',account.tenantKey);
    vi.stubEnv('MG_INTAKE_SERVICE_TOKEN_SHA256',sha(secret));
    scratch = await mkdtemp(join(tmpdir(),'qizhi-roundtrip-'));
    await db.initialize(); await db.dropDatabase(); await db.runMigrations();
    app = await NestFactory.create(AppModule.register({dataSource:db,adminTokenHash:sha('fixture-admin'),
      nodeManager:{requestSelfCheck:vi.fn(),syncReadyVersion:vi.fn()},taskRuntime:{workspaceRoot:scratch,ragflowBaseUrl:'',ragflowApiKey:'',datasetIds:[]}
    }),new FastifyAdapter(),{logger:false});
    await app.register(multipart);
    vi.spyOn(app.get(TaskOrchestrationService),'enqueue').mockImplementation(()=>undefined);
    await app.listen(0,'127.0.0.1');
    gateway = new IntakeGateway({...account,databaseUrl,controlPlaneUrl:await app.getUrl(),serviceToken:secret,pollIntervalMs:25},transport);
    await gateway.init(); await gateway.connected('available');
  },30_000);
  afterAll(async () => {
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
    await click(wang,'验收并交付到本群');
    await settle(()=>[...sent.values()].some(c=>c.title.includes('仅限发起人')));
    expect((await db.query('SELECT state FROM tasks WHERE id=$1',[task.id]))[0].state).toBe('awaiting_review');
    await click(li,'验收并交付到本群');
    await settle(async ()=>(await db.query('SELECT receipt_id FROM feishu_delivery_items WHERE task_id=$1 AND receipt_id IS NOT NULL',[task.id])).length>0);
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
});
