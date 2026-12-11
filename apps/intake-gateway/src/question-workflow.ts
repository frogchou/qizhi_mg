import { ChannelApiError, type ChannelApi, type Interaction, type TaskStatus } from './control-plane.js';
import type { Actor, ChannelCard, Conversation, FeishuTransport, IncomingEvent } from './ports.js';
import { questionFields } from './question-form.js';
import { actorOf, digest, interactionAnchor, type ButtonAction, type GatewayStore, type QuestionTarget } from './store.js';

type OpenAction = Extract<ButtonAction,{kind:'openPrivateQuestion'}>;
type ActionEvent = Extract<IncomingEvent,{kind:'action'}>;

function activeQuestions(status: TaskStatus) {
  return ['awaiting_user_input','planned','running'].includes(status.state) ? status.interactions : [];
}

export function privateGroupQuestion(actor: Conversation, i: Interaction) {
  return actor.chatType === 'group' && (i.privateOnly === true || !i.fields.length);
}
export function questionTitle(actor: Conversation | undefined, i: Interaction) {
  return actor && privateGroupQuestion(actor,i) ? '待发起人私下填写' : i.title;
}
export function formKeys(i: Interaction, ownerAction: boolean) {
  if (!ownerAction) return i.fields;
  return (i.ownerFields ?? Object.keys(i.responseSchema?.properties ?? {})).filter(k=>!i.suppliedFields?.includes(k));
}
export function questionPage(i: Interaction, ownerAction: boolean) {
  const schema = i.responseSchema;
  const keys = formKeys(i,ownerAction).filter(k=>schema && Object.hasOwn(schema.properties,k) && !Object.hasOwn(Object.prototype,k));
  const supplied = ownerAction ? i.suppliedFields : [];
  const scope = ownerAction ? 'answer' : 'material';
  const fields = schema ? questionFields(schema,keys,supplied,scope) : [];
  const confirmSupplied = !!schema && ownerAction && !keys.length && !!supplied?.length &&
    (schema.required ?? []).every(k=>supplied.includes(k));
  return { fields,keys:fields.map(f=>f.key),supplied,scope,more:ownerAction && fields.length<keys.length,confirmSupplied } as const;
}

export class QuestionWorkflow {
  constructor(private readonly db: GatewayStore, private readonly api: ChannelApi, private readonly transport: FeishuTransport) {}

  async current(actor: Actor, taskId: string, interactionId: string, revision?: number, privateRef?: string) {
    if (revision !== undefined && this.api.question) {
      const result = await this.api.question(actor,taskId,interactionId,revision,privateRef);
      return { interaction:result.interaction, revision };
    }
    if (privateRef) throw new ChannelApiError(403);
    const status = await this.api.status(actor,taskId);
    const interaction = activeQuestions(status).find(i=>i.id===interactionId);
    if (!interaction || (revision !== undefined && status.revision !== revision)) {
      throw new ChannelApiError(409);
    }
    return { interaction, revision:status.revision };
  }

  async open(event: ActionEvent, action: OpenAction) {
    const actor = actorOf(event);
    const { taskId, interactionId, revision } = action;
    const task = await this.db.task(actor,taskId);
    if (actor.chatType !== 'group' || task?.owner.openId !== actor.openId || !this.api.openPrivateQuestion ||
      !this.api.question || !(await this.api.identity(actor,event.occurredAt)).bound) throw new ChannelApiError(403);
    // Check the actual speaker and original binding before initiating any new DM.
    const status = await this.api.status(actor,taskId,true);
    const i = activeQuestions(status).find(q=>q.id===interactionId);
    if (status.revision !== revision || !i ||
      !privateGroupQuestion(actor,i) || digest(i) !== action.version) throw new ChannelApiError(409);
    const dmId = await this.db.trustedPrivateChat(actor) ?? await this.transport.openPrivateChat?.(actor,event.actionRef);
    if (!dmId || dmId === actor.chatId) throw new Error('未取得发起人的飞书单聊。');
    const dm: Actor = { ...actor, chatId:dmId, chatType:'p2p' };
    await this.db.registerPrivateChat(dm);
    const {privateRef} = await this.api.openPrivateQuestion(actor,taskId,interactionId,revision,dmId,event.occurredAt);
    const target = {taskId,interactionId,revision,privateRef};
    await this.db.rememberPrivateQuestion(dm,target);
    const detail = await this.api.question(dm,taskId,interactionId,revision,privateRef);
    await this.show(dm,target,detail.interaction,actor.openId);
  }

