import { Readable } from 'node:stream';
import { ChannelApiError, HttpChannelApi, type ChannelApi, type GroupCapability, type TaskStatus } from './control-plane.js';
import { FeishuResourceError, type Actor, type Conversation, type FeishuTransport, type Gateway, type GatewayOptions, type IncomingEvent, type UnscopedRecall } from './ports.js';
import { accountKey, actorOf, digest, GatewayStore, roomKey, type OutboxRow, type StoredEvent, type TaskRow } from './store.js';
import { rejected, reviewPreview, terminal, Workflow } from './workflow.js';
import { fullTextFile, longReviewText, renderReview } from './review-workflow.js';
import { cardEditWindowClosed } from './feishu.js';

function errorClass(error: unknown) {
  if (error instanceof ChannelApiError) return 'http-' + error.status;
  if (error instanceof FeishuResourceError) return error.reason;
  return 'transport-or-storage';
}
const positive = (n: number | undefined, fallback: number) => n !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
const retrySeconds = (attempts: number) => Math.min(300, 2 ** Math.min(8, attempts));
class GroupPausedBeforeSend extends Error {}

export class IntakeGateway implements Gateway {
  readonly store: GatewayStore;
  readonly workflow: Workflow;
  private readonly api: ChannelApi;
  private readonly pollMs: number;
  private online = false;
  private started = false;
  private timer?: ReturnType<typeof setTimeout>;
  private working?: Promise<void>;
  private immediate = false;
  private lastHeartbeat = 0;
  private lastRoster = 0;
  private lastCleanup = 0;
  private after?: string;
  private details: string[] = [];

  constructor(private readonly options: GatewayOptions, readonly transport: FeishuTransport, api?: ChannelApi) {
    this.api = api || new HttpChannelApi(options.controlPlaneUrl, options.serviceToken, options.maxFileBytes);
    this.store = new GatewayStore(options.databaseUrl, accountKey(options), positive(options.candidateTtlDays, 7));
    this.workflow = new Workflow(this.store, this.api, transport);
    this.pollMs = positive(options.pollIntervalMs, 15_000);
  }
  private get account() { return { appId: this.options.appId, tenantKey: this.options.tenantKey }; }
  init() { return this.store.init(); }
  conversation(chatId: string) { return this.store.chat(chatId); }
  async recallUnknown(event: UnscopedRecall) {
    if (event.appId !== this.options.appId || event.tenantKey !== this.options.tenantKey || !event.chatId ||
        !event.messageId || !event.eventId || !Number.isFinite(Date.parse(event.occurredAt))) throw new Error('Invalid verified recall');
    await this.store.recallUnknown(event);
    this.wake();
  }
  async receive(event: IncomingEvent) {
    if (event.appId !== this.options.appId || event.tenantKey !== this.options.tenantKey || !event.chatId || !event.eventId ||
        !['group', 'p2p'].includes(event.chatType) || !Number.isFinite(Date.parse(event.occurredAt))) throw new Error('Invalid verified event scope');
    if (event.kind === 'membership' && event.chatType !== 'group') throw new Error('Invalid membership event scope');
    if ((event.kind === 'message' || event.kind === 'action') && (!event.openId || !event.messageId)) throw new Error('Incomplete verified actor');
    await this.store.receive(event);
    if (event.kind === 'message' && !event.fromBot && event.chatType === 'group' && !event.mentionsBot &&
        !event.parentId && !event.rootId && this.workflow.capability !== 'available') {
      this.workflow.capability = 'available';
      this.lastHeartbeat = 0;
    }
    this.wake();
  }
  async connected(groupMessages: GroupCapability, details: string[] = []) {
    this.online = true;
    this.workflow.capability = groupMessages;
    this.details = details;
    this.lastHeartbeat = 0;
    await this.store.rows(`UPDATE intake_gateway.chats SET reconcile_until=now(),next_history_at=now()
      WHERE account=$1 AND active`, [this.store.account]);
    this.wake();
  }
  async disconnected() {
    this.online = false;
    this.lastHeartbeat = 0;
    this.wake();
  }
  start() {
    if (!this.started) { this.started = true; this.wake(); }
  }
  private wake() {
    if (!this.started) return;
    if (this.working) { this.immediate = true; return; }
    this.schedule(0);
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (!this.started) return;
    this.timer = setTimeout(() => {
      this.working = this.runOnce().catch(error => console.warn('飞书网关工作循环重试', errorClass(error))).finally(() => {
        this.working = undefined;
        const delay = this.immediate ? 0 : Math.min(this.pollMs, 1000);
        this.immediate = false;
        this.schedule(delay);
      });
    }, ms);
  }
  async stop() {
    this.started = false;
    clearTimeout(this.timer);
    await this.working;
    this.online = false;
    await this.api.heartbeat(this.account, false, this.workflow.capability, this.details).catch(() => {});
    await this.store.close();
  }

