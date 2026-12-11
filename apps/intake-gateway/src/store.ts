import { createHash, randomUUID } from 'node:crypto';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import type { Actor, ChannelCard, Conversation, IncomingEvent, IncomingMessage, UnscopedRecall } from './ports.js';
import type { Delivery, TaskStatus } from './control-plane.js';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item)).digest('hex');
export const accountKey = (chat: Pick<Conversation, 'appId' | 'tenantKey'>) => digest([chat.appId, chat.tenantKey]);
export const roomKey = (chat: Conversation) => digest([chat.appId, chat.tenantKey, chat.chatType, chat.chatId]);
export const conversation = (c: Conversation): Conversation => ({ appId: c.appId, tenantKey: c.tenantKey, chatId: c.chatId, chatType: c.chatType });
export const actorOf = (c: Conversation & { openId?: string }): Actor => ({ ...conversation(c), openId: c.openId || 'bot' });
export const sourceVersion = (m: IncomingMessage) => digest([m.text, m.attachments, m.documentUrls]);
export const taskAnchor = (taskId: string) => 'task/' + taskId;
export const interactionAnchor = (taskId: string, id: string) => 'interaction/' + taskId + '/' + id;
export const draftAnchor = (id: string) => 'draft/' + id;

export type StoredEvent = IncomingEvent | (Actor & {
  kind: 'pair'; eventId: string; occurredAt: string; messageId: string; codeDigest: string;
});

export interface QuestionTarget { taskId: string; interactionId: string; revision: number; privateRef?: string }
export interface Target extends Partial<QuestionTarget> { draftId?: string; sourceVersion?: string; closed?: boolean; reviewView?: string; reviewBody?: string }
export type ButtonAction =
  | { kind: 'progress'; taskId: string }
  | { kind: 'stop'; taskId: string; revision: number }
  | { kind: 'review'; taskId: string; revision: number; reviewId: string | null; decision: 'accept' | 'revise' }
  | (QuestionTarget & { kind: 'questionForm'; version: string; ownerAction: boolean; keys:string[] })
  | (QuestionTarget & { kind: 'openPrivateQuestion'; version: string })
  | { kind: 'draft'; id: string; version: number; command: 'toggle' | 'page' | 'open' | 'skip'; value?: string }
  | { kind: 'material'; sourceId: string; taskId: string; interactionId: string };

export type Gate =
  | { kind: 'draft'; id: string; version: number }
  | { kind: 'choice'; sourceId: string; taskIds: string[] }
  | { kind: 'state'; state: string; revision: number; reviewId?: string | null }
  | { kind: 'status'; state: string; revision: number }
  | { kind: 'interaction'; id: string; version: string }
  | { kind: 'reviewCard'; revision: number; reviewId: string | null }
  | { kind: 'reviewItem'; revision: number; reviewId: string | null; version: string }
  | { kind: 'reviewClosed'; revision: number; reviewId: string | null }
  | { kind: 'questionClosed'; id: string; revision: number }
  | { kind: 'manual' }
  | { kind: 'bound'; bindingId?: string; occurredAt?: string };

export interface Outgoing {
  actor: Actor;
  anchor: string;
  target?: Target;
  card?: ChannelCard;
  gate?: Gate;
  delivery?: Delivery;
  previewFile?: boolean;
  revision?: number;
  replaceMessageId?: string;
}

export interface Draft {
  id: string;
  binding_id: string | null;
  source: IncomingMessage;
  snapshot: { id: string; version: string }[];
  selected: string[];
  version: number;
  page: number;
  task_id: string | null;
}
export type DraftRecord = Omit<Draft, 'source'> & { source_id: string; source: IncomingMessage | null; expired: boolean };
export interface Candidate { source: IncomingMessage; version: string; suggested: boolean }
export interface TaskRow { task_id: string; owner: Actor; status: TaskStatus | null; generation: number }
export interface OutboxRow {
  operation: string; payload: Outgoing; uuid: string; attempted_at: Date | null;
  sent_id: string | null; attempts: number;
}
type Executor = Pick<PoolClient, 'query'>;