  async project(actor: Actor, status: TaskStatus, previousRevision?: number) {
    const {taskId,revision} = status;
    const pending = activeQuestions(status);
    for (const i of pending) {
      await this.show(actor,{taskId,interactionId:i.id,revision},i,actor.openId);
    }
    if (actor.chatType === 'group' && this.api.question && pending.length) {
      for (const dest of await this.db.privateQuestions(taskId,revision)) {
        if (!pending.some(i=>i.id===dest.interaction_id)) continue;
        const target = { taskId, revision, interactionId:dest.interaction_id, privateRef:dest.private_ref };
        try {
          const {interaction} = await this.api.question(dest.actor,taskId,target.interactionId,revision,target.privateRef);
          await this.show(dest.actor,target,interaction,actor.openId);
        } catch (error) {
          if (!(error instanceof ChannelApiError && [403,404,409,410].includes(error.status))) throw error;
        }
      }
    }
    for (const old of await this.db.questionCards(actor,taskId)) {
      const id = old.target.interactionId!;
      const oldRevision = old.target.revision ?? previousRevision ?? revision;
      if (pending.some(i=>i.id===id) && (!old.target.privateRef || oldRevision===revision)) continue;
      await this.db.enqueue(old.anchor+'/closed/'+oldRevision, { actor:old.actor, anchor:old.anchor,
        target:{...old.target,revision:oldRevision,closed:true}, revision:oldRevision, gate:{kind:'questionClosed',id,revision:oldRevision},
        card:{title:'本轮待补项已结束',lines:['这张卡的填写已结束，后续进度请查看工单卡。']} });
    }
  }

  private async show(actor: Actor, target: QuestionTarget, i: Interaction, ownerId: string) {
    const {taskId,revision} = target;
    const anchor = interactionAnchor(taskId,i.id);
    const version = digest(i);
    const gate = { kind:'interaction' as const, id:i.id, version };
    const card: ChannelCard = { title:'工单待补充', lines:[`工单 ${taskId}`,questionTitle(actor,i)] };
    if (privateGroupQuestion(actor,i)) {
      card.lines.push('请发起人私下查看本轮问题并填写。群成员也可以回复本卡补充可在群内共享的资料。');
      const ref = await this.db.button(actor,anchor,{kind:'openPrivateQuestion',...target,version},ownerId);
      card.buttons=[{label:'私下填写',style:'primary',ref}];
    } else {
      const files = i.reviewFiles ?? [];
      const prompt = files.length ? i.prompt?.replace(/^请在「交付成果」查看本轮待确认文件（[1-9]\d* 份）。\n\n/u,'') : i.prompt;
      if (prompt && prompt !== i.title) {
        card.markdownAt = card.lines.length;
        card.lines.push(prompt);
      }
      if (files.length) {
        const names = files.slice(0,3).map(f=>[...f.filename].length>60 ? [...f.filename].slice(0,59).join('')+'…' : f.filename);
        card.lines.push(`本轮待确认文件（${files.length} 份）：${names.join('、')}${files.length>names.length ? '等' : ''}。请查看本会话中对应的文件。`);
      }
      card.lines.push('可回复本卡补充文字、链接、图片或文件。');
      const forms: NonNullable<ChannelCard['forms']> = [];
      const addForm = async (ownerAction: boolean) => {
        if (!i.responseSchema) return;
        const {fields,keys,more,confirmSupplied} = questionPage(i,ownerAction);
        if (!fields.length && !confirmSupplied) return;
        const ref = await this.db.button(actor,anchor,{kind:'questionForm',...target,version,ownerAction,keys},ownerAction ? ownerId : undefined);
        const label = more ? '保存并填写下一页' : ownerAction ? '提交回答并继续' : '提交资料';
        const button = {ref,label,style:'primary' as const};
        if (confirmSupplied) {
          card.lines.push('本轮所需内容已收到，请发起人确认提交。');
          card.buttons = [...card.buttons ?? [],button];
        } else forms.push({fields,button});
        if (more) card.lines.push('本轮问题分多页填写，可选项可以留空。最后一页提交后继续执行。');
        if (ownerAction && !more && keys.length===1 && i.responseSchema.properties[keys[0]]?.type==='string' && !i.responseSchema.properties[keys[0]].enum) {
          card.lines.push('较长的文字回答可回复本卡，以“回答 ”开头。');
        }
      };
      if (actor.chatType === 'group' && i.fields.length) await addForm(false);
      if (actor.chatType === 'p2p' || i.ownerOnly) await addForm(true);
      if (forms.length) card.forms=forms;
      else if (!card.buttons?.length) card.lines.push('发起人也可以在栖知查看并完成本轮问题。');
    }
    // v2 upgrades already-delivered text-only cards in place exactly once per projected view.
    const projection = `/form-v2/${revision}/${digest([version,target.privateRef ?? null])}`;
    const replaceMessageId = await this.db.questionCardToReplace(actor,anchor);
    const key = anchor+projection+(card.markdownAt === undefined ? '' : '/markdown')+(replaceMessageId ? '/renew/'+replaceMessageId : '');
    await this.db.enqueue(key,{actor,anchor,target,card,revision,gate,replaceMessageId});
    if (!privateGroupQuestion(actor,i)) {
      for (const file of i.reviewFiles ?? []) {
        const fileAnchor = `${anchor}/files/${revision}/${file.id}`;
        await this.db.enqueue(fileAnchor+projection,{actor,anchor:fileAnchor,target,revision,gate,previewFile:true,delivery:{...file,kind:'file'}});
      }
    }
  }
}