  /** A finite work unit for lifecycle management, deterministic replay, and integration tests. */
  async runOnce() {
    await this.store.withLeader(async () => {
      if (Date.now() - this.lastHeartbeat >= 30_000) {
        this.lastHeartbeat = Date.now();
        try {
          const [row] = await this.store.rows(`SELECT
            (SELECT count(*) FROM intake_gateway.chats WHERE account=$1 AND history_gap_at IS NOT NULL) AS gaps,
            (SELECT count(*) FROM intake_gateway.outbox WHERE account=$1 AND state IN ('uncertain','blocked')) AS outstanding`, [this.store.account]);
          const details = [...this.details];
          if (Number(row.gaps)) details.push(`${row.gaps} 个会话存在历史接收缺口`);
          if (Number(row.outstanding)) details.push(`${row.outstanding} 项飞书投递需要核对`);
          await this.api.heartbeat(this.account, this.online, this.workflow.capability, details);
          if (this.online) await this.store.rows('UPDATE intake_gateway.chats SET sync_at=now() WHERE account=$1 AND active AND reconcile_until IS NULL', [this.store.account]);
        } catch (error) { console.warn('飞书状态上报重试', errorClass(error)); }
      }
      if (Date.now() - this.lastCleanup >= 60_000) {
        await this.store.cleanup();
        this.lastCleanup = Date.now();
      }
      if (!this.online) return;
      await this.store.dispatchRecalls();
      await this.reconcileHistory();
      if (Date.now() - this.lastRoster >= 60_000) {
        try { await this.recoverTasks(); }
        catch (error) { this.lastRoster = Date.now(); console.warn('飞书工单恢复重试', errorClass(error)); }
      }
      await this.processInbox();
      await this.poll();
      await this.deliver();
    });
  }

  private async reconcileHistory() {
    const [chat] = await this.store.rows<{ scope: string; chat: Conversation; sync_at: Date; reconcile_until: Date; cutoff: string; membership_at: Date | null }>(
      `SELECT scope,chat,sync_at,reconcile_until,reconcile_until::text AS cutoff,membership_at FROM intake_gateway.chats
       WHERE account=$1 AND active AND reconcile_until IS NOT NULL AND next_history_at<=now()
       ORDER BY next_history_at,scope LIMIT 1`, [this.store.account]);
    if (!chat) return;
    const until = chat.reconcile_until;
    const checkpoint = Math.max(chat.membership_at?.valueOf() || 0, chat.sync_at.valueOf() - 5000);
    const since = Math.max(checkpoint, until.valueOf() - 24 * 3_600_000);
    try {
      const roots = await this.store.threadRoots(chat.chat);
      const result = await this.transport.history(chat.chat, new Date(since).toISOString(), until.toISOString(), roots.ids);
      for (const message of result.events) {
        const at = Date.parse(message.occurredAt);
        if (roomKey(message) === chat.scope && at >= since && at <= until.valueOf() &&
          (message.kind === 'recall' || !message.fromBot)) await this.store.receive(message);
      }
      await this.store.rows(`UPDATE intake_gateway.chats SET sync_at=GREATEST(sync_at,$2),reconcile_until=NULL,
        history_gap_at=CASE WHEN $3 THEN history_gap_at ELSE COALESCE(history_gap_at,$4) END
        WHERE scope=$1 AND reconcile_until=$5::timestamptz`, [chat.scope, until, result.complete && roots.complete && since <= checkpoint, new Date(checkpoint), chat.cutoff]);
    } catch (error) {
      await this.store.rows(`UPDATE intake_gateway.chats SET next_history_at=now()+interval '1 minute',
        history_gap_at=COALESCE(history_gap_at,$2) WHERE scope=$1`, [chat.scope, new Date(checkpoint)]);
      console.warn('飞书历史对账重试', errorClass(error));
    }
  }

