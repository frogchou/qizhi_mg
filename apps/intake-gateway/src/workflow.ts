import { Readable } from 'node:stream';
import type { Actor, ChannelCard, Conversation, FeishuTransport, IncomingEvent, IncomingMessage } from './ports.js';
import { FeishuResourceError } from './ports.js';
import { ChannelApiError, type CandidateInput, type ChannelApi, type CreateCommand, type GroupCapability, type Interaction, type MaterialCommand, type TaskResult, type TaskStatus } from './control-plane.js';
import { questionFields, readQuestionForm } from './question-form.js';
import { formKeys, privateGroupQuestion, questionPage, questionTitle, QuestionWorkflow } from './question-workflow.js';
import { actorOf, digest, draftAnchor, roomKey, sourceVersion, taskAnchor, type ButtonAction, type Candidate, type Draft, type DraftRecord, type GatewayStore, type Outgoing, type StoredEvent } from './store.js';

const unbound = '本次未创建工单。请先在栖知完成飞书绑定，再重新发送需求。';
const pageSize = 5;
const states: Record<string, string> = {
  received: '已收件', planning: '正在规划', planned: '已规划', assembly_preparing: '正在准备',
  running: '执行中', awaiting_user_input: '等待补充', awaiting_review: '待验收',
  accepted: '已验收', planning_failed: '规划失败', failed: '执行失败', stopping: '正在停止', cancelled: '已停止',
};
export const terminal = (s: string) => ['accepted', 'planning_failed', 'failed', 'cancelled'].includes(s);
export const stateLabel = (s: string) => states[s] || '处理中';
export const commandKey = (chat: Actor, kind: string, source: string) => digest([roomKey(chat), chat.openId, kind, source]);
const compact = (s: string, size = 120) => s.length > size ? s.slice(0, size - 1) + '…' : s;
export function reviewPreview(status: TaskStatus): Pick<ChannelCard,'lines'|'markdownAt'> {
  const lines = [`工单 ${status.taskId} · 第 ${status.revision} 版`];
  if (!status.preview) return {lines:[...lines,'请发起人在栖知查看本版交付内容。'],markdownAt:undefined};
  if (status.preview.length <= 3000) return {lines:[...lines,status.preview],markdownAt:1};
  const excerpt = status.preview.slice(0,3000).replace(/[\uD800-\uDBFF]$/u,'');
  const lineEnd = status.preview.lastIndexOf('\n',excerpt.length);
  if (lineEnd > 0) {
    lines.push(excerpt.slice(0,lineEnd));
    // Preserve a long paragraph after a short heading without interpreting a cut-off link or tag.
    if (lineEnd < excerpt.length / 2) lines.push(excerpt.slice(lineEnd+1));
  } else lines.push(excerpt);
  lines.push('此处展示节选，完整内容可在栖知「交付成果」查看。');
  return {lines,markdownAt:lineEnd > 0 ? 1 : undefined};
}
const preview = (m: IncomingMessage) => [m.text, ...m.attachments.map(a => a.filename), ...m.documentUrls.filter(u => !m.text.includes(u))].filter(Boolean).join(' ');
const progress = /^(?:查询?进度|查看进度|工单进度|查状态|进度)(?:\s+([\w-]+))?[?？。！!]?$/u;
const materialCue = /^(?:补(?:交|充|料)|提供(?:资料|材料)|资料[：:]|材料[：:]|回答\s)/u;
export function suggested(m: IncomingMessage) {
  return Boolean(m.attachments.length || m.documentUrls.length || m.parentId || m.rootId || /https?:\/\/|确认|确定|决定|定稿|结论|最终|截止|改到|改为|达成|约定/.test(m.text));
}
function related(m: IncomingMessage, i: Interaction) {
  const text = m.text.trim().toLowerCase();
  return [i.title, ...i.fields].some(name => {
    const label = name.trim().toLowerCase();
    if (label.length < 2) return false;
    return m.attachments.some(a => a.filename.toLowerCase().includes(label)) ||
      (text.startsWith(label) && /^[:：=]/.test(text.slice(label.length).trimStart())) ||
      (text.includes(label) && (materialCue.test(text) || /https?:\/\//.test(text)));
  });
}
export function datasetScope(text: string) {
  const directive = /(?:^|\n)[ \t]*知识库[ \t]*IDs?[ \t]*[：:][ \t]*([\s\S]*)$/i.exec(text);
  if (!directive) return undefined;
  const selection = directive[1].trim();
  if (selection === '无') return [];
  const ids = [...new Set(selection.split(/[\s,，]+/))];
  return ids.length <= 128 && ids.every(id => /^[a-z\d_-]+(?::[a-z\d_-]+)?$/i.test(id) && id.length <= 160) ? ids : null;
}
type ReceivedAction = Extract<IncomingEvent, { kind: 'action' }>;
type Button = NonNullable<ChannelCard['buttons']>[number];
type KnownTarget = { taskId: string; interaction: Interaction };

export class Workflow {
  capability: GroupCapability = 'unverified';
  private readonly questions: QuestionWorkflow;
  constructor(readonly db: GatewayStore, readonly api: ChannelApi, readonly transport: FeishuTransport) {
    this.questions = new QuestionWorkflow(db,api,transport);
  }

  async note(actor: Actor, key: string, title: string, lines: string[], options: Partial<Outgoing> = {}) {
    await this.db.enqueue(key, { actor: actorOf(actor), anchor: key, card: { title, lines }, ...options });
  }
  private async button(actor: Actor, anchor: string, label: string, action: ButtonAction, ownerId?: string, style?: Button['style']): Promise<Button> {
    return { label, ref: await this.db.button(actor, anchor, action, ownerId), style };
  }
  private async welcome(actor: Actor, activation: string) {
    const received = this.capability === 'available' ? '已接收全群消息。' :
      this.capability === 'mention_only' ? '当前只能接收 @ 机器人的消息。' : '全群消息权限尚未核实。';
    const anchor = 'welcome/' + activation;
    await this.note(actor, anchor + '/' + this.capability, '栖知已加入本群', [
      received, '@ 机器人并写下需求即可开单。开单前请在栖知绑定飞书。回复指定待补卡可直接给该单补资料。',
      '群内讨论、链接和附件可成为近期候选。由发起人勾选后才会进入本群共享记忆。',
      '如需从普通讨论中补选，请在需求中写“从近期群消息选资料”。',
    ], { anchor });
  }
  async handle(event: StoredEvent) {
    const actor = actorOf(event);
    if (event.kind === 'membership') {
      const active = await this.api.group(actor, event.change === 'rename' ? 'seen' : event.change, event.occurredAt, event.displayName);
      if (active && event.change === 'join' && await this.db.isActive(event, event.occurredAt)) {
        await this.welcome(actor, new Date(event.occurredAt).toISOString());
      }
      return;
    }
    if (event.kind === 'recall') {
      if (event.chatType === 'group' && await this.db.isActive(event)) await this.api.group(actor, 'seen', event.occurredAt);
      await this.api.retract(actor, event.messageId);
      return;
    }
    if (!await this.db.isActive(event, event.occurredAt)) return;
    if (event.chatType === 'group') {
      if (!await this.api.group(actor, 'seen', event.occurredAt)) return;
      const [chat] = await this.db.rows<{ membership_at: Date | null }>('SELECT membership_at FROM intake_gateway.chats WHERE scope=$1', [roomKey(actor)]);
      await this.welcome(actor, chat.membership_at?.toISOString() || 'first');
    }
    if (event.kind === 'action') return this.onAction(event);
    if (await this.db.wasWithdrawn(event, event.messageId)) return;
    if (event.kind === 'pair') {
      if (event.chatType === 'group') return this.note(actor, event.eventId, '请私聊机器人配对', ['请在栖知重新获取配对码，并在机器人单聊中发送。']);
      await this.api.bind(actor, event.codeDigest);
      return this.note(actor, event.eventId, '已提交配对', [
        `飞书企业：${actor.tenantKey}`, `飞书用户 ID：${actor.openId}`,
        '请回到生成配对码的栖知账号，核对以上企业和用户 ID 后确认绑定。配对码只需提交一次。',
      ]);
    }
    if (event.edited) {
      const [previous] = await this.db.candidates(event, [event.messageId]);
      const link = await this.db.byMessage(event, [event.messageId]);
      const priorVersions = new Set([previous?.version, link?.target.sourceVersion]);
      for (const version of priorVersions) {
        if (version && version !== sourceVersion(event)) await this.api.retract(actor, event.messageId, version);
      }
      if (previous && previous.version !== sourceVersion(event)) await this.db.saveCandidate(event, suggested(event));
      if (!previous && !link && event.chatType === 'group' && !event.mentionsBot && preview(event)) {
        await this.db.saveCandidate(event, suggested(event));
      }
      return;
    }
    await this.onMessage(event);
  }

  private async onMessage(m: IncomingMessage) {
    const actor = actorOf(m);
    const prior = await this.db.byMessage(m, [m.messageId]);
    if (prior?.target.taskId) return;
    const materialOp = commandKey(actor, 'material', m.messageId);
    const [prepared] = await this.db.rows<{ command: MaterialCommand }>('SELECT command FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2', [roomKey(m), materialOp]);
    if (prepared) return this.finishMaterial(m, prepared.command, true);
    const existing = await this.db.draftRecord(m, { sourceId: m.messageId });
    if (existing) return this.resumeDraft(actor, existing);
    const parent = await this.db.byMessage(m, [m.parentId, m.rootId].filter((v): v is string => !!v));
    const target = parent?.target;
    const query = progress.exec(m.text.trim());
    if (query) {
      let taskId = target?.taskId || query[1];
      if (!taskId && m.chatType === 'p2p') {
        const active = await this.db.rows<{ task_id: string }>(`SELECT task_id FROM intake_gateway.tasks WHERE scope=$1 AND owner->>'openId'=$2
          AND (status IS NULL OR status->>'state' NOT IN ('accepted','cancelled','failed','planning_failed')) LIMIT 2`, [roomKey(m), m.openId]);
        if (active.length === 1) taskId = active[0].task_id;
      }
      return this.onProgress(actor, taskId, m.eventId);
    }
    if (target?.interactionId && target.taskId) return this.routeMaterial(m,target.taskId,target.interactionId,target.revision,target.privateRef);
    if (target?.taskId) {
      const status = await this.api.status(actor, target.taskId);
      const current = status.interactions;
      if (current.length === 1 && !parent?.anchor?.startsWith('review/') && (related(m,current[0]) ||
          materialCue.test(m.text.trim()) || m.attachments.length || m.documentUrls.length)) return this.routeMaterial(m, target.taskId, current[0].id);
      if (current.length) return this.chooseMaterial(m, current.map(interaction => ({ taskId: status.taskId, interaction })));
      return this.note(actor, m.eventId, '本单当前没有待补项', ['可以回复本卡发送“查进度”。'], { target: { taskId: status.taskId }, gate: { kind: 'manual' } });
    }
    if (target?.draftId) return this.note(actor, m.eventId, '请使用建单草稿上的按钮', ['由发起人选择本次采用的资料或跳过。']);
    const appropriate = await this.db.visibleInteractions(m);
    const matches = appropriate.filter(c => related(m, c.interaction));
    const material = materialCue.test(m.text.trim());
    if (matches.length === 1 && (!m.mentionsBot || material)) return this.routeMaterial(m, matches[0].taskId, matches[0].interaction.id);
    if ((matches.length > 1 || material || m.attachments.length > 0 || m.documentUrls.length > 0) &&
        appropriate.length && (!m.mentionsBot || material)) return this.chooseMaterial(m, matches.length ? matches : appropriate);
    if (m.chatType === 'group' && !m.mentionsBot) {
      if (preview(m)) await this.db.saveCandidate(m, suggested(m));
      return;
    }
    if (!preview(m)) return;
    const identity = await this.api.identity(actor, m.occurredAt);
    if (!identity.bound) return this.note(actor, 'unbound/' + m.messageId, '请先绑定飞书', [unbound]);
    if (datasetScope(m.text) === null) {
      return this.note(actor, m.eventId, '请检查知识库 ID', ['在末行填写“知识库 ID：库 ID”，多个 ID 用逗号分隔。删除这行即可使用账号已获授权的知识库。']);
    }
    const recent = m.chatType === 'group' ? await this.db.candidates(m, undefined, m.occurredAt) : [];
    const browse = /从近期群消息选资料/.test(m.text) || recent.some(c => c.suggested);
    const draft = await this.db.newDraft(m, browse ? recent : [], identity.bindingId);
    return this.resumeDraft(actor,draft);
  }

  private async resumeDraft(actor: Actor, record: DraftRecord): Promise<void> {
    if (record.task_id) return;
    if (record.expired || !record.source) return this.expiredDraft(actor, record.id, record.source_id);
    const draft = { ...record, source:record.source };
    if (draft.snapshot.length) await this.showDraft(draft);
    else await this.open(draft, []);
  }
  private async expiredDraft(actor: Actor, id: string, sourceId: string) {
    const op = commandKey(actor, 'create', sourceId);
    const result = await this.api.result(actor, op);
    if (!result) {
      return this.note(actor, 'expired/' + op, '开单草稿已到期', ['本次未创建工单，请重新发送需求。']);
    }
    const [saved] = await this.db.rows<{ command: CreateCommand }>('SELECT command FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2', [roomKey(actor), op]);
    const selected = (saved?.command.candidates || []).map(c => c.messageId);
    await this.note(actor, 'recovered/' + op, '已找回原工单', [`工单 ${result.taskId} 已创建。`],
      { anchor: draftAnchor(id), target:{taskId:result.taskId}, gate:{kind:'manual'} });
    await this.db.rememberTask(actor, result.taskId, sourceId, id, selected, op);
    await this.project(actor, await this.api.status(actor,result.taskId,true));
  }

  private async onProgress(actor: Actor, taskId: string | undefined, eventId: string) {
    if (!taskId || !await this.db.task(actor, taskId)) return this.note(actor, eventId, '请指定要查看的工单', ['请回复本会话的工单卡发送“查进度”，或点击卡片上的“查进度”。']);
    const status = await this.api.status(actor, taskId);
    await this.note(actor, 'progress/' + eventId, '工单进度', this.progressLines(status,actor), { target: { taskId }, gate: { kind: 'manual' } });
  }
  progressLines(status: TaskStatus, actor?: Conversation) {
    return [`工单 ${status.taskId} · ${stateLabel(status.state)}`, ...status.interactions.map(i => questionTitle(actor,i))];
  }

  private async onAction(event: ReceivedAction) {
    const actor = actorOf(event);
    const row = await this.db.action(event);
    if (!row) return this.note(actor, event.eventId, '操作已失效', ['请回到原会话使用当前卡片。']);
    if (row.owner_id && row.owner_id !== event.openId) return this.note(actor, event.eventId, '此操作仅限发起人', ['请由原发起人在原会话操作。']);
    const a = row.action;
    if (a.kind === 'openPrivateQuestion') return this.questions.open(event,a);
    if (a.kind === 'questionForm') return this.submitQuestion(event,a);
    if (a.kind === 'progress') return this.onProgress(actor, a.taskId, event.eventId);
    if (a.kind === 'stop') {
      try {
        await this.api.stop(actor, a.taskId, a.revision, event.occurredAt);
      } catch (error) {
        if (!(error instanceof ChannelApiError && error.status === 409)) throw error;
        const latest = await this.api.status(actor, a.taskId, true);
        const message = latest.state === 'stopping' ? '正在等待执行节点退出，可在工单主卡上重试停止。' : '请查看最新工单卡。';
        await this.note(actor, event.eventId, '工单状态已更新', [...this.progressLines(latest,actor),message],
          { target: { taskId: a.taskId }, gate: { kind: 'manual' } });
      }
      await this.db.rows('UPDATE intake_gateway.tasks SET poll_at=now() WHERE task_id=$1 AND scope=$2', [a.taskId, roomKey(actor)]);
      return;
    }
    if (a.kind === 'review') {
      const decision = { ...a, operationKey: commandKey(actor, 'review', event.actionRef), message: event.input?.trim() || undefined };
      if (a.decision === 'revise' && !decision.message) return this.note(actor, event.eventId, '请填写修改意见', ['填写验收卡上的修改意见后，点击“要求修改”。']);
      await this.api.review(actor, { taskId: a.taskId, decision: a.decision, revision: a.revision, reviewId: a.reviewId, operationKey: decision.operationKey, message: decision.message });
      await this.db.rows('UPDATE intake_gateway.tasks SET poll_at=now() WHERE task_id=$1 AND scope=$2', [a.taskId, roomKey(actor)]);
      return this.note(actor, 'review/' + event.actionRef, a.decision === 'accept' ? '已验收本版' : '已提交修改意见', [`工单 ${a.taskId} · 第 ${a.revision} 版`], { target: { taskId: a.taskId }, gate: { kind: 'manual' } });
    }
    if (a.kind === 'material') {
      const [source] = await this.db.candidates(actor, [a.sourceId]);
      if (!source || source.source.openId !== event.openId) return this.note(actor, event.eventId, '资料引用已失效', ['请重新回复目标待补卡并发送资料。']);
      return this.routeMaterial(source.source, a.taskId, a.interactionId);
    }
    const record = await this.db.draftRecord(actor, { id:a.id });
    if (!record) return this.note(actor, event.eventId, '草稿已到期', ['请重新发送需求。']);
    if (record.expired || !record.source) return this.expiredDraft(actor, record.id, record.source_id);
    const draft = { ...record, source:record.source };
    if (draft.source.openId !== actor.openId) return this.note(actor, event.eventId,'此操作仅限发起人',['请由原发起人在原会话操作。']);
    if (draft.task_id) return this.onProgress(actor, draft.task_id, event.eventId);
    const identity = await this.api.identity(actor, draft.source.occurredAt);
    if (!identity.bound || (draft.binding_id && draft.binding_id !== identity.bindingId)) return this.note(actor, event.eventId, '绑定已变化', [unbound]);
    if (a.version !== draft.version) {
      await this.showDraft(draft);
      return this.note(actor, event.eventId, '草稿已更新', ['请使用最新草稿上的选项。']);
    }
    if (a.command === 'open' || a.command === 'skip') return this.open(draft, a.command === 'skip' ? [] : draft.selected);
    const selected = new Set(draft.selected);
    let page = draft.page;
    if (a.command === 'page') page = Number(a.value);
    else if (a.value && draft.snapshot.some(v => v.id === a.value)) {
      if (selected.has(a.value)) selected.delete(a.value);
      else if (selected.size < 64) selected.add(a.value);
      else return this.note(actor, event.eventId, '本次最多采用 64 条候选', ['请先取消一个选项再添加其他资料。']);
    }
    const updated = await this.db.editDraft(actor, draft, [...selected], page);
    if (updated) await this.showDraft(updated);
  }

  private async available(draft: Draft) {
    const fresh = await this.db.candidates(draft.source, draft.snapshot.map(c => c.id));
    const byId = new Map(fresh.map(c => [c.source.messageId, c]));
    return draft.snapshot.flatMap(s => {
      const item = byId.get(s.id);
      return item && item.version === s.version ? [item] : [];
    });
  }
  private async showDraft(draft: Draft) {
    const actor = actorOf(draft.source);
    const anchor = draftAnchor(draft.id);
    const items = await this.available(draft);
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    const page = Math.min(Math.max(0, draft.page), pages - 1);
    const lines: string[] = [compact(draft.source.text || '附件需求'), `第 ${page + 1}/${pages} 页 · 仅勾选本次要采用的群资料`];
    const buttons: Button[] = [];
    const action = (command: 'toggle' | 'page' | 'open' | 'skip', value?: string): ButtonAction => ({ kind: 'draft', id: draft.id, version: draft.version, command, value });
    for (const item of items.slice(page * pageSize, (page + 1) * pageSize)) {
      const m = item.source;
      const n = buttons.length + 1;
      const mark = draft.selected.includes(m.messageId) ? '已选' : '选取';
      lines.push(`${n}. ${compact(preview(m))}\n${m.occurredAt} · ${m.openId}`);
      buttons.push(await this.button(actor, anchor, `${mark} ${n}`, action('toggle', m.messageId), actor.openId));
    }
    if (!items.length) lines.push('本次候选已撤回、更改或过期。');
    if (page > 0) buttons.push(await this.button(actor, anchor, '上一页', action('page', String(page - 1)), actor.openId));
    if (page + 1 < pages) buttons.push(await this.button(actor, anchor, '更多近期消息', action('page', String(page + 1)), actor.openId));
    buttons.push(await this.button(actor, anchor, '采用所选并开单', action('open'), actor.openId, 'primary'));
    buttons.push(await this.button(actor, anchor, '跳过并开单', action('skip'), actor.openId));
    await this.db.enqueue(anchor + '/' + draft.version, { actor, anchor, target: { draftId: draft.id }, card: { title: '确认本次使用的群资料', lines, buttons }, gate: { kind: 'draft', id: draft.id, version: draft.version } });
  }

  private async resources(m: IncomingMessage, actor: Actor, target: string, privateRef?: string) {
    const uploads: string[] = [];
    const documentUploadIds: string[] = [];
    const notices: string[] = [];
    for (const item of m.attachments) {
      try {
        const bytes = await this.transport.getResource(m, item);
        uploads.push(await this.api.upload(actor, target, digest([target, m.messageId, item.key, sourceVersion(m)]), bytes,privateRef));
      } catch (error) {
        if (!(error instanceof FeishuResourceError)) throw error;
        notices.push(`仅收到“${item.filename}”的引用。${error.reason === 'too_large' ? '文件超过接收上限。' : '应用未能取得文件。'}请另行上传。`);
      }
    }
    for (const url of [...new Set(m.documentUrls)]) {
      let document;
      try {
        document = await this.transport.readDocument(actor, url);
        if (document) {
          const data = Buffer.from(document.text);
          const id = await this.api.upload(actor, target, digest([target, m.messageId, url, digest(document.text)]), {
            filename: (document.title || '飞书文档') + '.txt', mimeType: 'text/plain', size: data.length, body: Readable.from([data]),
          },privateRef);
          uploads.push(id);
          documentUploadIds.push(id);
        }
      } catch (error) {
        if (!(error instanceof FeishuResourceError)) throw error;
        document = null;
      }
      if (!document) notices.push(`已保留链接 ${url}。请将文档分享给本会话和应用，或上传导出文件。`);
    }
    return { uploads, documentUploadIds, notices };
  }
  private sourceText(m: IncomingMessage) { return [m.text.trim(), ...m.documentUrls.filter(u => !m.text.includes(u))].filter(Boolean).join('\n'); }

  private async open(draft: Draft, selected: string[]): Promise<void> {
    const m = draft.source;
    const actor = actorOf(m);
    const op = commandKey(actor, 'create', m.messageId);
    const identity = await this.api.identity(actor, m.occurredAt);
    if (!identity.bound || (draft.binding_id && draft.binding_id !== identity.bindingId)) return this.note(actor, 'revoked/' + m.messageId, '请重新绑定并发送', [unbound]);
    const recovered = await this.api.result(actor, op);
    if (recovered) {
      const [saved] = await this.db.rows<{ command: CreateCommand }>('SELECT command FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2', [roomKey(m), op]);
      return this.created(draft, recovered, (saved?.command.candidates || []).map(c => c.messageId), op);
    }
    if (await this.db.wasWithdrawn(m, m.messageId)) return this.note(actor, 'withdrawn/' + m.messageId, '开单消息已撤回', ['请重新发送需求。']);
    const chosen: Candidate[] = [];
    const unverified: string[] = [];
    for (const candidate of (await this.available(draft)).filter(c => selected.includes(c.source.messageId))) {
      let current;
      try { current = await this.transport.currentMessage(candidate.source); }
      catch (error) {
        if (!(error instanceof FeishuResourceError && error.reason === 'unavailable')) throw error;
        unverified.push(candidate.source.messageId);
        continue;
      }
      if (!current) {
        await this.api.retract(actor, candidate.source.messageId);
        await this.db.invalidate(m, candidate.source.messageId);
      } else if (roomKey(current) !== roomKey(m) || current.openId !== candidate.source.openId ||
                 current.messageId !== candidate.source.messageId) unverified.push(candidate.source.messageId);
      else if (sourceVersion(current) !== candidate.version) {
        await this.api.retract(actor, candidate.source.messageId, candidate.version);
        await this.db.saveCandidate(current, suggested(current));
      } else chosen.push(candidate);
    }
    if (unverified.length) await this.note(actor, 'candidate-check/' + op + '/' + digest(unverified), '部分候选本次未纳入',
      [`暂时无法核实以下原消息的读取权限：${unverified.join('、')}。这些候选仍可在原群再次确认。`],
      { gate: { kind: 'bound', bindingId: draft.binding_id || undefined, occurredAt: m.occurredAt } });
    const versions = chosen.map(c => [c.source.messageId, c.version]);
    const [saved] = await this.db.rows<{ command: CreateCommand; source_versions: string[][] }>('SELECT command,source_versions FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2 AND expires_at>now()', [roomKey(m), op]);
    let command: CreateCommand;
    if (saved && digest(saved.source_versions) === digest(versions) && !m.attachments.length && !m.documentUrls.length &&
        !chosen.some(c => c.source.attachments.length || c.source.documentUrls.length)) {
      command = saved.command;
    } else {
      const original = await this.resources(m, actor, m.messageId);
      const notices = [...original.notices];
      const candidates: CandidateInput[] = [];
      for (const candidate of chosen) {
        const source = candidate.source;
        const resources = await this.resources(source, actor, m.messageId);
        notices.push(...resources.notices);
        candidates.push({ messageId: source.messageId, openId: source.openId, version: candidate.version,
          text: this.sourceText(source) || source.attachments.map(a => a.filename).join('、'),
          uploadIds: resources.uploads, documentUploadIds: resources.documentUploadIds });
      }
      const datasets = datasetScope(m.text);
      if (datasets === null) return this.note(actor, op, '请检查知识库 ID', ['请修正末行的库 ID 后重新发送需求。']);
      command = { operationKey: op, occurredAt: m.occurredAt, bindingId: draft.binding_id || undefined, messageId: m.messageId, goal: this.sourceText(m) || `处理附件：${m.attachments.map(a => a.filename).join('、')}`,
        uploadIds: original.uploads, documentUploadIds: original.documentUploadIds, ...(datasets !== undefined ? {datasetIds:datasets} : {}), candidates };
      if (notices.length) await this.note(actor, 'input-notices/' + op, '资料读取结果', notices,
        { gate: { kind: 'bound', bindingId: draft.binding_id || undefined, occurredAt: m.occurredAt } });
      if (!this.sourceText(m) && !original.uploads.length) return;
      await this.savePrepared(actor, op, command, versions);
    }
    const valid = new Set((await this.available(draft)).map(c => c.source.messageId));
    if (command.candidates.some(c => !valid.has(c.messageId))) return this.open(draft, selected.filter(id => valid.has(id)));
    if (!await this.db.isActive(m) || await this.db.wasWithdrawn(m, m.messageId)) return;
    if (!await this.db.draft(m,draft.id)) return this.expiredDraft(actor,draft.id,m.messageId);
    const result = await this.api.create(actor, command);
    await this.created(draft, result, command.candidates.map(c => c.messageId), op);
  }
  private async savePrepared(actor: Actor, op: string, command: CreateCommand | MaterialCommand, versions: string[][]) {
    await this.db.rows(`INSERT INTO intake_gateway.prepared(scope,operation,command,source_versions,expires_at)
      VALUES ($1,$2,$3,$4,now()+interval '7 days') ON CONFLICT(scope,operation) DO UPDATE
      SET command=excluded.command,source_versions=excluded.source_versions,expires_at=excluded.expires_at`, [roomKey(actor), op, command, JSON.stringify(versions)]);
  }
  private async created(draft: Draft, result: TaskResult, adopted: string[], op: string) {
    const actor = actorOf(draft.source);
    if (draft.snapshot.length) {
      const anchor = draftAnchor(draft.id);
      await this.note(actor, 'created/' + op, '工单已创建', [`工单 ${result.taskId} · 已采用 ${adopted.length} 条群资料`],
        { anchor, target: { taskId: result.taskId }, gate: { kind: 'manual' } });
    }
    await this.db.rememberTask(actor, result.taskId, draft.source.messageId, draft.id, adopted, op);
    await this.project(actor, await this.api.status(actor, result.taskId, true));
  }

  private async chooseMaterial(m: IncomingMessage, choices: KnownTarget[]) {
    const actor = actorOf(m);
    await this.db.saveCandidate(m, suggested(m), false);
    const anchor = 'choose/' + m.messageId;
    const buttons: Button[] = [];
    const lines = [`资料：${compact(preview(m))}`, '请由资料发送者选定归属，或直接回复对应待补卡重新发送。'];
    for (const [index, c] of choices.slice(0, 12).entries()) {
      lines.push(`${index + 1}. ${c.taskId} · ${compact(questionTitle(actor,c.interaction))}`);
      buttons.push(await this.button(actor, anchor, `补给 ${index + 1}`, { kind: 'material', sourceId: m.messageId, taskId: c.taskId, interactionId: c.interaction.id }, m.openId));
    }
    await this.db.enqueue(anchor, { actor, anchor, card: { title: '请选择资料对应的待补项', lines, buttons },
      gate: { kind: 'choice', sourceId: m.messageId, taskIds: [...new Set(choices.slice(0,12).map(c => c.taskId))] } });
  }

  private async submitQuestion(event: ReceivedAction, action: Extract<ButtonAction,{kind:'questionForm'}>) {
    const actor = actorOf(event);
    const { taskId,interactionId,revision,privateRef,ownerAction } = action;
    const messageId = 'form-'+digest([event.actionRef,actor.openId,event.formValues ?? null]);
    const op = commandKey(actor,'question-form',messageId);
    if (await this.db.byMessage(actor,[messageId])) return;
    const [prepared] = await this.db.rows<{command:MaterialCommand}>(`SELECT command FROM intake_gateway.prepared
      WHERE scope=$1 AND operation=$2 AND expires_at>now()`, [roomKey(actor),op]);
    // A timeout may follow a committed answer. Replay the frozen command even after the question closed.
    if (prepared) return this.finishMaterial(event,prepared.command,true);
    if (ownerAction) {
      const task = await this.db.sourceTask(actor,taskId);
      if (task?.owner.openId !== actor.openId || !(await this.api.identity(actor,event.occurredAt)).bound) throw new ChannelApiError(403);
    }
    const {interaction:i} = await this.questions.current(actor,taskId,interactionId,revision,privateRef);
    if (!i.responseSchema || digest(i)!==action.version || privateGroupQuestion(actor,i)) throw new ChannelApiError(409);
    const page = questionPage(i,ownerAction);
    if ((!page.fields.length && !page.confirmSupplied) || digest(page.keys)!==digest(action.keys ?? [])) throw new ChannelApiError(409);
    let fields: Record<string,unknown>;
    try {
      fields = readQuestionForm(i.responseSchema,page.fields,event.formValues);
      if (!ownerAction && !Object.keys(fields).length) throw new Error('请先填写本轮需要提交的资料。');
    } catch (error) {
      return this.note(actor,event.eventId,'请检查填写内容',[error instanceof Error ? error.message : '请按本卡所列的项目填写。'],
        {target:{taskId,interactionId,revision,privateRef},revision,gate:{kind:'interaction',id:i.id,version:action.version}});
    }
    const command: MaterialCommand = {taskId,interactionId,revision,privateRef,ownerAction,occurredAt:event.occurredAt,
      operationKey:op,messageId,version:digest(fields),fields,uploadIds:[],
      ...(page.more ? {deferCompletion:true,skippedFields:page.fields.filter(f=>!f.required && !Object.hasOwn(fields,f.key)).map(f=>f.key)} : {})};
    await this.savePrepared(actor,op,command,[]);
    await this.finishMaterial(event,command);
  }

  private async routeMaterial(m: IncomingMessage, taskId: string, interactionId: string, revision?: number,
    privateRef?: string, refreshUploads = false): Promise<void> {
    const actor = actorOf(m);
    const prior = await this.db.byMessage(m, [m.messageId]);
    if (prior?.target.taskId) return this.note(actor, 'assigned/' + m.messageId, '该资料已有归属', [`工单 ${prior.target.taskId}`], { target: prior.target, gate: { kind: 'manual' } });
    const op = commandKey(actor, 'material', m.messageId);
    const [saved] = await this.db.rows<{ command: MaterialCommand }>('SELECT command FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2 AND expires_at>now()', [roomKey(m), op]);
    if (saved && !refreshUploads) return this.finishMaterial(m, saved.command, true);
    let current;
    try { current = await this.questions.current(actor,taskId,interactionId,revision,privateRef); }
    catch (error) {
      if (!(error instanceof ChannelApiError && [404,409,410].includes(error.status))) throw error;
      return this.note(actor,'closed/'+m.messageId,'此待补项已关闭',['请使用本会话的最新待补卡。']);
    }
    const {interaction:i} = current;
    const target = {taskId,interactionId,revision:current.revision,privateRef};
    const source = this.sourceText(m);
    const ownerAction = /^回答\s+/.test(source);
    let fields: Record<string, unknown> | undefined;
    const content = source.replace(/^回答\s+/, '').trim();
    if (ownerAction) {
      const task = await this.db.sourceTask(m,taskId);
      if (!task || task.owner.openId !== m.openId || !(await this.api.identity(actor,m.occurredAt)).bound) {
        return this.note(actor, 'owner-answer/' + m.messageId, '决定需由发起人提交', ['本群成员可以回复待补卡提供资料。']);
      }
      if (privateGroupQuestion(actor,i)) {
        return this.note(actor,'private-answer/'+m.messageId,'请私下填写回答',['请点击待补卡上的“私下填写”，在机器人单聊提交。']);
      }
    }
    if (content.startsWith('{')) {
      try {
        const decoded: unknown = JSON.parse(content);
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error();
        fields = decoded as Record<string, unknown>;
      } catch {
        return this.note(actor, 'fields/' + m.messageId, '请检查填写内容', ['请使用原待补卡的填写栏提交回答，补充资料可直接回复原卡。']);
      }
    } else if (ownerAction) {
      const keys = formKeys(i,true);
      const property = keys.length===1 && i.responseSchema?.properties[keys[0]];
      if (!i.responseSchema || !property || property.type !== 'string' || property.enum) {
        return this.note(actor,'fields/'+m.messageId,'请在待补卡上填写回答',['请使用本轮填写栏和选项提交。']);
      }
      try {
        const controls = questionFields(i.responseSchema,keys,i.suppliedFields);
        fields = readQuestionForm(i.responseSchema,controls,{[controls[0].name]:content});
      } catch (error) {
        return this.note(actor,'fields/'+m.messageId,'请检查填写内容',[error instanceof Error ? error.message : '请使用原待补卡填写回答。']);
      }
    } else if (i.fields.length===1 && source && !privateGroupQuestion(actor,i)) fields = { [i.fields[0]]:source };
    const allowed = ownerAction ? i.ownerFields : i.fields;
    if (fields && allowed && Object.keys(fields).some(k=>!allowed.includes(k))) {
      return this.note(actor,'field-scope/'+m.messageId,'请使用原待补卡填写',['可直接回复原卡补充资料，由发起人提交本轮回答。']);
    }
    const { uploads, documentUploadIds, notices } = await this.resources(m,actor,interactionId,privateRef);
    if (notices.length) await this.note(actor,'material-notices/'+op,'资料读取结果',notices,
      {target,revision:current.revision,gate:{kind:'interaction',id:i.id,version:digest(i)}});
    if (!content && !uploads.length) return;
    const command: MaterialCommand = { ...target, occurredAt:m.occurredAt,version: sourceVersion(m), operationKey: op, messageId: m.messageId, text: source || undefined,
      fields, ownerAction, uploadIds: uploads, documentUploadIds };
    await this.savePrepared(actor, op, command, []);
    await this.finishMaterial(m, command);
  }
  private async finishMaterial(m: IncomingMessage | ReceivedAction, command: MaterialCommand, replay = false): Promise<void> {
    const actor = actorOf(m);
    if (m.kind==='message' && await this.db.wasWithdrawn(m,m.messageId)) return;
    let response;
    try { response = await this.api.material(actor, command); }
    catch (error) {
      if (m.kind==='message' && replay && command.uploadIds.length && error instanceof ChannelApiError && [400,404,410].includes(error.status)) {
        return this.routeMaterial(m,command.taskId,command.interactionId,command.revision,command.privateRef,true);
      }
      throw error;
    }
    const { taskId, interactionId, operationKey, revision, privateRef } = command;
    const target = { taskId,interactionId,revision,privateRef };
    const lines = command.ownerAction ? [response.complete ? '本轮回答已提交，执行进度请查看工单卡。' : '已保存本页填写内容，请在更新后的待补卡继续填写。'] : [
      response.complete ? '本轮待补项已完成，执行进度请查看工单卡。' : '资料已登记，本轮待补项仍可继续填写。',
      m.chatType === 'group' ? '已补给本单，可供本群复用。' : '已补给本单。',
    ];
    const title = command.ownerAction ? response.complete ? '回答已收到' : '本页已保存' : '资料已收到';
    await this.note(actor,'received/'+operationKey,title,lines,{target,gate:{kind:'manual'}});
    await this.db.tx(async c=>{
      await this.db.link(actor,command.messageId,{...target,sourceVersion:command.version},null,c);
      await c.query('UPDATE intake_gateway.tasks SET poll_at=now() WHERE account=$1 AND task_id=$2',[this.db.account,taskId]);
      await c.query('DELETE FROM intake_gateway.prepared WHERE scope=$1 AND operation=$2',[roomKey(actor),operationKey]);
    });
  }

  async project(actor: Actor, status: TaskStatus) {
    const current = await this.db.task(actor, status.taskId);
    if (!current) return;
    const same = digest(current.status) === digest(status);
    const generation = current.generation + (same ? 0 : 1);
    const anchor = taskAnchor(status.taskId);
    const task = { taskId: status.taskId };
    const buttons = [await this.button(actor, anchor, '查进度', { kind: 'progress', ...task })];
    const canStop = ['received','assembly_preparing','planning','planned','running','awaiting_user_input','awaiting_review','stopping'].includes(status.state);
    if (canStop) {
      const label = status.state === 'stopping' ? '重试停止' : '停止工单';
      const stop = await this.button(actor, anchor, label, { kind: 'stop', ...task, revision: status.revision }, current.owner.openId, 'danger');
      buttons.push({ ...stop, confirm: { title: '确认停止工单？', text: `工单 ${status.taskId} 将结束执行，已归档的资料会保留。` } });
    }
    // Refresh existing active cards once on rollout, even if their task state has not changed.
    await this.db.enqueue(anchor + '/' + generation + (canStop ? '/stop' : ''), { actor, anchor, target: task, card: {
      title: '栖知工单', lines: this.progressLines(status,actor), buttons,
    }, gate: { kind: 'status', state: status.state, revision: status.revision } });
    await this.questions.project(current.owner,status,current.status?.revision);
    if (status.state === 'awaiting_review') {
      const anchor = `review/${status.taskId}/${status.revision}/${status.reviewId || 'direct'}`;
      const a = { kind: 'review' as const, ...task, revision: status.revision, reviewId: status.reviewId };
      const buttons = [
        await this.button(actor, anchor, actor.chatType === 'group' ? '验收并交付到本群' : '验收并接收', { ...a, decision: 'accept' }, actor.openId, 'primary'),
        await this.button(actor, anchor, '要求修改', { ...a, decision: 'revise' }, actor.openId),
      ];
      await this.db.enqueue(anchor + '/markdown/' + digest(status.preview ?? null), { actor, anchor, target: task, card: { title: '工单待验收',
        ...reviewPreview(status),
        buttons, inputLabel: '修改意见' }, gate: { kind: 'state', state: status.state, revision: status.revision, reviewId: status.reviewId } });
      for (const file of status.previewFiles || []) {
        const key = `${anchor}/preview/${file.id}`;
        await this.db.enqueue(key, { actor, anchor: key, target: task, delivery: { ...file, kind: 'file' },
          revision: status.revision, previewFile: true, gate: { kind: 'state', state: status.state, revision: status.revision, reviewId: status.reviewId } });
      }
    }
    if (['failed', 'planning_failed', 'cancelled'].includes(status.state)) {
      const key = `end/${status.taskId}/${status.revision}/${status.state}`;
      await this.note(actor, key, stateLabel(status.state), [`工单 ${status.taskId}，发起人可在栖知查看详情。`], { target: task, gate: { kind: 'state', state: status.state, revision: status.revision } });
    }
    for (const delivery of status.deliveries) {
      const key = `deliver/${status.taskId}/${status.revision}/${delivery.id}`;
      await this.db.enqueue(key, { actor, anchor: key, target: task, delivery, revision: status.revision });
    }
    // A crash before this checkpoint reuses all notification keys on the next poll.
    await this.db.rows('UPDATE intake_gateway.tasks SET status=$2,generation=$3,last_error=NULL WHERE task_id=$1', [status.taskId, status, generation]);
  }
}

export function rejected(error: unknown) {
  return error instanceof ChannelApiError && [400, 403, 404, 409, 410, 415, 422].includes(error.status);
}
