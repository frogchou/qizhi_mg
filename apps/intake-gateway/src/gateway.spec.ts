import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChannelApiError, type ChannelApi, type CreateCommand, type MaterialCommand, type TaskResult, type TaskStatus } from './control-plane.js';
import { IntakeGateway } from './gateway.js';
import type { Actor, BinaryResource, ChannelCard, Conversation, FeishuTransport, GatewayOptions, IncomingEvent, IncomingMessage } from './ports.js';
import { FeishuResourceError } from './ports.js';
import { actorOf, draftAnchor, interactionAnchor, roomKey } from './store.js';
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
      t.reviewId = null;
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
    updateCard: async (_c, id, card) => { this.cards.set(id, structuredClone(card)); },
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
    const newDemand = f.message('guest','整理周报',{chatId:'dm',chatType:'p2p'});
    await f.send(newDemand); await f.drain();
    expect(f.creates).toHaveLength(1);
    expect(f.creates[0].command.datasetIds).toEqual([]);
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
    await f.click(owner,old,'要求修改',{input:'请补充对比'}); await f.drain();
    expect(f.actions).toEqual(['revise']);
    s.state='awaiting_review'; s.revision=2; s.reviewId=null;
    await f.poll(); const [fresh] = f.cardNamed('工单待验收');
    await f.click(owner,old,'验收并交付到本群'); await f.drain(); expect(f.actions).toEqual(['revise']);
    await f.click(owner,fresh,'验收并交付到本群'); await f.drain(); expect(f.actions).toEqual(['revise','accept']);
    const dm = f.message('alice','私人需求',{chatType:'p2p',chatId:'private'}); await f.send(dm); await f.drain();
    const privateTask = [...f.statuses.values()][1]; privateTask.state='awaiting_review'; privateTask.preview='仅发起人可见的正文';
    await f.gateway.workflow.project(actorOf(dm),privateTask);
    f.bindings.delete('alice'); await f.drain();
    expect([...f.cards.values()].some(c=>c.lines.join('').includes('仅发起人可见的正文'))).toBe(false);
    await expect(f.gateway.receive({...dm,tenantKey:'other-tenant'})).rejects.toThrow();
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