  private async recoverTasks() {
    const page = await this.api.listActive(this.account, this.after);
    for (const item of page.items) {
      if (item.appId !== this.options.appId || item.tenantKey !== this.options.tenantKey) continue;
      const existing = await this.store.task(item, item.taskId);
      if (!existing) await this.store.rememberTask(actorOf(item), item.taskId);
      else {
        await this.store.rows('UPDATE intake_gateway.tasks SET poll_at=COALESCE(poll_at,now()) WHERE scope=$1 AND task_id=$2', [roomKey(item), item.taskId]);
      }
    }
    this.after = page.next;
    if (!this.after) this.lastRoster = Date.now();
  }

  private async processInbox() {
    const items = await this.store.rows<{ seq: string; payload: StoredEvent; event_key: string; attempts: number }>(
      `SELECT i.seq,i.payload,i.event_key,i.attempts FROM intake_gateway.inbox i
       WHERE i.account=$1 AND i.finished_at IS NULL AND i.ready_at<=now() AND (i.payload->>'kind'='membership' OR NOT EXISTS
         (SELECT 1 FROM intake_gateway.inbox p WHERE p.scope=i.scope AND p.seq<i.seq AND p.finished_at IS NULL))
       ORDER BY i.seq LIMIT 12`, [this.store.account]);
    for (const item of items) {
      try {
        await this.workflow.handle(item.payload);
        await this.store.finishIn(item.seq);
      } catch (error) {
        if (rejected(error) && item.payload.kind !== 'membership' && item.payload.kind !== 'recall') {
          await this.workflow.note(actorOf(item.payload), 'declined/' + item.event_key, '本次操作未提交', [
            error instanceof ChannelApiError && error.status === 403 ? '请核对当前绑定、发起人身份和原会话后重试。' : '资料、配对码或卡片状态已变化。请使用本会话最新卡片，或在栖知查看。',
          ]);
          await this.store.finishIn(item.seq);
        } else {
          await this.store.rows(`UPDATE intake_gateway.inbox SET attempts=attempts+1,error_class=$2,ready_at=now()+$3::int*interval '1 second'
             WHERE seq=$1`, [item.seq, errorClass(error), retrySeconds(item.attempts)]);
          console.warn('飞书收件重试', item.event_key, errorClass(error));
        }
      }
    }
    if (items.length) this.immediate = true;
  }

  private async poll() {
    const tasks = await this.store.rows<TaskRow>(`SELECT t.task_id,t.owner,t.status,t.generation FROM intake_gateway.tasks t
      JOIN intake_gateway.chats h ON h.scope=t.scope WHERE t.account=$1 AND t.poll_at<=now() AND h.active
      ORDER BY t.poll_at,t.task_id LIMIT 12`, [this.store.account]);
    for (const t of tasks) {
      try {
        const status = await this.api.status(t.owner, t.task_id, true);
        await this.workflow.project(t.owner, status);
        const end = terminal(status.state) && status.deliveries.length === 0;
        await this.store.rows(`UPDATE intake_gateway.tasks SET poll_at=CASE WHEN $2::boolean THEN NULL ELSE now()+$3::int*interval '1 millisecond' END
          WHERE task_id=$1`, [t.task_id, end, this.pollMs]);
      } catch (error) {
        const delay = Math.max(this.pollMs, error instanceof ChannelApiError && [403, 404].includes(error.status) ? 60_000 : 5_000);
        await this.store.rows(`UPDATE intake_gateway.tasks SET poll_at=now()+$2::int*interval '1 millisecond',last_error=$3 WHERE task_id=$1`, [t.task_id, delay, errorClass(error)]);
      }
    }
    if (tasks.length === 12) this.immediate = true;
  }

