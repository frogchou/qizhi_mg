import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChannelApiError, type ChannelApi, type CreateCommand, type MaterialCommand, type TaskResult, type TaskStatus } from './control-plane.js';
import { IntakeGateway } from './gateway.js';
import type { Actor, BinaryResource, ChannelCard, Conversation, FeishuTransport, GatewayOptions, IncomingEvent, IncomingMessage } from './ports.js';
import { FeishuResourceError } from './ports.js';
import { actorOf, digest, draftAnchor, interactionAnchor, roomKey } from './store.js';
import { datasetScope } from './workflow.js';
import { requiredTestDatabaseUrl } from '../../../tests/control-plane/test-database.js';

const databaseUrl = requiredTestDatabaseUrl();
const now = () => new Date().toISOString();
const bytes = (filename: string, value: string): BinaryResource => ({ filename, mimeType: 'text/plain', body: Readable.from([Buffer.from(value)]) });

class Fixture {
  readonly options: GatewayOptions = { databaseUrl, appId: 'app-' + randomUUID(), tenantKey: 'tenant-test', serviceToken: 'fixture',
    controlPlaneUrl: 'http://invalid.test', pollIntervalMs: 60_000 };
  readonly bindings = new Map([['alice', 'alice-binding'], ['bob', 'bob-binding']]);
  readonly boundAt = new Map<string, string>();
  readonly commands = new Map<string, TaskResult>();
  readonly creates: {actor: Actor; command: CreateCommand}[] = [];
  readonly owners = new Map<string, Actor>();
  readonly statuses = new Map<string, TaskStatus>();
  readonly contents = new Map<string, IncomingMessage>();
  readonly cards = new Map<string, ChannelCard>();
  readonly cardUpdates: string[] = [];
  readonly fileSends = new Map<string, string>();
  readonly sent = new Map<string, string>();
  readonly uploads = new Map<string, { key: string; actor: Actor; name: string; text: string; target: string }>();
  readonly parts: {actor: Actor; command: MaterialCommand}[] = [];
  readonly receipts = new Map<string, string>();
  readonly actions: string[] = [];
  readonly retracted: string[] = [];
  readonly pairs: string[] = [];
  readonly groups = new Map<string, boolean>();
  readonly history: IncomingMessage[] = [];
  readonly historyRoots: string[][] = [];
  historyComplete = false;
  readonly unverifiable = new Set<string>();
  lostCreation = false;
  failBeforeCreate = false;
  lostSend = '';
  lostReceipt = false;
  proveSend = true;
  beforeFile?: () => void | Promise<void>;
  counter = 0;
  gateway: IntakeGateway;
  readonly api: ChannelApi = {
    identity: async (a, occurredAt) => ({ bound: this.bindings.has(a.openId) && (!occurredAt || !this.boundAt.has(a.openId) ||
      Date.parse(occurredAt) >= Date.parse(this.boundAt.get(a.openId)!)), bindingId: this.bindings.get(a.openId) }),
    bind: async (_a, hash) => { this.pairs.push(hash); },
    group: async (a, type) => {
      if (type === 'leave') this.groups.set(a.chatId, false);
      if (!this.groups.has(a.chatId) || type === 'join') this.groups.set(a.chatId, true);
      return !!this.groups.get(a.chatId);
    },
    result: async (_a, k) => this.commands.get(k) || null,
    create: async (actor, command) => {
      if (this.bindings.get(actor.openId) !== command.bindingId) throw new ChannelApiError(403);
      if (this.failBeforeCreate) { this.failBeforeCreate=false; throw new Error('fixture failed before commit'); }
      const old = this.commands.get(command.operationKey);
      if (old) return old;
      this.creates.push({ actor, command: structuredClone(command) });
      const taskId = this.options.appId + '-task-' + this.creates.length;
      const result = { taskId, state: 'received' };
      this.commands.set(command.operationKey, result);
      this.owners.set(taskId, actor);
      this.statuses.set(taskId, { ...result, revision: 0, reviewId: null, interactions: [], deliveries: [] });
      if (this.lostCreation) { this.lostCreation = false; throw new Error('fixture lost create response'); }
      return result;
    },
    status: async (actor, id, forDelivery) => {
      const owner = this.owners.get(id);
      if (!owner || roomKey(actor) !== roomKey(owner)) throw new ChannelApiError(404);
      if (actor.chatType === 'group' && this.groups.get(actor.chatId) === false) throw new ChannelApiError(403);
      if ((forDelivery || actor.chatType === 'p2p') && (actor.openId !== owner.openId || !this.bindings.has(actor.openId))) throw new ChannelApiError(403);
      const status = structuredClone(this.statuses.get(id)!);
      if (forDelivery) status.deliveries = status.deliveries.filter(d => !this.receipts.has(d.id));
      return status;
    },
    question: async (actor,id,interactionId,revision) => {
      const s=await this.api.status(actor,id);
      const interaction=s.interactions.find(q=>q.id===interactionId);
      if (!['awaiting_user_input','planned','running'].includes(s.state) || s.revision!==revision || !interaction) throw new ChannelApiError(409);
      return {interaction};
    },
    stop: async (actor, id, revision) => {
      const status = await this.api.status(actor, id, true);
      if (status.revision !== revision || status.state === 'accepted') throw new ChannelApiError(409);
      this.statuses.get(id)!.state = 'cancelled';
      return {state:'cancelled'};
    },
    material: async (actor, command) => {
      this.parts.push({ actor, command });
      const status = this.statuses.get(command.taskId)!;
      status.interactions = status.interactions.filter(i => i.id !== command.interactionId);
      return { complete: true };
    },
    review: async (actor, command) => {
      const status = await this.api.status(actor, command.taskId, true);
      if (status.revision !== command.revision || status.reviewId !== command.reviewId || status.state !== 'awaiting_review') throw new ChannelApiError(409);
      this.actions.push(command.decision);
      const t = this.statuses.get(command.taskId)!;
      t.state = command.decision === 'accept' ? 'accepted' : 'planning';
      if (command.decision==='revise') t.reviewId = null;
    },
    upload: async (actor, target, key, file) => {
      const chunks: Buffer[] = [];
      for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
      this.uploads.set(key, { key, target, actor, text: Buffer.concat(chunks).toString(), name: file.filename });
      return key;
    },
    file: async (_a, _id, _rev, d) => bytes(d.filename!, 'delivery-' + d.id),
    receipt: async (_a, _id, _rev, d, m) => {
      if (this.lostReceipt) { this.lostReceipt = false; throw new Error('fixture rejected receipt'); }
      this.receipts.set(d,m);
    },
    retract: async (_a, id) => { this.retracted.push(id); },
    heartbeat: async () => {},
    listActive: async () => ({ items: [...this.owners].map(([taskId, owner]) => ({taskId,...owner})) }),
  };
  readonly transport: FeishuTransport = {
    sendCard: async (_c, card, uuid) => {
      const id = this.sent.get(uuid) || 'out-' + ++this.counter;
      this.sent.set(uuid, id); this.cards.set(id, structuredClone(card)); return id;
    },
    updateCard: async (_c, id, card) => { this.cardUpdates.push(id); this.cards.set(id, structuredClone(card)); },
    sendFile: async (_c, file, uuid, beforeSend) => {
      await this.beforeFile?.(); await beforeSend?.();
      const id = this.sent.get(uuid) || 'out-' + ++this.counter;
      this.sent.set(uuid,id);
      const chunks: Buffer[] = [];
      for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
      this.fileSends.set(id, Buffer.concat(chunks).toString());
      if (file.filename === this.lostSend) { this.lostSend = ''; throw new Error('fixture lost Feishu reply'); }
      return id;
    },
    getResource: async (_m, a) => bytes(a.filename, 'source-' + a.key),
    currentMessage: async m => {
      if (this.unverifiable.has(m.messageId)) throw new FeishuResourceError('unavailable');
      return this.contents.get(m.messageId) || null;
    },
    readDocument: async (_c, url) => url.includes('allowed') ? { title:'工作文档',text:'document contents' } : null,
    history: async (_c,_since,_until,roots) => {
      this.historyRoots.push(roots || []);
      return {events:this.history,complete:this.historyComplete};
    },
    reconcileSend: async (_c, uuid) => this.proveSend ? this.sent.get(uuid) || null : null,
  };
  constructor() { this.gateway = new IntakeGateway(this.options,this.transport,this.api); }
  async start() { await this.gateway.init(); await this.gateway.connected('available'); }
  async restart() { await this.gateway.stop(); this.gateway = new IntakeGateway(this.options,this.transport,this.api); await this.start(); }
  async drain(rounds=4) { for (let i=0;i<rounds;i++) await this.gateway.runOnce(); }
  message(openId: string, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
    const messageId = 'msg-' + ++this.counter;
    return { kind:'message',appId:this.options.appId,tenantKey:this.options.tenantKey,chatType:'group',chatId:'group-a',
      openId,text,eventId:'event-' + messageId,messageId,occurredAt:now(),attachments:[],documentUrls:[],mentionsBot:false,...extra };
  }
  async send(m: IncomingMessage) { this.contents.set(m.messageId,m); await this.gateway.receive(m); }
  async click(actor: Actor, messageId: string, label: string, extra: Partial<Extract<IncomingEvent,{kind:'action'}>> = {}) {
    const ref = this.cards.get(messageId)?.buttons?.find(b => b.label === label)?.ref;
    expect(ref).toBeTruthy();
    await this.gateway.receive({ ...actorOf(actor), kind:'action',actionRef:ref!,messageId,eventId:'click-' + ++this.counter,occurredAt:now(),...extra });
  }
  async submit(actor: Actor, messageId: string, form: NonNullable<ChannelCard['forms']>[number], values: Record<string, unknown>) {
    await this.gateway.receive({ ...actorOf(actor), kind:'action',actionRef:form.button.ref,messageId,
      eventId:'submit-' + ++this.counter,occurredAt:now(),formValues:values });
    await this.drain();
  }
  async poll() {
    await this.gateway.store.rows('UPDATE intake_gateway.tasks SET poll_at=now() WHERE account=$1',[this.gateway.store.account]);
    await this.drain();
  }
  async card(actor: Actor, anchor: string) {
    const id = await this.gateway.store.byAnchor(actor,anchor);
    expect(id, anchor).toBeTruthy(); return id!;
  }
  cardNamed(title: string) {
    const found = [...this.cards].reverse().find(([,c]) => c.title === title);
    expect(found, title).toBeTruthy(); return found!;
  }
}