const schema = `
CREATE TABLE IF NOT EXISTS intake_gateway.chats (
  scope text PRIMARY KEY, account text NOT NULL, chat_id text NOT NULL, chat jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true, membership_at timestamptz, sync_at timestamptz NOT NULL,
  reconcile_until timestamptz, history_gap_at timestamptz, next_history_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(account,chat_id)
);
CREATE TABLE IF NOT EXISTS intake_gateway.private_chats (
  scope text PRIMARY KEY REFERENCES intake_gateway.chats(scope), account text NOT NULL, open_id text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS private_chat_owner ON intake_gateway.private_chats(account,open_id,verified_at DESC);
CREATE TABLE IF NOT EXISTS intake_gateway.private_questions (
  scope text NOT NULL REFERENCES intake_gateway.private_chats(scope), task_id text NOT NULL, interaction_id text NOT NULL,
  revision integer NOT NULL, private_ref text NOT NULL, PRIMARY KEY(task_id,interaction_id,revision,scope)
);
CREATE TABLE IF NOT EXISTS intake_gateway.inbox (
  seq bigserial PRIMARY KEY, account text NOT NULL, scope text NOT NULL, event_key text UNIQUE NOT NULL,
  payload jsonb, ready_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  finished_at timestamptz, error_class text
);
CREATE INDEX IF NOT EXISTS inbox_pending ON intake_gateway.inbox(account,ready_at,seq) WHERE finished_at IS NULL;
CREATE TABLE IF NOT EXISTS intake_gateway.unscoped_recalls (
  account text NOT NULL, chat_id text NOT NULL, message_id text NOT NULL, event_id text NOT NULL,
  occurred_at timestamptz NOT NULL, dispatched boolean NOT NULL DEFAULT false, PRIMARY KEY(account,chat_id,message_id)
);
CREATE TABLE IF NOT EXISTS intake_gateway.candidates (
  scope text NOT NULL, message_id text NOT NULL, version text NOT NULL, source jsonb,
  suggested boolean NOT NULL DEFAULT false, eligible boolean NOT NULL DEFAULT true, occurred_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL, withdrawn boolean NOT NULL DEFAULT false, adopted_at timestamptz,
  PRIMARY KEY(scope,message_id)
);
CREATE INDEX IF NOT EXISTS candidate_window ON intake_gateway.candidates(scope,occurred_at DESC);
CREATE TABLE IF NOT EXISTS intake_gateway.drafts (
  id uuid PRIMARY KEY, scope text NOT NULL, source_id text NOT NULL, source jsonb, snapshot jsonb NOT NULL,
  selected jsonb NOT NULL DEFAULT '[]', version integer NOT NULL DEFAULT 1, page integer NOT NULL DEFAULT 0,
  task_id text, binding_id text, expires_at timestamptz NOT NULL, UNIQUE(scope,source_id)
);
CREATE TABLE IF NOT EXISTS intake_gateway.tasks (
  task_id text PRIMARY KEY, account text NOT NULL, scope text NOT NULL, owner jsonb NOT NULL,
  status jsonb, generation integer NOT NULL DEFAULT 0, poll_at timestamptz,
  last_error text
);
CREATE INDEX IF NOT EXISTS task_poll ON intake_gateway.tasks(account,poll_at) WHERE poll_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS intake_gateway.messages (
  scope text NOT NULL, message_id text NOT NULL, anchor text, target jsonb NOT NULL,
  PRIMARY KEY(scope,message_id), UNIQUE(scope,anchor)
);
CREATE INDEX IF NOT EXISTS question_card_task ON intake_gateway.messages((target->>'taskId'))
  WHERE target ? 'interactionId' AND anchor LIKE 'interaction/%';
CREATE TABLE IF NOT EXISTS intake_gateway.thread_roots (
  scope text NOT NULL, message_id text NOT NULL, observed_at timestamptz NOT NULL, PRIMARY KEY(scope,message_id)
);
CREATE INDEX IF NOT EXISTS thread_roots_latest ON intake_gateway.thread_roots(scope,observed_at DESC);
CREATE TABLE IF NOT EXISTS intake_gateway.actions (
  ref uuid PRIMARY KEY, scope text NOT NULL, anchor text NOT NULL, signature text NOT NULL,
  owner_id text, action jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(scope,anchor,signature)
);
CREATE TABLE IF NOT EXISTS intake_gateway.outbox (
  seq bigserial PRIMARY KEY, operation text NOT NULL UNIQUE, account text NOT NULL, scope text NOT NULL,
  payload jsonb, uuid uuid NOT NULL UNIQUE, ready_at timestamptz NOT NULL DEFAULT now(),
  attempted_at timestamptz, sent_id text, attempts integer NOT NULL DEFAULT 0, state text NOT NULL DEFAULT 'pending',
  error_class text, finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_pending ON intake_gateway.outbox(account,ready_at,seq) WHERE state='pending';
CREATE INDEX IF NOT EXISTS outbox_sent_message ON intake_gateway.outbox(scope,sent_id) WHERE sent_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS intake_gateway.prepared (
  scope text NOT NULL, operation text NOT NULL, command jsonb NOT NULL, source_versions jsonb NOT NULL,
  expires_at timestamptz NOT NULL, PRIMARY KEY(scope,operation)
);
`;