  private async authorized(row: OutboxRow): Promise<{ allowed: boolean; status?: TaskStatus }> {
    const { actor, gate, target, delivery, revision, previewFile } = row.payload;
    if (gate?.kind === 'draft') {
      const draft = await this.store.draft(actor, gate.id);
      if (!draft || draft.task_id || draft.version !== gate.version || await this.store.wasWithdrawn(actor, draft.source.messageId)) return { allowed: false };
      const binding = await this.api.identity(actor, draft.source.occurredAt);
      return { allowed: binding.bound && (!draft.binding_id || draft.binding_id === binding.bindingId) };
    }
    if (gate?.kind === 'bound') {
      const bound = await this.api.identity(actor, gate.occurredAt);
      return { allowed: bound.bound && (!gate.bindingId || bound.bindingId === gate.bindingId) };
    }
    if (gate?.kind === 'choice') {
      if (!(await this.store.candidates(actor, [gate.sourceId])).length) return { allowed: false };
      if (actor.chatType === 'p2p') {
        if (!gate.taskIds?.length) return { allowed: false };
        for (const id of gate.taskIds) await this.api.status(actor, id, true);
      }
    }
    if (!target?.taskId) {
      if (actor.chatType === 'group') return { allowed: await this.api.group(actor, 'seen', new Date().toISOString()) };
      return { allowed: true };
    }
    if (gate?.kind === 'questionClosed' || (target.privateRef && gate?.kind === 'manual')) {
      let origin=actor;
      if (target.privateRef) {
        const source=await this.store.sourceTask(actor,target.taskId);
        if (actor.chatType!=='p2p' || !source || source.owner.chatType!=='group' ||
            source.owner.openId!==actor.openId || source.owner.tenantKey!==actor.tenantKey || source.owner.appId!==actor.appId) return {allowed:false};
        origin=source.owner;
      }
      // Closed cards and private acknowledgements contain only the handling status. The full question needs its live grant.
      const status=await this.api.status(origin,target.taskId,true);
      if (gate.kind==='manual') return {allowed:true};
      const linked=await this.store.byAnchor(actor,row.payload.anchor);
      const previous=linked && await this.store.byMessage(actor,[linked]);
      if (!previous || previous.target.interactionId!==gate.id || previous.target.privateRef!==target.privateRef ||
          (previous.target.revision!==undefined && previous.target.revision!==gate.revision)) return {allowed:false};
      return {allowed:status.revision!==gate.revision || !status.interactions.some(i=>i.id===gate.id)};
    }
    const questionRevision=revision ?? target.revision;
    if (gate?.kind==='interaction' && target.interactionId===gate.id && questionRevision!==undefined && this.api.question) {
      const {interaction}=await this.api.question(actor,target.taskId,gate.id,questionRevision,target.privateRef);
      if (delivery) return {allowed:previewFile===true && interaction.reviewFiles?.some(f=>f.id===delivery.id)===true};
      return {allowed:digest(interaction)===gate.version};
    }
    if (target.privateRef) return {allowed:false};
    const status = await this.api.status(actor, target.taskId, gate?.kind !== 'manual' || actor.chatType === 'p2p');
    if (gate?.kind==='reviewCard' || gate?.kind==='reviewItem' || gate?.kind==='reviewClosed') {
      const same = status.revision===gate.revision && status.reviewId===gate.reviewId;
      const active = !!status.reviewItems && (status.state==='awaiting_review' || status.state==='accepted');
      if (gate.kind==='reviewClosed') return {allowed:!(same && (active || status.state==='awaiting_review')) &&
        !!await this.store.byAnchor(actor,row.payload.anchor),status};
      if (!same || !active) return {allowed:false};
      if (gate.kind==='reviewItem') {
        const item = status.reviewItems?.find(i=>i.id===delivery?.id);
        return {allowed:!!item && digest(item)===gate.version &&
          (status.state==='awaiting_review' || status.deliveries.some(i=>i.id===item.id)),status};
      }
      return {allowed:true,status};
    }
    if (delivery) {
      const allowed = status.revision === revision && (previewFile
        ? status.state === 'awaiting_review' && (status.previewFiles || []).some(f => f.id === delivery.id) && (gate?.kind !== 'state' || gate.reviewId === status.reviewId)
        : status.state === 'accepted' && status.deliveries.some(f => f.id === delivery.id));
      return { allowed, status };
    }
    if (gate?.kind === 'state' || gate?.kind === 'status') {
      const allowed = status.state === gate.state && status.revision === gate.revision &&
        (gate.kind !== 'state' || gate.reviewId === undefined || gate.reviewId === status.reviewId);
      return { allowed, status };
    }
    if (gate?.kind === 'interaction') {
      return { allowed: status.interactions.some(i => i.id === gate.id && digest(i) === gate.version), status };
    }
    return { allowed: true, status };
  }