it('distinguishes the account default, an explicit selection and malformed dataset directives',()=>{
  expect(datasetScope('查询知识库，介绍湾里庙')).toBeUndefined();
  expect(datasetScope('介绍湾里庙\n知识库 ID：one, source:two')).toEqual(['one','source:two']);
  expect(datasetScope('介绍湾里庙\n知识库 ID：无')).toEqual([]);
  expect(datasetScope('介绍湾里庙\n知识库 ID：')).toBeNull();
  expect(datasetScope('介绍湾里庙\n知识库 ID：/incorrect')).toBeNull();
});

describe('Feishu durable intake with a dedicated PostgreSQL database', () => {
  let f: Fixture;
  beforeEach(async () => { f = new Fixture(); await f.start(); });
  afterEach(async () => { await f.gateway.stop(); });

  it('stores pairing digests and permanently rejects duplicate requests from an unbound person', async () => {
    const m = f.message('guest','需要周报',{mentionsBot:true});
    await Promise.all([f.send(m),f.send({...m,eventId:'duplicate-envelope'})]);
    await f.drain();
    expect(f.cardNamed('请先绑定飞书')[1].lines[0]).toContain('本次未创建工单');
    const countDrafts = () => f.gateway.store.rows('SELECT id FROM intake_gateway.drafts WHERE scope=$1',[roomKey(m)]);
    expect(await countDrafts()).toHaveLength(0);
    f.bindings.set('guest','new-binding');
    await f.send(m); await f.drain();
    expect(f.creates).toHaveLength(0);
    await f.send({...m,chatId:'different-group',eventId:'another-delivery'}); await f.drain();
    expect(f.creates).toHaveLength(0); expect(await f.gateway.conversation('different-group')).toBeNull();
    const pair = f.message('guest','QZ-123456ABCDEF',{chatId:'dm',chatType:'p2p'});
    await f.send(pair);
    const [record] = await f.gateway.store.rows('SELECT payload FROM intake_gateway.inbox WHERE account=$1 AND finished_at IS NULL',[f.gateway.store.account]);
    expect(JSON.stringify(record)).not.toContain('123456ABCDEF');
    await f.drain();
    expect(f.pairs[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(f.cardNamed('已提交配对')[1].lines.join(' ')).toContain('飞书用户 ID：guest');
    const newDemand = f.message('guest','用我的知识库整理周报',{chatId:'dm',chatType:'p2p'});
    await f.send(newDemand); await f.drain();
    expect(f.creates).toHaveLength(1);
    expect(f.creates[0].command).not.toHaveProperty('datasetIds');
    expect(f.creates[0].actor.chatType).toBe('p2p');
    f.boundAt.set('guest',now());
    const delayed = f.message('guest','之前尚未绑定的需求',{mentionsBot:true,occurredAt:new Date(Date.now()-60_000).toISOString()});
    await f.send(delayed); await f.drain(); expect(f.creates).toHaveLength(1);
  });

  it('keeps each candidate snapshot independent and recovers a committed creation across restart', async () => {
    const source = f.message('guest','确认周五交付');
    const goal = f.message('alice','复盘',{mentionsBot:true});
    const other = f.message('bob','写简报',{mentionsBot:true});
    await f.send(source); await f.send(goal); await f.send(other); await f.drain(5);
    const drafts = await f.gateway.store.rows<{id:string;source_id:string}>('SELECT id,source_id FROM intake_gateway.drafts WHERE scope=$1',[roomKey(goal)]);
    const draftCard = (sourceId:string) => f.card(goal,draftAnchor(drafts.find(d=>d.source_id===sourceId)!.id));
    const first = await draftCard(goal.messageId), second = await draftCard(other.messageId);
    await f.click(goal,first,'选取 1'); await f.drain();
    expect(f.cards.get(second)?.buttons?.map(b=>b.label)).toContain('选取 1');
    await f.click(other,second,'跳过并开单'); await f.drain();
    expect(f.creates[0].command.candidates).toEqual([]);
    f.lostCreation=true;
    await f.click(goal,first,'采用所选并开单'); await f.drain(1);
    expect(f.creates).toHaveLength(2);
    const [before] = await f.gateway.store.rows('SELECT adopted_at FROM intake_gateway.candidates WHERE scope=$1 AND message_id=$2',[roomKey(goal),source.messageId]);
    expect(before.adopted_at).toBeNull();
    await f.restart();
    await f.gateway.store.rows('UPDATE intake_gateway.inbox SET ready_at=now() WHERE account=$1 AND finished_at IS NULL',[f.gateway.store.account]);
    await f.drain(5);
    expect(f.creates).toHaveLength(2);
    expect(f.creates[1].command.candidates.map(c=>c.messageId)).toEqual([source.messageId]);
    expect(f.creates[1].actor.openId).toBe('alice');
    expect((await f.gateway.store.rows('SELECT adopted_at FROM intake_gateway.candidates WHERE scope=$1 AND message_id=$2',[roomKey(goal),source.messageId]))[0].adopted_at).not.toBeNull();
    expect(f.cards.get(first)?.title).toBe('工单已创建');
    await f.send(f.message('guest','下午好')); await f.send(f.message('alice','新的独立任务',{mentionsBot:true})); await f.drain();
    expect(f.creates).toHaveLength(3);
    expect(f.creates[2].command.candidates).toEqual([]);
    await f.send({...source,edited:true,text:'确认改为周六交付',occurredAt:now(),eventId:'new-version'});
    await f.send(f.message('alice','再写一份简报',{mentionsBot:true})); await f.drain();
    expect(f.cardNamed('确认本次使用的群资料')[1].lines.join(' ')).toContain('周六');
    expect(f.creates).toHaveLength(3);
  });

  it('discards a selected source changed on Feishu even when the edit event was missed', async () => {
    const source = f.message('guest','决定周五交付'), goal = f.message('alice','写方案',{mentionsBot:true});
    await f.send(source); await f.send(goal); await f.drain();
    const [id] = f.cardNamed('确认本次使用的群资料');
    await f.click(goal,id,'选取 1'); await f.drain();
    f.contents.set(source.messageId,{...source,text:'这条结论已修改'});
    await f.click(goal,id,'采用所选并开单'); await f.drain();
    expect(f.creates[0].command.candidates).toEqual([]);
    expect(f.retracted).toContain(source.messageId);
  });

  it.each([false,true])('finishes an expired draft without blocking later messages (upstream committed=%s)', async committed => {
    const m=f.message('alice','过期前的需求',{chatType:'p2p',chatId:'dm'});
    f.lostCreation=committed; f.failBeforeCreate=!committed;
    await f.send(m); await f.drain(1);
    const scope=roomKey(m);
    await f.gateway.store.rows("UPDATE intake_gateway.drafts SET expires_at=now()-interval '1 day' WHERE scope=$1",[scope]);
    await f.gateway.store.rows("UPDATE intake_gateway.prepared SET expires_at=now()-interval '1 day' WHERE scope=$1",[scope]);
    await f.gateway.store.cleanup();
    const [record]=await f.gateway.store.rows('SELECT source FROM intake_gateway.drafts WHERE scope=$1',[scope]);
    expect(record.source).toBeNull();
    await f.send(f.message('alice','下一条正常需求',{chatType:'p2p',chatId:'dm'}));
    await f.gateway.store.rows('UPDATE intake_gateway.inbox SET ready_at=now() WHERE account=$1 AND finished_at IS NULL',[f.gateway.store.account]);
    await f.drain();
    expect(f.creates.map(c=>c.command.goal)).toEqual(committed?['过期前的需求','下一条正常需求']:['下一条正常需求']);
    expect(f.cardNamed(committed?'已找回原工单':'开单草稿已到期')).toBeTruthy();
    expect(await f.gateway.store.rows('SELECT seq FROM intake_gateway.inbox WHERE account=$1 AND finished_at IS NULL',[f.gateway.store.account])).toHaveLength(0);
  });

  it('remembers recalls before either chat type is known and rejects late originals after restart', async () => {
    for (const chatType of ['group','p2p'] as const) {
      const m=f.message('alice','已撤回的需求',{chatType,chatId:'unknown-'+chatType,mentionsBot:true});
      await f.gateway.recallUnknown({appId:m.appId,tenantKey:m.tenantKey,chatId:m.chatId,messageId:m.messageId,eventId:'recall-'+m.messageId,occurredAt:now()});
      await f.drain(); expect(await f.gateway.conversation(m.chatId)).toBeNull(); expect(f.groups.has(m.chatId)).toBe(false);
      await f.restart(); await f.send(m); await f.drain(); expect(f.retracted).toContain(m.messageId);
    }
    expect(f.creates).toHaveLength(0);
  });

  it('preserves an unverifiable source, recalls proven deletions, and captures offline edits without opening orders', async () => {
    const source=f.message('guest','定稿周一交付',{edited:true});
    const ignored=f.message('alice','发起修改',{edited:true,mentionsBot:true});
    await f.send(source); await f.send(ignored); await f.drain();
    expect(f.creates).toHaveLength(0);
    const goal=f.message('alice','出方案',{mentionsBot:true});
    await f.send(goal); await f.drain();
    const [draft]=f.cardNamed('确认本次使用的群资料'); await f.click(goal,draft,'选取 1'); await f.drain();
    f.unverifiable.add(source.messageId); await f.click(goal,draft,'采用所选并开单'); await f.drain();
    expect(f.creates[0].command.candidates).toEqual([]); expect(f.retracted).toEqual([]);
    expect(f.cardNamed('部分候选本次未纳入')[1].lines[0]).toContain(source.messageId);
    expect(await f.gateway.store.candidates(goal,[source.messageId])).toHaveLength(1);
    await f.send(f.message('alice','另一单',{mentionsBot:true})); await f.drain();
    const [next]=f.cardNamed('确认本次使用的群资料'); await f.click(goal,next,'选取 1'); await f.drain();
    f.unverifiable.clear(); f.contents.delete(source.messageId); await f.click(goal,next,'采用所选并开单'); await f.drain();
    expect(f.retracted).toEqual([source.messageId]);
    expect(await f.gateway.store.candidates(goal,[source.messageId])).toHaveLength(0);
  });

  it('requires an explicit target for two waiting orders and narrows each contributor to the original chat and message', async () => {
    const first = f.message('alice','需要表一',{mentionsBot:true}), second = f.message('bob','需要表二',{mentionsBot:true});
    await f.send(first); await f.send(second); await f.drain();
    const [a,b] = [...f.statuses.values()];
    for (const [index,status] of [a,b].entries()) {
      status.state='awaiting_user_input';
      status.interactions=[{id:'question-'+index,title:'销售表',fields:['material']}];
    }
    await f.poll();
    const file = f.message('guest','',{attachments:[{kind:'file',key:'resource-123',filename:'销售表.xlsx'}]});
    await f.send(file); await f.drain();
    expect(f.parts).toHaveLength(0);
    const [choice] = f.cardNamed('请选择资料对应的待补项');
    await f.click(first,choice,'补给 1'); await f.drain();
    await f.click({...file,chatId:'group-b'},choice,'补给 1'); await f.drain();
    expect(f.parts).toHaveLength(0);
    const index = f.cards.get(choice)!.lines.findIndex(line=>line.includes(b.taskId)) - 1;
    await f.click(file,choice,'补给 '+index); await f.drain();
    expect(f.parts).toHaveLength(1);
    expect(f.parts[0].command).toMatchObject({taskId:b.taskId,interactionId:'question-1',messageId:file.messageId});
    expect(f.parts[0].actor.openId).toBe('guest');
    expect([...f.uploads.values()][0]).toMatchObject({target:'question-1',text:'source-resource-123'});
    expect(f.cardNamed('资料已收到')[1].lines).toContain('已补给本单，可供本群复用。');
    const root = await f.card(first,interactionAnchor(a.taskId,'question-0'));
    const ownerSpoof = f.message('guest','回答 {"decision":"confirm"}',{parentId:root});
    await f.send(ownerSpoof); await f.drain();
    expect(f.parts).toHaveLength(1);
    const reply = f.message('guest','销售材料',{parentId:root});
    await f.send(reply); await f.drain();
    expect(f.parts[1].command.taskId).toBe(a.taskId);
  });

  it('refreshes a historical mixed question once and accepts material from guests and a decision from its owner', async () => {
    const owner=f.message('alice','整理材料',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=[...f.statuses.values()];
    s.state='awaiting_user_input'; s.revision=2;
    const q: TaskStatus['interactions'][number]={id:'mixed',title:'补充资料并由发起人确认',fields:['material'],
      ownerFields:['material','decision'],ownerOnly:true,prompt:'请补充参考资料并确认。',suppliedFields:[],
      responseSchema:{type:'object',properties:{material:{type:'string'},decision:{type:'string',enum:['confirm','reject']}},
        required:['material','decision'],additionalProperties:false}};
    s.interactions=[q];
    const anchor=interactionAnchor(s.taskId,q.id), oldId='historical-pending-card';
    f.cards.set(oldId,{title:'工单待补充',lines:['多字段可按 JSON 对象填写。']});
    await f.gateway.store.link(owner,oldId,{taskId:s.taskId,interactionId:q.id},anchor);
    await f.gateway.store.enqueue(anchor+'/'+digest(q),{actor:actorOf(owner),anchor,card:f.cards.get(oldId)});
    await f.gateway.store.finishOut(digest([roomKey(owner),anchor+'/'+digest(q)]),'done');
    await f.poll(); await f.poll();
    const original=f.cards.get(oldId)!;
    expect(original.forms).toHaveLength(2);
    expect(original.lines.join('')).not.toMatch(/JSON|ownerFields|decision|material/);
    expect(f.cardUpdates.filter(id=>id===oldId)).toHaveLength(1);
    const material=original.forms!.find(form=>form.button.label.includes('资料'))!;
    const answer=original.forms!.find(form=>form.button.label.includes('回答'))!;
    const guest={...owner,openId:'guest'};
    await f.submit(guest,oldId,answer,{});
    await f.submit(guest,oldId,material,{[material.fields[0].name]:'参考文档',decision:'confirm'});
    expect(f.parts).toHaveLength(0);
    f.api.material=async(actor,command)=>{
      f.parts.push({actor,command});
      if (command.ownerAction) s.interactions=[]; else q.suppliedFields=['material'];
      return {complete:!!command.ownerAction};
    };
    const values={[material.fields[0].name]:'参考文档'};
    await f.submit(guest,oldId,material,values); await f.submit(guest,oldId,material,values);
    expect(f.parts.map(p=>[p.actor.openId,p.command.fields])).toEqual([['guest',{material:'参考文档'}]]);
    expect(f.cardNamed('资料已收到')[1].lines.join('')).toMatch(/继续|仍需|尚需/);
    await f.poll();
    const latest=f.cards.get(oldId)!.forms!.find(form=>form.button.label.includes('回答'))!;
    expect(latest.fields).toHaveLength(1);
    await f.submit(owner,oldId,answer,{[answer.fields.at(-1)!.name]:'confirm'});
    expect(f.parts).toHaveLength(1);
    await f.submit(owner,oldId,latest,{[latest.fields[0].name]:'confirm'});
    expect(f.parts[1]).toMatchObject({actor:{openId:'alice'},command:{ownerAction:true,revision:2,fields:{decision:'confirm'}}});
    expect(f.cardNamed('回答已收到')[1].lines.join('')).toMatch(/已提交|已完成/);
    await f.poll(); expect(f.cards.get(oldId)?.forms?.length || 0).toBe(0);
  });

  it('opens a private group question in the verified owner DM and keeps replies and previews scoped there', async () => {
    const owner=f.message('alice','核对资料',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input'; s.revision=4;
    const q={id:'private',title:'待发起人回答',fields:[],privateOnly:true,ownerOnly:true};
    s.interactions=[q];
    const secret='请确认我的个人证据是否充分', filename='保密核对说明.md';
    const personal:TaskStatus['interactions'][number]={...q,title:'证据核对',prompt:'请在「交付成果」查看本轮待确认文件（1 份）。\n\n'+secret,ownerFields:['answer'],
      responseSchema:{type:'object',properties:{answer:{type:'string',minLength:1,maxLength:4000}},required:['answer'],additionalProperties:false},
      reviewFiles:[{id:'evidence',filename}]};
    const dm={...actorOf(owner),chatType:'p2p' as const,chatId:'dm-from-feishu'};
    let opened=0, grants=0;
    f.transport.openPrivateChat=async a=>{ expect(a.openId).toBe('alice'); opened++; return dm.chatId; };
    f.api.openPrivateQuestion=async(a,id,questionId,rev,dmId)=>{
      expect([roomKey(a),a.openId,id,questionId,rev,dmId]).toEqual([roomKey(owner),'alice',s.taskId,q.id,4,dm.chatId]);
      grants++; return {privateRef:'proof-for-private-question'};
    };
    const publicQuestion=f.api.question!;
    f.api.question=async(a,id,questionId,rev,privateRef)=>{
      if (roomKey(a)===roomKey(owner)) return publicQuestion(a,id,questionId,rev);
      if (roomKey(a)!==roomKey(dm) || a.openId!=='alice' || privateRef!=='proof-for-private-question') throw new ChannelApiError(403);
      if (id!==s.taskId || rev!==4 || questionId!==q.id || !s.interactions.length) throw new ChannelApiError(409);
      return {interaction:personal};
    };
    await f.poll();
    const anchor=interactionAnchor(s.taskId,q.id), groupId=await f.card(owner,anchor), publicCard=f.cards.get(groupId)!;
    expect(JSON.stringify(publicCard)).not.toContain(filename); expect(publicCard.forms?.length || 0).toBe(0);
    expect(publicCard.buttons?.some(b=>b.label==='私下填写')).toBe(true);
    await f.click({...owner,openId:'guest'},groupId,'私下填写'); await f.drain(); expect(opened+grants).toBe(0);
    await f.click(owner,groupId,'私下填写'); await f.drain();
    await f.click(owner,groupId,'私下填写'); await f.drain();
    expect(opened).toBe(1);
    expect(await f.gateway.conversation(dm.chatId)).toMatchObject({chatType:'p2p'});
    const dmId=await f.card(dm,anchor), card=f.cards.get(dmId)!;
    expect(card.lines.join('')).toContain(secret);
    expect(card.lines.join('')).not.toContain('「交付成果」');
    expect(card.lines.join('')).toContain(filename);
    expect(f.fileSends.size).toBe(1);
    const [fileId]=f.fileSends.keys();
    expect((await f.gateway.store.byMessage(dm,[fileId]))?.target).toMatchObject({taskId:s.taskId,
      interactionId:q.id,revision:4,privateRef:'proof-for-private-question'});
    expect(await f.gateway.store.byMessage(owner,[fileId])).toBeUndefined();
    const uploadRefs: Array<string|undefined>=[];
    const upload=f.api.upload;
    f.api.upload=async(a,target,key,blob,ref)=>{ uploadRefs.push(ref); return upload(a,target,key,blob,ref); };
    f.api.material=async(a,command)=>{
      f.parts.push({actor:a,command}); if (command.ownerAction) s.interactions=[]; return {complete:!!command.ownerAction};
    };
    const evidence=f.message('alice','追加证据',{chatType:'p2p',chatId:dm.chatId,parentId:fileId,
      attachments:[{kind:'file',key:'private-input',filename:'私下资料.txt'}]});
    await f.send(evidence); await f.drain();
    expect(uploadRefs).toEqual(['proof-for-private-question']);
    expect(f.parts[0]).toMatchObject({actor:dm,command:{privateRef:'proof-for-private-question',revision:4,ownerAction:false}});
    const [receipt,ack]=f.cardNamed('资料已收到');
    expect(ack.lines.join('')).not.toMatch(/本群复用|追加证据/);
    expect((await f.gateway.store.byMessage(dm,[receipt]))?.target.privateRef).toBe('proof-for-private-question');
    const form=card.forms![0], text='请按原始材料核对。'.repeat(160);
    await f.submit({...dm,openId:'bob'},dmId,form,{[form.fields[0].name]:'冒认'});
    expect(f.parts).toHaveLength(1);
    await f.send(f.message('alice','回答 '+text,{chatType:'p2p',chatId:dm.chatId,parentId:dmId})); await f.drain();
    expect(f.parts[1]).toMatchObject({actor:dm,command:{ownerAction:true,privateRef:'proof-for-private-question',fields:{answer:text}}});
    await f.poll(); expect(f.cards.get(groupId)?.buttons?.length || 0).toBe(0);
    expect(f.cards.get(dmId)?.forms?.length || 0).toBe(0);
  });

  it('replays a direct question submission after the control plane committed and the response was lost', async () => {
    const dm=f.message('alice','检查报告',{chatType:'p2p',chatId:'direct-question'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input'; s.revision=1;
    s.interactions=[{id:'direct',title:'选择核对方式',prompt:'请确认是否继续。',fields:[],ownerOnly:true,ownerFields:['approved'],
      responseSchema:{type:'object',properties:{approved:{type:'boolean'}},required:['approved'],additionalProperties:false}}];
    await f.poll();
    const id=await f.card(dm,interactionAnchor(s.taskId,'direct')), form=f.cards.get(id)!.forms?.[0];
    expect(form).toBeDefined();
    const seen=new Set<string>();
    f.api.material=async(actor,command)=>{
      if (seen.has(command.operationKey)) return {complete:true};
      seen.add(command.operationKey); f.parts.push({actor,command}); s.interactions=[];
      throw new Error('fixture lost accepted form response');
    };
    const wire={[form!.fields[0].name]:'false'};
    await f.submit(dm,id,form!,wire);
    expect(f.parts[0]).toMatchObject({command:{fields:{approved:false},ownerAction:true}});
    await f.restart();
    await f.gateway.store.rows('UPDATE intake_gateway.inbox SET ready_at=now() WHERE account=$1 AND finished_at IS NULL',[f.gateway.store.account]);
    await f.drain(); await f.submit(dm,id,form!,wire); await f.poll();
    expect(f.parts).toHaveLength(1);
    expect([...f.cards.values()].filter(c=>c.title==='回答已收到')).toHaveLength(1);
    expect(f.cards.get(id)?.forms?.length || 0).toBe(0);
  });

  it('advances blank optional pages on the current card and completes only on the final submit', async () => {
    const dm=f.message('alice','核对多项选择',{chatType:'p2p',chatId:'paged'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input';
    const keys=Array.from({length:12},(_,n)=>'option'+n);
    const options=Array.from({length:45},(_,n)=>'选择'+n);
    const q:TaskStatus['interactions'][number]={id:'paged',title:'核对选项',fields:[],ownerFields:keys,suppliedFields:[],
      responseSchema:{type:'object',properties:Object.fromEntries(keys.map(key=>[key,{type:'string',enum:options}])),
        required:[],additionalProperties:false}};
    s.interactions=[q];
    f.api.material=async(actor,command)=>{
      f.parts.push({actor,command});
      if (!command.deferCompletion) s.interactions=[];
      else q.suppliedFields!.push(...Object.keys(command.fields ?? {}),...command.skippedFields ?? []);
      return {complete:!command.deferCompletion};
    };
    await f.poll();
    const id=await f.card(dm,interactionAnchor(s.taskId,q.id));
    const displayed=new Set<string>();
    for (let round=0;round<keys.length;round++) {
      const form=f.cards.get(id)?.forms?.[0];
      expect(form).toBeDefined();
      const pageKeys=form!.fields.map(field=>field.key);
      expect(pageKeys.some(k=>displayed.has(k))).toBe(false);
      pageKeys.forEach(k=>displayed.add(k));
      const final=displayed.size===keys.length;
      expect(form!.button.label).toBe(final?'提交回答并继续':'保存并填写下一页');
      await f.submit(dm,id,form!,{});
      const command=f.parts.at(-1)?.command;
      expect(command).toMatchObject({ownerAction:true,fields:{}});
      if (final) {
        expect(command?.deferCompletion).not.toBe(true);
        expect(command?.skippedFields).toBeUndefined();
        break;
      }
      expect(command).toMatchObject({deferCompletion:true,skippedFields:pageKeys});
      expect(s.interactions).toHaveLength(1);
    }
    expect(displayed.size).toBe(keys.length);
    expect(f.parts.length).toBeGreaterThan(1);
    expect(f.cards.get(id)?.forms?.length || 0).toBe(0);
  });

  it('lets the owner confirm a direct question after an attachment supplied its last field', async () => {
    const dm=f.message('alice','整理附件',{chatType:'p2p',chatId:'confirm-evidence'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input';
    const q:TaskStatus['interactions'][number]={id:'attachment',title:'补充参考资料',fields:['material'],ownerFields:['material'],
      responseSchema:{type:'object',properties:{material:{type:'string'}},required:['material'],additionalProperties:false}};
    s.interactions=[q];
    f.api.material=async(actor,command)=>{
      f.parts.push({actor,command});
      if (command.ownerAction) s.interactions=[]; else q.suppliedFields=['material'];
      return {complete:!!command.ownerAction};
    };
    await f.poll();
    const id=await f.card(dm,interactionAnchor(s.taskId,q.id));
    await f.send(f.message('alice','',{chatType:'p2p',chatId:dm.chatId,parentId:id,
      attachments:[{kind:'file',key:'only-evidence',filename:'参考资料.txt'}]})); await f.drain();
    expect(f.parts).toHaveLength(1); expect(s.interactions).toHaveLength(1);
    expect(f.cards.get(id)?.buttons?.some(b=>b.label==='提交回答并继续')).toBe(true);
    await f.click(dm,id,'提交回答并继续'); await f.drain();
    expect(f.parts[1]).toMatchObject({actor:{openId:'alice'},command:{ownerAction:true,fields:{},uploadIds:[]}});
    expect(s.interactions).toEqual([]);
  });

  it('renews an unchanged pending card from its first send time and reconciles a lost renewal across restart', async () => {
    const dm=f.message('alice','确认计划',{chatType:'p2p',chatId:'long-pending'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input';
    const q={id:'waiting',title:'确认计划',prompt:'请确认',fields:[],ownerFields:['answer'],
      responseSchema:{type:'object' as const,properties:{answer:{type:'string' as const}},required:['answer'],additionalProperties:false as const}};
    s.interactions=[q]; await f.poll();
    const anchor=interactionAnchor(s.taskId,q.id), old=await f.card(dm,anchor), scope=roomKey(dm);
    const ageFirstSend=async(days:number)=>f.gateway.store.rows(`UPDATE intake_gateway.outbox SET
      attempted_at=now()-$3::int*interval '1 day', finished_at=now()-$3::int*interval '1 day'
      WHERE scope=$1 AND sent_id=$2 AND attempted_at IS NOT NULL`,[scope,old,days]);
    await ageFirstSend(13); q.prompt='请确认更新后的计划'; await f.poll();
    expect(await f.card(dm,anchor)).toBe(old);
    const form=f.cards.get(old)!.forms![0];
    const send=f.transport.sendCard;
    let sends=0;
    f.transport.sendCard=async(chat,card,uuid)=>{
      const result=await send(chat,card,uuid);
      if (card.title==='工单待补充' && ++sends===1) throw new Error('fixture lost renewal receipt');
      return result;
    };
    await ageFirstSend(15); await f.poll();
    expect(sends).toBe(1); expect(await f.card(dm,anchor)).toBe(old);
    await f.restart();
    await f.gateway.store.rows(`UPDATE intake_gateway.outbox SET ready_at=now(),attempted_at=now()-interval '56 minutes'
      WHERE scope=$1 AND state='pending' AND attempted_at IS NOT NULL`,[scope]);
    await f.poll(); await f.poll();
    const fresh=await f.card(dm,anchor);
    expect(fresh).not.toBe(old); expect(sends).toBe(1);
    expect((await f.gateway.store.byMessage(dm,[old]))?.target).toMatchObject({taskId:s.taskId,interactionId:q.id});
    await f.submit(dm,old,form,{[form.fields[0].name]:'旧卡点击'});
    expect(f.parts).toHaveLength(0);
    await f.send(f.message('alice','补充参考',{chatType:'p2p',chatId:dm.chatId,parentId:old})); await f.drain();
    expect(f.parts[0].command).toMatchObject({taskId:s.taskId,interactionId:q.id});
    await f.poll(); expect(sends).toBe(1);
  });

  it.each(['awaiting_user_input','planned','running'])('replaces a recalled pending card once and invalidates its buttons immediately while %s', async state => {
    const dm=f.message('alice','确认资料',{chatType:'p2p',chatId:'recalled-question'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state=state;
    s.interactions=[{id:'waiting',title:'确认资料',fields:[],ownerFields:['answer'],
      responseSchema:{type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false}}];
    const anchor=interactionAnchor(s.taskId,'waiting'); await f.poll();
    const old=await f.card(dm,anchor), form=f.cards.get(old)!.forms![0];
    const recall={...actorOf(dm),kind:'recall' as const,messageId:old,eventId:'recall-original-card',occurredAt:now()};
    await f.gateway.receive(recall);
    expect(await f.gateway.store.action({...actorOf(dm),kind:'action',messageId:old,actionRef:form.button.ref,eventId:'late',occurredAt:now()})).toBeUndefined();
    await f.drain();
    const fresh=await f.card(dm,anchor); expect(fresh).not.toBe(old);
    await f.gateway.receive({...recall,eventId:'repeat'}); await f.poll();
    expect(await f.card(dm,anchor)).toBe(fresh);
    expect([...f.cards.values()].filter(c=>c.title==='工单待补充')).toHaveLength(2);
  });

  it('keeps the complete question and all file sends when file names are too long for one card', async () => {
    const dm=f.message('alice','核对附件',{chatType:'p2p',chatId:'long-file-names'});
    await f.send(dm); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input';
    const prompt='参考说明。'.repeat(790)+'请确认提供的参考资料。';
    const files=Array.from({length:32},(_,n)=>({id:'file-'+n,filename:'本轮参考材料'.repeat(38)+n+'.pdf'}));
    s.interactions=[{id:'large',title:'核对资料',fields:[],prompt,reviewFiles:files,ownerFields:['answer'],
      responseSchema:{type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false}}];
    await f.poll();
    const id=await f.card(dm,interactionAnchor(s.taskId,'large')), contents=f.cards.get(id)!.lines.join('\n');
    expect(contents).toContain(prompt); expect(contents).toContain('32');
    expect(Buffer.byteLength(contents)).toBeLessThan(16_000);
    expect(f.fileSends.size).toBe(32);
  });

  it('freezes a verified document for this order while keeping only its URL for group reuse', async () => {
    const url='https://tenant.feishu.cn/docx/allowed';
    const text='定稿参考 '+url+'，另附销售表和 https://example.test/report';
    const doc=f.message('guest',text,{documentUrls:[url],attachments:[{kind:'file',key:'sheet',filename:'销售表.xlsx'}]});
    const demand=f.message('alice','整理摘要',{mentionsBot:true});
    await f.send(doc); await f.send(demand); await f.drain();
    const [draft]=f.cardNamed('确认本次使用的群资料');
    await f.click(demand,draft,'选取 1'); await f.drain();
    await f.click(demand,draft,'采用所选并开单'); await f.drain();
    const [candidate]=f.creates[0].command.candidates;
    expect(candidate).toMatchObject({openId:'guest',text});
    expect(candidate.linkOnly).toBeUndefined();
    expect(candidate.uploadIds).toHaveLength(2); expect(candidate.documentUploadIds).toEqual([candidate.uploadIds![1]]);
    expect(f.uploads.get(candidate.uploadIds![0])?.name).toBe('销售表.xlsx');
    expect(f.uploads.get(candidate.documentUploadIds![0])).toMatchObject({text:'document contents',target:demand.messageId,actor:{openId:'alice'}});
    const denied='https://tenant.feishu.cn/docx/without-access';
    await f.send(f.message('alice','阅读 '+denied,{chatType:'p2p',chatId:'dm',documentUrls:[denied]})); await f.drain();
    expect(f.creates[1].command.uploadIds).toEqual([]);
    expect(f.creates[1].command.goal).toContain(denied);
    expect(f.cardNamed('资料读取结果')[1].lines[0]).toContain('已保留链接');
  });

  it('rechecks review revision, identity, original card, and private output at send time', async () => {
    const owner = f.message('alice','做季度复盘',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s] = [...f.statuses.values()]; s.state='awaiting_review'; s.reviewId='round1'; s.revision=1;
    await f.poll();
    const [old] = f.cardNamed('工单待验收');
    await f.click({...owner,openId:'guest'}, old,'验收并交付到本群'); await f.drain();
    expect(f.actions).toEqual([]);
    const oldRef=f.cards.get(old)!.buttons!.find(b=>b.label==='验收并交付到本群')!.ref;
    await f.click(owner,old,'要求修改',{input:'请补充对比'}); await f.drain();
    expect(f.actions).toEqual(['revise']);
    s.state='awaiting_review'; s.revision=2; s.reviewId=null;
    await f.poll(); const [fresh] = f.cardNamed('工单待验收');
    expect(f.cards.get(old)?.buttons?.length ?? 0).toBe(0);
    await f.gateway.receive({...actorOf(owner),kind:'action',actionRef:oldRef,messageId:old,eventId:'old-accept',occurredAt:now()});
    await f.drain(); expect(f.actions).toEqual(['revise']);
    await f.click(owner,fresh,'验收并交付到本群'); await f.drain(); expect(f.actions).toEqual(['revise','accept']);
    const dm = f.message('alice','私人需求',{chatType:'p2p',chatId:'private'}); await f.send(dm); await f.drain();
    const privateTask = [...f.statuses.values()][1]; privateTask.state='awaiting_review'; privateTask.preview='仅发起人可见的正文';
    await f.gateway.workflow.project(actorOf(dm),privateTask);
    f.bindings.delete('alice'); await f.drain();
    expect([...f.cards.values()].some(c=>c.lines.join('').includes('仅发起人可见的正文'))).toBe(false);
    await expect(f.gateway.receive({...dm,tenantKey:'other-tenant'})).rejects.toThrow();
  });

  it('shows every review item before acceptance and reuses each confirmed Feishu message after a restart', async()=>{
    const owner=f.message('alice','交付知识库报告',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=f.statuses.values();
    const long='知识库全文'.repeat(1800)+'末尾标记';
    const items=[{id:'text-0',kind:'text' as const,text:long},{id:'text-1',kind:'text' as const,text:'第二项结论'},
      {id:'report',kind:'file' as const,filename:'报告.pdf'}];
    Object.assign(s,{state:'awaiting_review',reviewId:'round-a',reviewItems:items,preview:long.slice(0,4000),previewFiles:[{id:'report',filename:'报告.pdf'}]});
    await f.poll();
    const [id,card]=f.cardNamed('工单待验收');
    expect(card.lines.join('')).toContain('完整正文');
    expect([...f.fileSends.values()]).toContain(long);
    expect([...f.fileSends.values()]).toContain('delivery-report');
    const sibling=[...f.cards].find(([,c])=>c.lines.includes('第二项结论'))!;
    expect(sibling).toBeDefined();
    expect(f.receipts.size).toBe(0);
    const previous=new Map(f.sent);
    await f.restart();
    s.deliveries=items; f.lostReceipt=true;
    await f.click(owner,id,'验收并交付到本群'); await f.poll(); await f.poll();
    expect(f.cards.get(id)?.title).toBe('工单已验收');
    expect(f.cards.get(id)?.buttons).toBeUndefined();
    const byContent=(v:string)=>[...f.fileSends].find(([,body])=>body===v)![0];
    expect(f.receipts).toEqual(new Map([['text-0',byContent(long)],['text-1',sibling[0]],['report',byContent('delivery-report')]]));
    expect(f.sent).toEqual(previous);
  });

  it('finishes a preview file if approval happens between checking the round and opening the bytes',async()=>{
    const owner=f.message('alice','交付附件',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=f.statuses.values();
    const file={id:'only-file',kind:'file' as const,filename:'成果.pdf'};
    Object.assign(s,{state:'awaiting_review',reviewItems:[file]});
    const open=f.api.file;
    f.api.file=async (...args)=>{
      if (args[4] && s.state==='awaiting_review') {
        Object.assign(s,{state:'accepted',deliveries:[file]});
        throw new ChannelApiError(404);
      }
      return open(...args);
    };
    await f.poll(); await f.poll();
    expect(f.fileSends.size).toBe(1);
    expect(f.receipts.get(file.id)).toBe([...f.fileSends.keys()][0]);
    expect(f.cardNamed('工单已验收')[1].lines.join('')).toContain('成果.pdf');
  });

  it('upgrades a waiting legacy card in place and replaces its expired message once on acceptance',async()=>{
    const owner=f.message('alice','升级旧卡',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=f.statuses.values(), item={id:'text-0',kind:'text' as const,text:'原群完整结果'};
    s.state='awaiting_review'; s.reviewId='round-b';
    await f.poll(); const [old]=f.cardNamed('工单待验收');
    Object.assign(s,{reviewItems:[item]}); await f.poll();
    expect(f.cards.get(old)?.lines).toContain(item.text);
    const patch=f.transport.updateCard;
    f.transport.updateCard=async (actor,id,card)=>{
      if (id===old && card.title==='工单已验收') throw Object.assign(new Error('expired'),{code:230072});
      await patch(actor,id,card);
    };
    const send=f.transport.sendCard;
    let lost=false;
    f.transport.sendCard=async (actor,card,uuid)=>{
      const id=await send(actor,card,uuid);
      if (!lost && card.title==='工单已验收') { lost=true; throw Error('lost replacement response'); }
      return id;
    };
    s.deliveries=[item]; await f.click(owner,old,'验收并交付到本群'); await f.poll();
    expect(lost).toBe(true);
    expect(await f.gateway.store.byAnchor(owner,`review/${s.taskId}/0/round-b`)).toBe(old);
    expect(f.receipts.size).toBe(0);
    await f.restart();
    await f.gateway.store.rows("UPDATE intake_gateway.outbox SET ready_at=now() WHERE account=$1 AND state='pending'",[f.gateway.store.account]);
    await f.poll(); await f.poll();
    expect([...f.cards.values()].filter(c=>c.title==='工单已验收')).toHaveLength(1);
    const [replacement]=f.cardNamed('工单已验收');
    expect(replacement).not.toBe(old); expect(f.receipts.get(item.id)).toBe(replacement);
    const total=f.sent.size; await f.restart(); await f.poll(); expect(f.sent.size).toBe(total);
  });

  it('preserves delivered history and closes a group preview after desktop-only approval without creating a release',async()=>{
    const owner=f.message('alice','查看部门制度',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s]=f.statuses.values(), item={id:'text-0',kind:'text' as const,text:'本群成果'};
    Object.assign(s,{state:'awaiting_review',reviewItems:[item]}); await f.poll();
    const [id]=f.cardNamed('工单待验收'), count=f.sent.size;
    s.state='accepted'; delete s.reviewItems; await f.poll();
    expect(f.cards.get(id)?.title).toBe('工单已验收'); expect(f.cards.get(id)?.buttons).toBeUndefined();
    expect(f.cards.get(id)?.lines).toContain('本群成果');
    expect(f.sent.size).toBe(count); expect(f.receipts.size).toBe(0);
    // A historical release with existing receipts is never a reason to send a new review.
    s.reviewItems=[item]; await f.restart(); await f.poll();
    expect(f.sent.size).toBe(count); expect(f.receipts.size).toBe(0);
  });

  it('retries individual files and receipts, keeps long text intact, and quarantines an unprovable send outside the UUID window', async () => {
    const owner = f.message('alice','交付测试',{mentionsBot:true});
    await f.send(owner); await f.drain();
    const [s] = [...f.statuses.values()];
    const long = '长文输出'.repeat(2200);
    s.state='accepted'; s.deliveries=[{id:'a',kind:'file',filename:'a.pdf'},{id:'b',kind:'file',filename:'b.pdf'},{id:'text',kind:'text',text:long}];
    f.lostSend='b.pdf'; f.lostReceipt=true;
    await f.poll();
    expect([...f.fileSends.values()]).toContain(long);
    expect(f.fileSends.size).toBe(3);
    await f.gateway.store.rows(`UPDATE intake_gateway.outbox SET ready_at=now(),attempted_at=CASE WHEN payload->'delivery'->>'id'='b'
      THEN now()-interval '65 minutes' ELSE attempted_at END WHERE account=$1 AND state='pending'`,[f.gateway.store.account]);
    f.proveSend=false; await f.drain();
    expect(f.receipts.has('a')).toBe(true); expect(f.receipts.has('text')).toBe(true); expect(f.receipts.has('b')).toBe(false);
    const [uncertain] = await f.gateway.store.rows("SELECT state FROM intake_gateway.outbox WHERE account=$1 AND payload->'delivery'->>'id'='b'",[f.gateway.store.account]);
    expect(uncertain.state).toBe('uncertain');
    expect(f.fileSends.size).toBe(3);
  });

  it('checks delegation a second time after a file upload before delivering private bytes', async () => {
    const dm = f.message('alice','导出私有资料',{chatType:'p2p',chatId:'private'}); await f.send(dm); await f.drain();
    const [s] = [...f.statuses.values()];
    s.state='accepted'; s.deliveries=[{id:'private-file',kind:'file',filename:'私人附件.txt'}];
    f.beforeFile=()=>{f.bindings.delete('alice');}; await f.poll();
    expect(f.fileSends.size).toBe(0); expect(f.receipts.size).toBe(0);
  });

  it('resumes an accepted item after the bot leaves during upload and joins the same group again', async () => {
    const m=f.message('alice','群交付',{mentionsBot:true}); await f.send(m); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='accepted'; s.deliveries=[{id:'file',kind:'file',filename:'报告.txt'}];
    f.beforeFile=async () => {
      f.beforeFile=undefined;
      await f.gateway.receive({...actorOf(m),kind:'membership',change:'leave',eventId:'left-during-upload',occurredAt:now()});
    };
    await f.poll(); expect(f.fileSends.size).toBe(0);
    await f.gateway.receive({...actorOf(m),kind:'membership',change:'join',eventId:'joined-again',occurredAt:now()});
    await f.drain(); expect(f.fileSends.size).toBe(1); expect(f.receipts.has('file')).toBe(true);
  });

  it('pauses a removed group, resumes from a later join, and stores a bounded history gap', async () => {
    const original = f.message('alice','第一单',{mentionsBot:true}); await f.send(original); await f.drain();
    const leave = { ...actorOf(original), kind:'membership' as const, change:'leave' as const,eventId:'leave',occurredAt:now() };
    await f.gateway.receive(leave); await f.drain();
    const late = f.message('alice','迟到的消息',{mentionsBot:true,occurredAt:original.occurredAt});
    await f.send(late); await f.drain(); expect(f.creates).toHaveLength(1);
    await f.gateway.receive({...leave,change:'join',eventId:'rejoin',occurredAt:now()}); await f.drain();
    const newest = f.message('bob','第二单',{mentionsBot:true}); await f.send(newest); await f.drain();
    expect(f.creates).toHaveLength(2);
    f.history.push(newest); await f.restart(); await f.drain();
    expect(f.creates).toHaveLength(2);
    expect((await f.gateway.store.rows('SELECT history_gap_at FROM intake_gateway.chats WHERE scope=$1',[roomKey(newest)]))[0].history_gap_at).not.toBeNull();
  });

  it('reconciles known card/thread roots and reports truncated root coverage even when retrieved history is complete', async () => {
    const m=f.message('alice','待补资料',{mentionsBot:true}); await f.send(m); await f.drain();
    const [s]=[...f.statuses.values()]; s.state='awaiting_user_input'; s.interactions=[{id:'q',title:'待补活动表',fields:['materials']}];
    await f.poll();
    const card=await f.card(m,interactionAnchor(s.taskId,'q'));
    await f.gateway.store.rows(`INSERT INTO intake_gateway.thread_roots(scope,message_id,observed_at)
      SELECT $1,'thread-'||n,now() FROM generate_series(1,52) n`,[roomKey(m)]);
    f.historyComplete=true;
    await f.gateway.connected('available'); await f.drain();
    expect(f.historyRoots.at(-1)).toHaveLength(50); expect(f.historyRoots.at(-1)).toContain(card);
    expect((await f.gateway.store.rows('SELECT history_gap_at FROM intake_gateway.chats WHERE scope=$1',[roomKey(m)]))[0].history_gap_at).not.toBeNull();
  });
});