const isPairCode = /^QZ-[0-9a-f]{12}$/i;
export function storedEvent(event: IncomingEvent): StoredEvent {
  if (event.kind === 'message' && isPairCode.test(event.text.trim())) {
    return { ...actorOf(event), kind: 'pair', messageId: event.messageId, eventId: event.eventId, occurredAt: event.occurredAt,
      codeDigest: createHash('sha256').update(event.text.trim().toUpperCase()).digest('hex') };
  }
  return event;
}

function dedupe(event: StoredEvent, legacyRoomScope = false): string {
  const key = event.kind === 'message' || event.kind === 'pair'
    ? ['message', event.messageId, event.kind === 'message' && event.edited ? sourceVersion(event) : 'original']
    : event.kind === 'recall' ? ['recall', event.messageId] : [event.kind, event.eventId];
  const scope = !legacyRoomScope && key[0] === 'message' ? accountKey(event) : roomKey(event);
  return digest([scope, ...key]);
}

export class GatewayStore {
  private readonly pool: Pool;

  constructor(databaseUrl: string, readonly account: string, readonly candidateTtlDays: number) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 6, connectionTimeoutMillis: 10_000, application_name: 'feishu-intake' });
    this.pool.on('error', () => console.warn('飞书接入数据库空闲连接中断'));
  }

  async rows<T extends QueryResultRow>(sql: string, values: unknown[] = [], client: Executor = this.pool): Promise<T[]> {
    return (await client.query<T>(sql, values)).rows;
  }
  async tx<T>(body: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const value = await body(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }
  async init() {
    await this.tx(async c => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('qizhi.intake_gateway.schema'))");
      const found = await c.query("SELECT to_regnamespace('intake_gateway') AS schema");
      if (!found.rows[0].schema) await c.query('CREATE SCHEMA intake_gateway');
      await c.query(schema);
    });
  }
  async close() { await this.pool.end(); }

  /** One durable queue consumer per verified application/tenant. Ingress stays concurrent. */
  async withLeader(body: () => Promise<void>) {
    const c = await this.pool.connect();
    try {
      const r = await c.query("SELECT pg_try_advisory_lock(hashtext('qizhi.intake_gateway.worker'),hashtext($1)) AS acquired", [this.account]);
      if (!r.rows[0].acquired) return;
      try { await body(); }
      finally { await c.query("SELECT pg_advisory_unlock(hashtext('qizhi.intake_gateway.worker'),hashtext($1))", [this.account]); }
    } finally { c.release(); }
  }

  async receive(raw: IncomingEvent) {
    if (raw.kind === 'message' && raw.fromBot) return;
    const event = storedEvent(raw);
    const scope = roomKey(event);
    await this.tx(async c => {
      const saved = await this.rows(
        `INSERT INTO intake_gateway.inbox(account,scope,event_key,payload)
         SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM intake_gateway.inbox WHERE event_key=$5)
         ON CONFLICT(event_key) DO NOTHING RETURNING seq`, [this.account, scope, dedupe(event), event, dedupe(event,true)], c);
      if (!saved.length) return;
      await c.query(`INSERT INTO intake_gateway.chats(scope,account,chat_id,chat,sync_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT(scope) DO NOTHING`, [scope, this.account, event.chatId, conversation(event), event.occurredAt]);
      if (event.chatType === 'p2p' && (event.kind === 'message' || event.kind === 'pair')) {
        await this.rememberPrivateOwner(event, c);
      }
      if (event.kind === 'message' && event.chatType === 'group' && (event.rootId || event.parentId)) {
        await c.query(`INSERT INTO intake_gateway.thread_roots(scope,message_id,observed_at) VALUES ($1,$2,$3)
          ON CONFLICT(scope,message_id) DO UPDATE SET observed_at=GREATEST(intake_gateway.thread_roots.observed_at,excluded.observed_at)`,
          [scope,event.rootId || event.parentId,event.occurredAt]);
      }
      if (event.kind === 'membership' && event.change !== 'rename') {
        await c.query(`UPDATE intake_gateway.chats SET active=$2,membership_at=$3,
          sync_at=GREATEST(sync_at,$3),reconcile_until=NULL
          WHERE scope=$1 AND (membership_at IS NULL OR membership_at<$3 OR (membership_at=$3 AND NOT $2))`,
          [scope, event.change === 'join', event.occurredAt]);
      }
      if (event.kind === 'recall') {
        await c.query(`INSERT INTO intake_gateway.candidates(scope,message_id,version,source,occurred_at,expires_at,withdrawn)
          VALUES ($1,$2,'',NULL,$3,$3::timestamptz+interval '30 days',true)
          ON CONFLICT(scope,message_id) DO UPDATE SET withdrawn=true,source=NULL`, [scope, event.messageId, event.occurredAt]);
        await c.query(`UPDATE intake_gateway.tasks t SET poll_at=now() FROM intake_gateway.messages m
          WHERE m.scope=$1 AND m.message_id=$2 AND m.target->>'taskId'=t.task_id AND t.account=$3
            AND t.status->>'state' IN ('awaiting_user_input','planned','running')
            AND m.anchor='interaction/' || t.task_id || '/' || (m.target->>'interactionId')`,
          [scope,event.messageId,this.account]);
      }
    });
  }

  async chat(chatId: string) {
    const [c] = await this.rows<{ chat: Conversation }>('SELECT chat FROM intake_gateway.chats WHERE account=$1 AND chat_id=$2', [this.account, chatId]);
    return c?.chat || null;
  }
  private async rememberPrivateOwner(actor: Actor, c: Executor) {
    const [known] = await this.rows(`INSERT INTO intake_gateway.private_chats(scope,account,open_id) VALUES ($1,$2,$3)
      ON CONFLICT(scope) DO UPDATE SET verified_at=now() WHERE intake_gateway.private_chats.open_id=excluded.open_id
      RETURNING scope`, [roomKey(actor),this.account,actor.openId], c);
    if (!known) throw new Error('飞书私聊与原接收人不匹配。');
  }
  async trustedPrivateChat(owner: Actor): Promise<string | undefined> {
    const [known] = await this.rows<{chat_id:string}>(`SELECT c.chat_id FROM intake_gateway.private_chats p
      JOIN intake_gateway.chats c ON p.scope=c.scope WHERE p.account=$1 AND p.open_id=$2 ORDER BY p.verified_at DESC LIMIT 1`,
      [this.account,owner.openId]);
    if (known) return known.chat_id;
    // Older databases kept the verified DM speaker on their original tasks.
    const [previous] = await this.rows<{chat_id:string}>(`SELECT c.chat_id FROM intake_gateway.tasks t
      JOIN intake_gateway.chats c ON c.scope=t.scope WHERE t.account=$1 AND t.owner->>'openId'=$2
        AND t.owner->>'chatType'='p2p' ORDER BY c.sync_at DESC LIMIT 1`, [this.account,owner.openId]);
    return previous?.chat_id;
  }
  async registerPrivateChat(actor: Actor) {
    if (actor.chatType !== 'p2p') throw new Error('此操作需要机器人单聊。');
    await this.tx(async c => {
      await c.query(`INSERT INTO intake_gateway.chats(scope,account,chat_id,chat,sync_at) VALUES ($1,$2,$3,$4,now())
        ON CONFLICT(scope) DO NOTHING`, [roomKey(actor),this.account,actor.chatId,conversation(actor)]);
      await this.rememberPrivateOwner(actor,c);
    });
  }
  async rememberPrivateQuestion(actor: Actor, target: QuestionTarget & {privateRef:string}) {
    await this.rows(`INSERT INTO intake_gateway.private_questions(scope,task_id,interaction_id,revision,private_ref)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT(task_id,interaction_id,revision,scope) DO UPDATE SET private_ref=excluded.private_ref`,
      [roomKey(actor),target.taskId,target.interactionId,target.revision,target.privateRef]);
  }
  async privateQuestions(taskId: string, revision: number) {
    return this.rows<{actor:Actor;interaction_id:string;private_ref:string}>(`SELECT c.chat || jsonb_build_object('openId',p.open_id) AS actor,
      q.interaction_id,q.private_ref FROM intake_gateway.private_questions q JOIN intake_gateway.private_chats p USING(scope)
      JOIN intake_gateway.chats c USING(scope) WHERE p.account=$1 AND q.task_id=$2 AND q.revision=$3`,
      [this.account,taskId,revision]);
  }
  async recallUnknown(e: UnscopedRecall) {
    await this.rows(`INSERT INTO intake_gateway.unscoped_recalls(account,chat_id,message_id,event_id,occurred_at)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [this.account, e.chatId, e.messageId, e.eventId, e.occurredAt]);
  }
  async dispatchRecalls() {
    const rows = await this.rows<{ chat: Conversation; message_id: string; event_id: string; occurred_at: Date }>(
      `SELECT h.chat,r.message_id,r.event_id,r.occurred_at FROM intake_gateway.unscoped_recalls r
        JOIN intake_gateway.chats h ON h.account=r.account AND h.chat_id=r.chat_id
        WHERE r.account=$1 AND NOT r.dispatched ORDER BY r.occurred_at LIMIT 50`, [this.account]);
    for (const r of rows) {
      await this.receive({ ...r.chat, kind: 'recall', eventId: r.event_id, messageId: r.message_id, occurredAt: r.occurred_at.toISOString() });
      await this.rows('UPDATE intake_gateway.unscoped_recalls SET dispatched=true WHERE account=$1 AND chat_id=$2 AND message_id=$3',
        [this.account, r.chat.chatId, r.message_id]);
    }
  }
  async isActive(chat: Conversation, at?: string) {
    const [row] = await this.rows(`SELECT active AND ($2::timestamptz IS NULL OR membership_at IS NULL OR membership_at<=$2) AS ok
      FROM intake_gateway.chats WHERE scope=$1`, [roomKey(chat), at || null]);
    return Boolean(row?.ok);
  }
  async wasWithdrawn(chat: Conversation, messageId: string) {
    return (await this.rows(`SELECT 1 FROM intake_gateway.candidates WHERE scope=$1 AND message_id=$2 AND withdrawn
      UNION ALL SELECT 1 FROM intake_gateway.unscoped_recalls WHERE account=$3 AND chat_id=$4 AND message_id=$2 LIMIT 1`,
      [roomKey(chat), messageId, this.account, chat.chatId])).length > 0;
  }
  async invalidate(chat: Conversation, messageId: string) {
    await this.rows('UPDATE intake_gateway.candidates SET withdrawn=true,source=NULL WHERE scope=$1 AND message_id=$2', [roomKey(chat), messageId]);
  }
  async saveCandidate(m: IncomingMessage, suggested: boolean, eligible = true) {
    await this.rows(`INSERT INTO intake_gateway.candidates(scope,message_id,version,source,suggested,eligible,occurred_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz+$8::int*interval '1 day')
      ON CONFLICT(scope,message_id) DO UPDATE SET source=excluded.source,version=excluded.version,suggested=excluded.suggested,
       occurred_at=excluded.occurred_at,expires_at=excluded.expires_at,
       adopted_at=CASE WHEN intake_gateway.candidates.version=excluded.version THEN intake_gateway.candidates.adopted_at END
      WHERE NOT intake_gateway.candidates.withdrawn AND intake_gateway.candidates.occurred_at<=excluded.occurred_at`,
      [roomKey(m), m.messageId, sourceVersion(m), m, suggested, eligible, m.occurredAt, this.candidateTtlDays]);
  }
  async candidates(chat: Conversation, ids?: string[], before?: string): Promise<Candidate[]> {
    return this.rows<Candidate>(`SELECT source,version,suggested FROM (
      SELECT source,version,suggested,occurred_at,message_id FROM intake_gateway.candidates
      WHERE scope=$1 AND NOT withdrawn AND expires_at>now() AND source IS NOT NULL
       AND (($2::text[] IS NULL AND eligible AND adopted_at IS NULL) OR message_id=ANY($2)) AND ($3::timestamptz IS NULL OR occurred_at<=$3)
      ORDER BY occurred_at DESC,message_id LIMIT 100
      ) recent ORDER BY suggested DESC,occurred_at DESC,message_id`, [roomKey(chat), ids ?? null, before || null]);
  }
  async draft(chat: Conversation, id: string) {
    return (await this.rows<Draft>(`SELECT * FROM intake_gateway.drafts WHERE scope=$1 AND id=$2 AND source IS NOT NULL AND expires_at>now()`, [roomKey(chat), id]))[0];
  }
  async draftRecord(chat: Conversation, id: { id: string } | { sourceId: string }) {
    const column = 'id' in id ? 'id' : 'source_id';
    return (await this.rows<DraftRecord>(`SELECT *,expires_at<=now() AS expired FROM intake_gateway.drafts WHERE scope=$1 AND ${column}=$2`,
      [roomKey(chat), 'id' in id ? id.id : id.sourceId]))[0];
  }
  async newDraft(m: IncomingMessage, items: Candidate[], bindingId?: string) {
    const [draft] = await this.rows<DraftRecord>(`INSERT INTO intake_gateway.drafts(id,scope,source_id,source,snapshot,expires_at,binding_id)
      VALUES ($1,$2,$3,$4,$5,now()+$6::int*interval '1 day',$7)
      ON CONFLICT(scope,source_id) DO UPDATE SET source_id=excluded.source_id RETURNING *,expires_at<=now() AS expired`,
      [randomUUID(), roomKey(m), m.messageId, m, JSON.stringify(items.map(c => ({ id: c.source.messageId, version: c.version }))), this.candidateTtlDays, bindingId || null]);
    return draft;
  }
  async editDraft(chat: Conversation, draft: Draft, selected: string[], page: number) {
    return (await this.rows<Draft>(`UPDATE intake_gateway.drafts SET selected=$4,page=$5,version=version+1
      WHERE scope=$1 AND id=$2 AND version=$3 AND task_id IS NULL RETURNING *`,
      [roomKey(chat), draft.id, draft.version, JSON.stringify(selected), page]))[0];
  }
  async rememberTask(owner: Actor, taskId: string, sourceMessageId?: string, draftId?: string, adopted: string[] = [], op?: string) {
    await this.tx(async c => {
      await c.query(`INSERT INTO intake_gateway.chats(scope,account,chat_id,chat,sync_at) VALUES ($1,$2,$3,$4,now())
        ON CONFLICT(scope) DO NOTHING`, [roomKey(owner), this.account, owner.chatId, conversation(owner)]);
      await c.query(`INSERT INTO intake_gateway.tasks(task_id,account,scope,owner,poll_at)
        VALUES ($1,$2,$3,$4,now()) ON CONFLICT(task_id) DO NOTHING`, [taskId, this.account, roomKey(owner), owner]);
      if (sourceMessageId) await this.link(owner, sourceMessageId, { taskId }, null, c);
      if (draftId) await c.query('UPDATE intake_gateway.drafts SET task_id=$3 WHERE scope=$1 AND id=$2', [roomKey(owner), draftId, taskId]);
      if (adopted.length) await c.query('UPDATE intake_gateway.candidates SET adopted_at=now() WHERE scope=$1 AND message_id=ANY($2)', [roomKey(owner), adopted]);
      if (op) await c.query('DELETE FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2', [roomKey(owner), op]);
    });
  }
  async task(chat: Conversation, id: string) {
    return (await this.rows<TaskRow>('SELECT * FROM intake_gateway.tasks WHERE scope=$1 AND task_id=$2', [roomKey(chat), id]))[0];
  }
  async sourceTask(chat: Conversation, id: string) {
    return (await this.rows<TaskRow>('SELECT * FROM intake_gateway.tasks WHERE account=$1 AND task_id=$2', [accountKey(chat),id]))[0];
  }
  async questionCards(owner: Actor, taskId: string) {
    return this.rows<{actor:Actor;target:Target;anchor:string}>(`SELECT c.chat || jsonb_build_object('openId',$3::text) AS actor,
      m.target,m.anchor FROM intake_gateway.messages m JOIN intake_gateway.chats c USING(scope)
      WHERE c.account=$1 AND m.target->>'taskId'=$2 AND m.target ? 'interactionId' AND m.anchor LIKE 'interaction/%'
        AND m.anchor='interaction/' || $2 || '/' || (m.target->>'interactionId')
        AND (m.scope=$4 OR m.target ? 'privateRef') AND NOT (m.target @> '{"closed":true}')`,
      [this.account,taskId,owner.openId,roomKey(owner)]);
  }
  async link(chat: Conversation, messageId: string, target: Target, anchor: string | null = null, client?: Executor) {
    await this.rows(`INSERT INTO intake_gateway.messages(scope,message_id,anchor,target) VALUES ($1,$2,$3,$4)
      ON CONFLICT(scope,message_id) DO UPDATE SET target=excluded.target,anchor=COALESCE(excluded.anchor,intake_gateway.messages.anchor)`,
      [roomKey(chat), messageId, anchor, target], client);
  }
  async byMessage(chat: Conversation, ids: string[]) {
    return (await this.rows<{ target: Target; anchor: string | null }>(`SELECT target,anchor FROM intake_gateway.messages
      WHERE scope=$1 AND message_id=ANY($2) ORDER BY array_position($2::text[],message_id) LIMIT 1`, [roomKey(chat), ids]))[0];
  }
  async anchorLink(chat: Conversation, anchor: string) {
    return (await this.rows<{message_id:string; target:Target}>(
      'SELECT message_id,target FROM intake_gateway.messages WHERE scope=$1 AND anchor=$2',[roomKey(chat),anchor]))[0];
  }
  async byAnchor(chat: Conversation, anchor: string) {
    return (await this.anchorLink(chat,anchor))?.message_id;
  }
  async hasLegacyDelivery(chat: Conversation, taskId: string, revision: number) {
    const prefix = `deliver/${taskId}/${revision}/%`;
    return (await this.rows(`SELECT 1 FROM intake_gateway.messages WHERE scope=$1 AND anchor LIKE $2
      UNION ALL SELECT 1 FROM intake_gateway.outbox WHERE scope=$1 AND state IN ('pending','uncertain','blocked')
        AND payload->>'anchor' LIKE $2 LIMIT 1`,[roomKey(chat),prefix])).length>0;
  }
  async questionCardToReplace(chat: Conversation, anchor: string) {
    const [row] = await this.rows<{message_id:string}>(`SELECT m.message_id FROM intake_gateway.messages m
      WHERE m.scope=$1 AND m.anchor=$2 AND NOT (m.target @> '{"closed":true}') AND (
        EXISTS (SELECT 1 FROM intake_gateway.outbox o WHERE o.scope=m.scope AND o.sent_id=m.message_id
          AND o.state='done' AND LEAST(o.attempted_at,o.finished_at)<=now()-interval '14 days')
        OR EXISTS (SELECT 1 FROM intake_gateway.candidates c WHERE c.scope=m.scope AND c.message_id=m.message_id AND c.withdrawn)
        OR EXISTS (SELECT 1 FROM intake_gateway.unscoped_recalls r WHERE r.account=$3 AND r.chat_id=$4 AND r.message_id=m.message_id))`,
      [roomKey(chat),anchor,this.account,chat.chatId]);
    return row?.message_id;
  }
  async visibleInteractions(chat: Conversation) {
    const rows = await this.rows<{ target: Target; status: TaskStatus }>(`SELECT m.target,t.status FROM intake_gateway.messages m
      JOIN intake_gateway.tasks t ON t.scope=m.scope AND t.task_id=m.target->>'taskId'
      WHERE m.scope=$1 AND m.anchor='interaction/' || t.task_id || '/' || (m.target->>'interactionId')
        AND t.status->>'state'='awaiting_user_input'`, [roomKey(chat)]);
    return rows.flatMap(({ target, status }) => status.interactions.filter(i => i.id === target.interactionId).map(i => ({ taskId: status.taskId, interaction: i })));
  }
  async threadRoots(chat: Conversation) {
    if (chat.chatType !== 'group') return { ids: [] as string[], complete: true };
    const items = await this.rows<{ message_id: string }>(`WITH roots AS (
      SELECT m.message_id,CASE WHEN t.poll_at IS NOT NULL THEN 0 ELSE 2 END AS priority,'-infinity'::timestamptz AS observed_at
      FROM intake_gateway.messages m JOIN intake_gateway.tasks t ON t.scope=m.scope AND t.task_id=m.target->>'taskId'
      WHERE m.scope=$1 AND (m.anchor LIKE 'interaction/%' OR m.anchor LIKE 'task/%')
      UNION ALL SELECT message_id,1 AS priority,observed_at FROM intake_gateway.thread_roots WHERE scope=$1)
      SELECT message_id FROM roots GROUP BY message_id ORDER BY min(priority),max(observed_at) DESC,message_id LIMIT 51`, [roomKey(chat)]);
    return { ids: items.slice(0,50).map(r => r.message_id), complete: items.length <= 50 };
  }
  async button(chat: Conversation, anchor: string, action: ButtonAction, ownerId?: string): Promise<string> {
    const [row] = await this.rows<{ ref: string }>(`INSERT INTO intake_gateway.actions(ref,scope,anchor,signature,owner_id,action)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(scope,anchor,signature) DO UPDATE SET signature=excluded.signature RETURNING ref`,
      [randomUUID(), roomKey(chat), anchor, digest([action, ownerId || null]), ownerId || null, action]);
    return row.ref;
  }
  async action(event: Extract<IncomingEvent, { kind: 'action' }>) {
    if (!/^[0-9a-f-]{36}$/i.test(event.actionRef)) return undefined;
    const [row] = await this.rows<{ action: ButtonAction; owner_id: string | null; anchor: string }>(`SELECT a.action,a.owner_id,a.anchor FROM intake_gateway.actions a
      JOIN intake_gateway.messages m ON m.scope=a.scope AND m.anchor=a.anchor
      WHERE a.scope=$1 AND a.ref::text=$2 AND m.message_id=$3
        AND (a.action->>'kind'<>'review' OR NOT (m.target @> '{"closed":true}'))`, [roomKey(event), event.actionRef, event.messageId]);
    if (row && (row.action.kind==='questionForm' || row.action.kind==='openPrivateQuestion') &&
        await this.questionCardToReplace(event,row.anchor)===event.messageId) return undefined;
    return row;
  }
  async enqueue(key: string, payload: Outgoing) {
    await this.rows(`INSERT INTO intake_gateway.outbox(operation,account,scope,payload,uuid) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT(operation) DO NOTHING`, [digest([roomKey(payload.actor), key]), this.account, roomKey(payload.actor), payload, randomUUID()]);
  }
  async sent(row: OutboxRow, messageId: string) {
    const p = row.payload;
    await this.tx(async c => {
      if (p.replaceMessageId && p.replaceMessageId!==messageId) {
        await c.query('UPDATE intake_gateway.messages SET anchor=NULL WHERE scope=$1 AND anchor=$2 AND message_id=$3',
          [roomKey(p.actor),p.anchor,p.replaceMessageId]);
        if (p.actor.chatType==='group') await c.query(`INSERT INTO intake_gateway.thread_roots(scope,message_id,observed_at) VALUES ($1,$2,now())
          ON CONFLICT(scope,message_id) DO UPDATE SET observed_at=now()`,[roomKey(p.actor),p.replaceMessageId]);
      }
      if (p.card || p.delivery) await this.link(p.actor, messageId, p.target || {}, p.anchor, c);
      if ((p.gate?.kind==='reviewCard' || p.gate?.kind==='reviewItem') && p.target?.taskId) {
        await c.query('UPDATE intake_gateway.tasks SET poll_at=now() WHERE scope=$1 AND task_id=$2',[roomKey(p.actor),p.target.taskId]);
      }
      await c.query(`UPDATE intake_gateway.outbox SET sent_id=$2,state=$3,ready_at=now(),
        finished_at=CASE WHEN $3='done' THEN now() END,payload=CASE WHEN $3='done' THEN NULL ELSE payload END
        WHERE operation=$1`, [row.operation, messageId, p.delivery && !p.previewFile && p.gate?.kind!=='reviewItem' ? 'pending' : 'done']);
    });
  }
  async finishOut(operation: string, state: 'done' | 'stale' | 'uncertain' | 'blocked') {
    await this.rows(`UPDATE intake_gateway.outbox SET state=$2,finished_at=now(),
      payload=CASE WHEN $2 IN ('done','stale') THEN NULL ELSE payload END WHERE operation=$1`, [operation, state]);
  }
  async finishIn(seq: string) {
    await this.rows('UPDATE intake_gateway.inbox SET finished_at=now(),payload=NULL WHERE seq=$1', [seq]);
  }
  async cleanup() {
    await this.rows(`UPDATE intake_gateway.candidates c SET source=NULL FROM intake_gateway.chats h
      WHERE c.scope=h.scope AND h.account=$1 AND c.expires_at<=now() AND c.source IS NOT NULL`, [this.account]);
    await this.rows(`UPDATE intake_gateway.drafts d SET source=NULL,snapshot='[]',selected='[]' FROM intake_gateway.chats h
      WHERE d.scope=h.scope AND h.account=$1 AND d.expires_at<=now() AND d.source IS NOT NULL`, [this.account]);
    await this.rows(`DELETE FROM intake_gateway.prepared p USING intake_gateway.chats h
      WHERE p.scope=h.scope AND h.account=$1 AND p.expires_at<now()`, [this.account]);
    await this.rows(`UPDATE intake_gateway.outbox o SET state='stale',payload=NULL,finished_at=now()
      WHERE o.account=$1 AND o.state IN ('pending','blocked','uncertain') AND (
        (o.payload->'gate'->>'kind'='draft' AND NOT EXISTS (SELECT 1 FROM intake_gateway.drafts d
          WHERE d.scope=o.scope AND d.id::text=o.payload->'gate'->>'id' AND d.expires_at>now()))
        OR (o.payload->'gate'->>'kind'='choice' AND NOT EXISTS (SELECT 1 FROM intake_gateway.candidates c
          WHERE c.scope=o.scope AND c.message_id=o.payload->'gate'->>'sourceId' AND NOT c.withdrawn AND c.expires_at>now())))`, [this.account]);
  }
}