  private async deliver() {
    const rows = await this.store.rows<OutboxRow>(`SELECT o.operation,o.payload,o.uuid,o.attempted_at,o.sent_id,o.attempts
      FROM intake_gateway.outbox o JOIN intake_gateway.chats h ON h.scope=o.scope
      WHERE o.account=$1 AND o.state='pending' AND o.ready_at<=now() AND h.active ORDER BY o.seq LIMIT 16`, [this.store.account]);
    for (const row of rows) {
      try { await this.send(row); }
      catch (error) {
        if (error instanceof GroupPausedBeforeSend) {
          await this.store.rows(`UPDATE intake_gateway.outbox SET error_class='group-paused',
            attempted_at=CASE WHEN $2::boolean THEN NULL ELSE attempted_at END WHERE operation=$1`, [row.operation, !row.attempted_at]);
        } else if (error instanceof FeishuResourceError && error.reason === 'too_large' && row.payload.delivery) {
          await this.workflow.note(row.payload.actor, 'oversize/' + row.operation, '本项文件超出飞书限制',
            ['发起人可在栖知查看并下载。此项暂未交付到本会话。'], { target: row.payload.target, gate: { kind: 'manual' } });
          await this.store.finishOut(row.operation, 'blocked');
        } else if (rejected(error) && !row.sent_id) {
          await this.store.finishOut(row.operation, 'stale');
        } else {
          await this.store.rows(`UPDATE intake_gateway.outbox SET attempts=attempts+1,error_class=$2,ready_at=now()+$3::int*interval '1 second'
            WHERE operation=$1`, [row.operation, errorClass(error), retrySeconds(row.attempts)]);
          console.warn('飞书投递重试', row.operation, errorClass(error));
        }
      }
    }
    if (rows.length) this.immediate = true;
  }

