import type { ChannelApi, Delivery, TaskStatus } from './control-plane.js';
import type { Actor, ChannelCard } from './ports.js';
import { digest, type GatewayStore } from './store.js';

const inlineLimit = 3000;
const roundAnchor = (s: TaskStatus) => `review/${s.taskId}/${s.revision}/${s.reviewId || 'direct'}`;
const versionLabel = (s: TaskStatus) => `工单 ${s.taskId} · 第 ${s.revision} 版`;
export const fullTextFile = (taskId: string, revision: number, id: string) => `工单${taskId.slice(0,8)}-第${revision}版-${id}.txt`;
export const longReviewText = (item: Delivery) => item.kind === 'text' && (item.text?.length ?? 0) > inlineLimit;

function reviewParts(status: TaskStatus) {
  const items = status.reviewItems ?? [];
  const primary = items.find(item => item.kind === 'text');
  const inline = primary && !longReviewText(primary) ? primary : undefined;
  return {primary,inline,companions:items.filter(item => item !== inline)};
}

export function reviewPreview(status: TaskStatus): Pick<ChannelCard,'lines'|'markdownAt'> {
  const {primary,companions} = reviewParts(status);
  const lines = [versionLabel(status)];
  const body = status.reviewItems ? primary?.text : status.preview;
  let markdownAt: number | undefined;
  if (body && body.length <= inlineLimit) {
    markdownAt = lines.push(body)-1;
  } else if (body) {
    const excerpt = body.slice(0,inlineLimit).replace(/[\uD800-\uDBFF]$/u,'');
    const lineEnd = excerpt.lastIndexOf('\n');
    if (lineEnd > 0) {
      markdownAt = lines.push(excerpt.slice(0,lineEnd))-1;
      if (lineEnd < excerpt.length/2) lines.push(excerpt.slice(lineEnd+1));
    } else lines.push(excerpt);
    lines.push(primary ? `此处展示节选，完整正文见本会话的「${fullTextFile(status.taskId,status.revision,primary.id)}」。`
      : '此处展示节选，完整内容可在栖知「交付成果」查看。');
  }
  const files = companions.filter(i => i.kind === 'file');
  if (files.length) {
    const names = files.slice(0,3).map(f => `「${(f.filename || '工单附件').slice(0,80)}」`);
    lines.push(`本版交付文件共 ${files.length} 份，请在本会话查看${names.join('、')}${files.length>3?'等文件':''}。`);
  }
  const extra = companions.filter(i => i.kind === 'text' && i !== primary);
  if (extra.length) lines.push(`另有 ${extra.length} 项正文，见本会话中同一工单和版本的成果。`);
  if (!body && !files.length) lines.push(status.reviewItems ? '本版没有正文或交付文件。' : '请发起人在栖知查看本版交付内容。');
  return {lines,markdownAt};
}

export function renderReview(status: TaskStatus, chatType: Actor['chatType'], buttons?: ChannelCard['buttons']): ChannelCard {
  const pending = status.state === 'awaiting_review';
  const body = reviewPreview(status);
  if (pending && chatType==='group') body.lines.push('本群成员可查看，验收或要求修改请由发起人操作。');
  return {title:pending ? '工单待验收' : '工单已验收', ...body,
    ...(pending ? {buttons,inputLabel:'修改意见'} : {})};
}

export class ReviewWorkflow {
  constructor(private readonly db: GatewayStore, private readonly api: ChannelApi) {}

  async closePrevious(owner: Actor, previous: TaskStatus | null, status: TaskStatus) {
    if (previous?.state !== 'awaiting_review') return;
    const anchor = roundAnchor(previous);
    const reviewing = status.state === 'awaiting_review' || (status.state === 'accepted' && !!status.reviewItems);
    if (reviewing && roundAnchor(status) === anchor) return;
    const link = await this.db.anchorLink(owner,anchor);
    if (!link || link.target.closed) return;
    const revised = status.revision>previous.revision || status.state==='planning';
    const title = ({accepted:'工单已验收',cancelled:'工单已停止'} as Record<string,string>)[status.state] ??
      (revised ? '本版已退回修改' : '本轮验收已结束');
    const original = reviewPreview(previous);
    // A decision outside Feishu can close an existing draft, but cannot publish new private content.
    const body = link.target.reviewBody===digest(original) ? original : {lines:[versionLabel(previous)]};
    body.lines.push(status.state==='accepted' ? '发起人已在栖知完成验收。' : '此卡的验收操作已结束。');
    await this.db.enqueue(anchor+'/closed/'+link.message_id,{actor:owner,anchor,
      target:{taskId:previous.taskId,closed:true},card:{title,...body},
      gate:{kind:'reviewClosed',revision:previous.revision,reviewId:previous.reviewId}});
  }

  async project(owner: Actor, status: TaskStatus, previous: TaskStatus | null) {
    const {taskId,revision,reviewId} = status;
    const pending = status.state === 'awaiting_review';
    const anchor = roundAnchor(status);
    const link = await this.db.anchorLink(owner,anchor);
    // An already delivered historical order must never be rebroadcast on an upgrade or a roster resync.
    if (!pending && !status.deliveries.length && previous?.state !== 'awaiting_review' &&
        !(link?.target.reviewView && !link.target.closed)) return;
    const gate = {kind:'reviewCard' as const,revision,reviewId};
    const action = {kind:'review' as const,taskId,revision,reviewId};
    const buttons: ChannelCard['buttons'] = pending ? [
      {label:owner.chatType==='group'?'验收并交付到本群':'验收并接收',style:'primary',
        ref:await this.db.button(owner,anchor,{...action,decision:'accept'},owner.openId)},
      {label:'要求修改',ref:await this.db.button(owner,anchor,{...action,decision:'revise'},owner.openId)},
    ] : undefined;
    const card = renderReview(status,owner.chatType,buttons);
    const view = digest(card);
    const missing = link && await this.db.wasWithdrawn(owner,link.message_id);
    const current = link && !missing && link.target.reviewView === view;
    if (!current) {
      const key = !link ? '/publish' : missing ? '/replace/'+link.message_id : '/update/'+link.message_id+'/'+view;
      await this.db.enqueue(anchor+key,{actor:owner,anchor,target:{taskId},card,gate,
        ...(missing ? {replaceMessageId:link.message_id} : {})});
    }

    const {inline,companions} = reviewParts(status);
    const outstanding = new Set(status.deliveries.map(i=>i.id));
    if (!pending && current && inline && outstanding.has(inline.id)) {
      await this.api.receipt(owner,taskId,revision,inline.id,link.message_id);
    }
    for (const item of companions) {
      if (!pending && !outstanding.has(item.id)) continue;
      // Artifact IDs are immutable. Text IDs are positional, so bind their message to the exact body as well.
      const version = digest(item);
      const part = item.kind==='file' ? `${anchor}/preview/${item.id}` : `${anchor}/text/${item.id}/${version}`;
      const messageId = await this.db.byAnchor(owner,part);
      if (messageId && !await this.db.wasWithdrawn(owner,messageId)) {
        if (!pending && current) await this.api.receipt(owner,taskId,revision,item.id,messageId);
      } else {
        await this.db.enqueue(part+'/publish'+(messageId ? '/replace/'+messageId : ''), {actor:owner,anchor:part,
          target:{taskId},revision,delivery:{kind:item.kind,id:item.id},gate:{kind:'reviewItem',revision,reviewId,version},
          ...(messageId ? {replaceMessageId:messageId} : {})});
      }
    }
  }
}
