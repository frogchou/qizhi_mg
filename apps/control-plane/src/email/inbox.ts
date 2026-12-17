import {BadRequestException,HttpException,Inject,Injectable} from '@nestjs/common';
import type {DataSource} from 'typeorm';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {emailAddress,resolveEmailBinding} from './bindings.js';
import {EmailOrders,type EmailTarget} from './orders.js';
import {headerId,mailHash,queueMail,replySubject,serviceAccount,type QueueRow} from './mail-queue.js';
import {isApproval,isReviewQuote,isReviewReply,stripHistory,type ReviewQuote} from '../../../../packages/email-review.js';

export const emailWireLimit=42*1024*1024;
type WireFile={filename:string;contentType:string;base64:string;inline?:boolean};
type Input={from:string;receivedAt:string;messageId:string;references:string[];subject:string;text:string;verifiedSender:boolean;attachments:WireFile[];reviewQuote?:ReviewQuote};
type Stored={message_key:string;binding_id:string;sender:string;original_id:string;received_at:Date;state:string;
  target:EmailTarget|null;payload:Pick<Input,'subject'|'text'|'attachments'>|null;task_id:string|null};
function date(value:unknown) {
  if(typeof value!=='string' || !Number.isFinite(Date.parse(value))) throw new BadRequestException('无效的收信时间。');
  return new Date(value);
}
function message(input:Input) {
  if(typeof input.subject!=='string' || input.subject.length>1500 || /[\r\n\x00]/.test(input.subject) ||
     typeof input.text!=='string' || input.text.length>1_000_000 || typeof input.verifiedSender!=='boolean' ||
     (input.reviewQuote!==undefined && !isReviewQuote(input.reviewQuote)) ||
     !Array.isArray(input.references) || input.references.length>100 || !Array.isArray(input.attachments) || input.attachments.length>64)
    throw new BadRequestException('邮件内容超出限制或格式有误。');
  headerId(input.messageId);input.references.forEach(headerId);
  let size=0;
  for(const f of input.attachments) {
    if(!f || typeof f.filename!=='string' || !f.filename.trim() || f.filename.length>512 ||
      typeof f.contentType!=='string' || f.contentType.length>150 || typeof f.base64!=='string' ||
      (f.inline!==undefined && typeof f.inline!=='boolean') ||
      /[^A-Za-z0-9+/=]/.test(f.base64) || f.base64.length%4!==0) throw new BadRequestException('邮件附件格式有误。');
    size+=f.base64.length;
  }
  if(size>emailWireLimit-1024) throw new BadRequestException('邮件附件总量超出接收限制。');
}
@Injectable()
export class EmailInbox {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,@Inject(EmailOrders) private orders:EmailOrders){}
  private async quotedTarget(bindingId:string,from:string,subject:string,quote:ReviewQuote) {
    // SMTP relays sometimes replace our Message-ID. Only recover the exact review we actually
    // delivered to this binding. Multiple file parts may refer to the same acceptance round.
    const rows=await this.db.query<Array<{target:EmailTarget;subject:string}>>(`
      SELECT DISTINCT m.target,o.subject FROM email_outbox m
      JOIN email_origins o ON o.task_id=m.target->>'taskId' AND o.binding_id=m.binding_id AND o.address=m.to_address
      WHERE m.binding_id=$1 AND m.to_address=$2 AND m.kind='notice' AND m.state='sent'
        AND m.target->>'kind'='review' AND m.target->>'taskId'=$3 AND m.target->>'revision'=$4
      LIMIT 2`,[bindingId,from,quote.taskId,String(quote.revision)]);
    return rows.length===1 && replySubject(rows[0].subject)===replySubject(subject) ? rows[0].target : null;
  }
  async registered(from:string,receivedAt:string) {
    const address=emailAddress(from);
    return {registered:address!==serviceAccount() && !!await resolveEmailBinding(this.db,address,date(receivedAt))};
  }
  async rejected(input:{from:string;receivedAt:string;messageId:string;reason:'too-large'|'invalid'}) {
    const from=emailAddress(input.from),binding=await resolveEmailBinding(this.db,from,date(input.receivedAt));
    if(!binding || from===serviceAccount())return {status:'ignored'};
    const parent=headerId(input.messageId);
    const explanation=input.reason==='too-large' ? '邮件或附件超过本邮箱的接收限额，请缩小文件或分次提交资料。' :
      '栖知无法读取这封邮件的格式，请使用普通邮件正文重新发送需求，并将资料作为附件添加。';
    await queueMail(this.db,'rejected:'+mailHash(JSON.stringify([binding.id,parent])),from,binding.id,'note',null,parent,
      {subject:'栖知未能接收这封需求邮件',markdown:explanation});
    return {status:'ignored'};
  }
  async ingest(input:Input) {
    const from=emailAddress(input.from),receivedAt=date(input.receivedAt);
    const binding=await resolveEmailBinding(this.db,from,receivedAt);
    if(!binding || from===serviceAccount()) return {status:'ignored'};
    message(input);
    const key=mailHash(JSON.stringify([binding.id,input.messageId]));
    const [parent]=await this.db.query<QueueRow[]>(`SELECT * FROM email_outbox WHERE message_id=ANY($1::text[])
      ORDER BY array_position($1::text[],message_id) DESC LIMIT 1`,[input.references]);
    if(parent && (parent.binding_id!==binding.id || parent.to_address!==from ||
       !['sending','sent','unknown'].includes(parent.state))) return {status:'ignored'};
    if(parent?.kind==='challenge') {
      if(!/^(?:确认(?:提交|发起)?|确认处理)[。.!！]?$/u.test(input.text.trim().split(/\r?\n/)[0].trim())) {
        // A second "通过" may confirm only a pending approval, never a new order or a revision.
        if(!isApproval(input.text,input.attachments)) return {status:'ignored'};
        const [pending]=await this.db.query<Stored[]>(
          "SELECT target,payload FROM email_inbox WHERE message_key=$1 AND binding_id=$2 AND state IN ('confirmation','ready')",
          [parent.data.challengeKey,binding.id]);
        if(pending?.target?.kind!=='review' || !pending.payload ||
           !isApproval(stripHistory(pending.payload.text),pending.payload.attachments)) return {status:'ignored'};
      }
      await this.db.query(`UPDATE email_inbox SET state='ready' WHERE message_key=$1 AND binding_id=$2 AND state='confirmation'
        AND created_at>clock_timestamp()-interval '24 hours'`,[parent.data.challengeKey,binding.id]);
      return this.process(parent.data.challengeKey!,binding.id);
    }
    if(parent && !parent.target) return {status:'ignored'};
    // A locally issued thread ID that no longer resolves must never silently open a different order.
    if(!parent && input.references.some(r=>r.startsWith('<qizhi.'))) return {status:'ignored'};
    // A forwarded thread ID identifies the task but does not prove who authored a new reply.
    let target=parent?.target??null;
    if(!parent && input.references.length){
      const roots=await this.db.query<Array<{task_id:string;revision_number:number}>>(`SELECT o.task_id,t.revision_number FROM email_origins o
        JOIN tasks t ON t.id=o.task_id WHERE o.binding_id=$1 AND o.root_message_id=ANY($2::text[]) LIMIT 2`,[binding.id,input.references]);
      if(roots.length>1)return {status:'ignored'};
      if(roots.length===1)target={taskId:roots[0].task_id,kind:'task',revision:roots[0].revision_number};
    }
    if(isReviewReply(input.text) && target?.kind!=='question') {
      const quote=input.reviewQuote;
      if(!parent && quote && (!target || target.taskId===quote.taskId)) {
        target=await this.quotedTarget(binding.id,from,input.subject,quote);
      }
      if(!target || (quote && (target.taskId!==quote.taskId || target.revision!==quote.revision))) {
        await queueMail(this.db,'unlinked-review:'+key,from,binding.id,'note',null,input.messageId,
          {subject:replySubject(input.subject),markdown:'无法确认这条回复对应的工单和版本。请直接回复最新的验收邮件并保留原文，或在栖知中验收。本次没有创建新工单。'});
        return {status:'ignored'};
      }
    }
    const needsProof=!input.verifiedSender;
    await this.db.transaction(async db=>{
      const live=await resolveEmailBinding(db,from,receivedAt);
      if(live?.id!==binding.id) return;
      const [created]=await db.query(`INSERT INTO email_inbox(message_key,binding_id,sender,original_id,received_at,state,payload,target)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING message_key`,
        [key,binding.id,from,input.messageId,receivedAt,needsProof?'confirmation':'ready',
          {subject:input.subject,text:input.text,attachments:input.attachments},target]);
      if(created && needsProof) await queueMail(db,'proof:'+key,from,binding.id,'challenge',null,input.messageId,{challengeKey:key});
    });
    return this.process(key,binding.id);
  }
  private async process(key:string,bindingId:string) {
    const [row]=await this.db.query<Stored[]>('SELECT * FROM email_inbox WHERE message_key=$1 AND binding_id=$2',[key,bindingId]);
    if(!row || row.state==='expired') return {status:'ignored'};
    if(row.state!=='ready' || !row.payload) return {status:row.state,taskId:row.task_id??undefined};
    const identity=await resolveEmailBinding(this.db,row.sender,row.received_at);
    if(identity?.id!==bindingId) {
      await this.db.query("UPDATE email_inbox SET state='expired',payload=NULL WHERE message_key=$1",[key]);
      return {status:'ignored'};
    }
    const context={from:row.sender,bindingId,messageKey:key,messageId:row.original_id,receivedAt:row.received_at.toISOString()};
    const files=row.payload.attachments.map(f=>({filename:f.filename,contentType:f.contentType,content:Buffer.from(f.base64,'base64'),...(f.inline && {inline:true})}));
    let taskId=row.target?.taskId,notice:string|undefined;
    try {
      if(row.target) {
        const result=await this.orders.reply(context,row.target,row.payload.text,files);
        taskId=result.taskId;notice=result.notice;
      } else {
        const result=await this.orders.create(context,row.payload.subject,row.payload.text,files);
        taskId=result.taskId;notice=`已收到需求并创建工单 ${taskId}。需要补充资料时，栖知会在这个邮件会话中联系你。`;
      }
    } catch(error) {
      if(!(error instanceof HttpException) || ![400,403,404,409,413,415,422].includes(error.getStatus())) throw error;
      if(![403,404].includes(error.getStatus())) notice=error.message;
    }
    await this.db.transaction(async db=>{
      if(notice) await queueMail(db,'response:'+key,row.sender,bindingId,'note',row.target ??
        (taskId?{taskId,kind:'task',revision:0}:null),row.original_id,
        {subject:replySubject(row.payload!.subject),markdown:notice});
      await db.query("UPDATE email_inbox SET state='done',task_id=$2,payload=NULL WHERE message_key=$1",[key,taskId??null]);
    });
    return {status:'done',taskId};
  }
}