  private async send(row: OutboxRow) {
    const p = row.payload;
    if (row.sent_id && p.delivery && !p.previewFile && p.gate?.kind!=='reviewItem' && p.target?.taskId && p.revision !== undefined) {
      await this.api.receipt(p.actor, p.target.taskId, p.revision, p.delivery.id, row.sent_id);
      await this.store.finishOut(row.operation, 'done');
      await this.store.rows('UPDATE intake_gateway.tasks SET poll_at=now() WHERE task_id=$1', [p.target.taskId]);
      return;
    }
    const linkedMessage = await this.store.byAnchor(p.actor,p.anchor);
    if (p.replaceMessageId && linkedMessage!==p.replaceMessageId) return this.store.finishOut(row.operation,'stale');
    // A renewal is a new UUID-backed send, including reconciliation after its retry window.
    // Keep the old message linked until the new send is acknowledged.
    const anchorMessage = p.replaceMessageId ? undefined : linkedMessage;
    if (!anchorMessage && row.attempted_at && Date.now() - row.attempted_at.valueOf() >= 55 * 60_000) {
      const found = await this.transport.reconcileSend(p.actor, row.uuid, row.attempted_at.toISOString()).catch(() => null);
      if (found) {
        // A UUID can identify a card sent just before a state change. A fresh projection must verify its contents.
        if (p.gate?.kind==='reviewCard' && p.target) delete p.target.reviewView;
        await this.store.sent(row, found);
      } else await this.store.finishOut(row.operation, 'uncertain');
      return;
    }
    const auth = await this.authorized(row);
    if (!auth.allowed) return this.store.finishOut(row.operation, 'stale');
    if (!await this.store.isActive(p.actor)) return;
    if (p.card && auth.status && (p.gate?.kind === 'status' || p.anchor.startsWith('progress/'))) {
      p.card.lines = this.workflow.progressLines(auth.status,p.actor);
    }
    if (p.card && auth.status && p.gate?.kind === 'state' && p.gate.state === 'awaiting_review') {
      Object.assign(p.card,reviewPreview(auth.status));
    }
    if (p.gate?.kind==='reviewCard' && auth.status && p.target) {
      p.card = renderReview(auth.status,p.actor.chatType,p.card?.buttons);
      p.target = {...p.target,reviewView:digest(p.card),reviewBody:digest(reviewPreview(auth.status)),closed:auth.status.state==='accepted'};
    }
    if (anchorMessage && p.card) {
      try {
        await this.transport.updateCard(p.actor, anchorMessage, p.card);
        await this.store.sent(row, anchorMessage);
        return;
      } catch (error) {
        if (!cardEditWindowClosed(error)) throw error;
        if (p.gate?.kind === 'questionClosed' || p.gate?.kind==='reviewClosed') {
          // Retain the reply target and retire buttons when Feishu can no longer display a closure.
          await this.store.rows(`UPDATE intake_gateway.messages SET anchor=NULL,target=target || '{"closed":true}'::jsonb
            WHERE scope=$1 AND message_id=$2 AND anchor=$3`, [roomKey(p.actor),anchorMessage,p.anchor]);
          return this.store.finishOut(row.operation,'stale');
        }
        if (p.gate?.kind==='reviewCard') {
          // Keep the original anchor until Feishu confirms the replacement, including across a restart.
          await this.store.enqueue(p.anchor+'/replace/'+anchorMessage,{...p,replaceMessageId:anchorMessage});
          return this.store.finishOut(row.operation,'stale');
        }
        const review = p.gate?.kind === 'state' && p.gate.state === 'awaiting_review' && p.anchor.startsWith('review/');
        if (p.gate?.kind !== 'interaction' && !review) throw error;
        // An uneditable card keeps its reply target; only the replacement may run its buttons.
        await this.store.rows('UPDATE intake_gateway.messages SET anchor=NULL WHERE scope=$1 AND message_id=$2 AND anchor=$3',
          [roomKey(p.actor),anchorMessage,p.anchor]);
        if (!(await this.authorized(row)).allowed) return this.store.finishOut(row.operation,'stale');
      }
    }
    if (anchorMessage && p.delivery) { await this.store.sent(row, anchorMessage); return; }
    // Commit the attempted time before the irreversible send. A response lost after the UUID
    // window requires proof from the original chat before it can acquire a delivery receipt.
    await this.store.rows('UPDATE intake_gateway.outbox SET attempted_at=COALESCE(attempted_at,now()) WHERE operation=$1', [row.operation]);
    let id: string;
    if (p.delivery && p.target?.taskId && p.revision !== undefined) {
      const beforeSend = async () => {
        if (!await this.store.isActive(p.actor)) throw new GroupPausedBeforeSend();
        if (!(await this.authorized(row)).allowed) throw new ChannelApiError(403);
      };
      const reviewItem = p.gate?.kind==='reviewItem';
      const delivery = reviewItem ? auth.status?.reviewItems?.find(i=>i.id===p.delivery!.id) :
        p.previewFile ? p.delivery : auth.status?.deliveries.find(d => d.id === p.delivery!.id);
      if (!delivery) return this.store.finishOut(row.operation, 'stale');
      if (delivery.kind === 'file') {
        const taskId = p.target.taskId, revision = p.revision;
        const preview = reviewItem ? auth.status?.state==='awaiting_review' : p.previewFile;
        const file = await this.api.file(p.actor,taskId,revision,delivery,preview,
          p.previewFile ? p.target.interactionId : undefined,p.target.privateRef).catch(async error => {
          // Acceptance can commit between the status and file requests. Reopen only this exact approved artifact.
          if (!reviewItem || !preview || !(error instanceof ChannelApiError) || ![404,409].includes(error.status)) throw error;
          const now = await this.authorized(row);
          if (!now.allowed || now.status?.state!=='accepted') throw error;
          return this.api.file(p.actor,taskId,revision,delivery);
        });
        id = await this.transport.sendFile(p.actor, file, row.uuid, beforeSend);
      } else {
        const text = delivery.text || '';
        if (reviewItem && !longReviewText(delivery)) {
          id = await this.transport.sendCard(p.actor,{title:'工单成果',lines:[`工单 ${p.target.taskId} · 第 ${p.revision} 版`,text],markdownAt:1},row.uuid);
        } else if (!reviewItem && Buffer.byteLength(text) <= 8_000) {
          id = await this.transport.sendCard(p.actor,{title:'已验收的交付内容',lines:[text],markdownAt:0},row.uuid);
        } else {
          const bytes = Buffer.from(text);
          id = await this.transport.sendFile(p.actor, { filename: reviewItem ? fullTextFile(p.target.taskId,p.revision,delivery.id) : '工单交付.txt', mimeType: 'text/plain', size: bytes.length, body: Readable.from([bytes]) }, row.uuid, beforeSend);
        }
      }
    } else if (p.card) {
      id = await this.transport.sendCard(p.actor,p.card,row.uuid);
      // A replay can acknowledge the original pending body. Patch before recording this version as visible.
      if (row.attempted_at && p.gate?.kind==='reviewCard') await this.transport.updateCard(p.actor,id,p.card);
    } else throw new Error('Invalid outbox intent');
    if (!id) throw new Error('Missing channel receipt');
    await this.store.sent(row, id);
  }
}

export function createGateway(options: GatewayOptions, transport: FeishuTransport): Gateway {
  return new IntakeGateway(options, transport);
}
