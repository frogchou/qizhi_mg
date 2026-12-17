import {ConflictException,Inject,Injectable,NotFoundException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {DataSource} from 'typeorm';
import {CONTROL_PLANE_DATA_SOURCE} from '../registry/registry.service.js';
import {canDeliverScheduled} from '../schedules/delivery-access.js';
import {EmailBindings,resolveEmailBinding} from './bindings.js';
import {EmailOrders} from './orders.js';
import {envelopeHash,mailHash,noticeParts,queueMail,replySubject,type MailEnvelope,type QueueRow} from './mail-queue.js';
import {isApproval,stripHistory} from '../../../../packages/email-review.js';

type Prepared={mail:MailEnvelope;deliveryHash?:string};
const configuredLimit=Number(process.env.MG_EMAIL_ATTACHMENT_BUDGET_BYTES);
const budget=Number.isSafeInteger(configuredLimit) && configuredLimit>0 ? configuredLimit : 12*1024*1024;
const plain=(s:string)=>s.replace(/[\r\n]+/g,' ').replace(/([\\`*_{}\[\]()<>#!|])/g,'\\$1');

@Injectable()
export class EmailOutbox {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,@Inject(EmailBindings) private bindings:EmailBindings,
    @Inject(EmailOrders) private orders:EmailOrders){}
  async sync(after='') {
    // Only the holder of a short lease dispatches a verification message.
    const verification=await this.bindings.nextVerification();
    if(verification) {
      const key='verify:'+verification.id;
      await queueMail(this.db,key,verification.to,null,'verification',null,null,{verificationId:verification.id});
      const [sent]=await this.db.query("SELECT 1 FROM email_outbox WHERE event_key=$1 AND state='sent'",[key]);
      if(sent) await this.bindings.verificationSent(verification.id);
    }
    const page=await this.orders.project(after,64);
    for(const n of page.notices) {
      const parts=noticeParts(n,budget);
      await this.db.transaction(async db=>{
        for(const [i,attachments] of parts.entries()) await queueMail(db,'order:'+n.bindingId+':'+n.key+':'+i,n.to,n.bindingId,'notice',n.target,
          n.rootMessageId,{noticeKey:n.key,part:i,parts:parts.length,attachments});
      });
    }
    await this.db.query("UPDATE email_inbox SET state='expired',payload=NULL WHERE state='confirmation' AND created_at<now()-interval '24 hours'");
    await this.db.query("UPDATE email_outbox SET state='unknown',error_class='smtp-receipt-missing' WHERE state='sending' AND lease_until<now()");
    return {next:page.next??null};
  }
  private currentNotice(r:QueueRow) {
    return this.orders.current({key:r.data.noticeKey!,bindingId:r.binding_id!,to:r.to_address,target:r.target!});
  }
  private async prepare(r:QueueRow):Promise<Prepared|null> {
    const mail:MailEnvelope={to:r.to_address,subject:'',markdown:'',messageId:r.message_id,files:[],
      ...(r.parent_id?{inReplyTo:r.parent_id,references:[r.parent_id]}:{})};
    if(r.kind==='verification'){
      const verification=await this.bindings.verificationCurrent(r.data.verificationId!);
      if(!verification || verification.to!==mail.to)return null;
      mail.subject='栖知邮箱绑定验证码';mail.markdown='你的验证码是 **'+verification.code+'**。请在已登录的栖知控制台中填写。';
      return {mail};
    }
    if((await resolveEmailBinding(this.db,r.to_address))?.id!==r.binding_id)return null;
    if(r.kind==='challenge'){
      const [p]=await this.db.query(`SELECT payload,target FROM email_inbox WHERE message_key=$1 AND binding_id=$2 AND state='confirmation'
        AND created_at>clock_timestamp()-interval '24 hours'`,[r.data.challengeKey,r.binding_id]);
      if(!p?.payload)return null;
      mail.subject=replySubject(p.payload.subject);
      if(p.target?.kind==='review') {
        const text=stripHistory(p.payload.text);
        const approve=isApproval(text,p.payload.attachments);
        const action=approve ? '验收通过' : /^要求修改/.test(text) ? '要求修改' : '验收回复';
        mail.markdown=`工单 ${p.target.taskId}（第 ${p.target.revision} 版）的「${action}」需要确认发件人身份。\n\n`+
          (approve ? '请在 24 小时内直接回复本邮件「通过」或「确认」，完成原工单的验收。' :
            '**回复节选** '+plain(text.slice(0,220))+'\n\n**附件** '+p.payload.attachments.length+
            ' 份。\n\n请在 24 小时内直接回复本邮件「确认」，提交这条验收回复。')+
          '此操作不会新建工单。如果不是你发送的，请忽略本邮件。';
        return {mail};
      }
      mail.markdown='有一封使用你邮箱地址的需求需要确认。\n\n**主题** '+plain(p.payload.subject || '无主题')+
        '\n\n**正文节选** '+plain(p.payload.text.slice(0,220))+'\n\n**附件** '+p.payload.attachments.length+' 份。'+
        '\n\n如果这是你的需求，请在 24 小时内直接回复本邮件，首行填写「确认」。原邮件的正文和附件会一并提交。若非本人发送，可忽略本邮件。';
      return {mail};
    }
    if(r.kind==='note'){
      if(r.event_key.startsWith('schedule:') && !await canDeliverScheduled(this.db,r.event_key.slice(9),'email',r.binding_id)) return null;
      return {mail:{...mail,subject:r.data.subject!,markdown:r.data.markdown!}};
    }
    const n=await this.currentNotice(r);
    if(!n)return null;
    const currentFiles=new Set(n.files.map(f=>f.id));
    const items=r.data.attachments??[];
    mail.subject=n.subject;mail.files=items.filter(f=>currentFiles.has(f.artifactId)).map(({id,filename})=>({id,filename}));
    const first=r.data.part===0;
    let body=n.markdown;
    const contentHash=n.deliveryMarkdown ? mailHash(n.deliveryMarkdown) : undefined;
    let includeContent=first && !!contentHash;
    if(n.key.startsWith('accepted:')) {
      const receipts=await this.db.query<Array<{delivery_hash:string|null;file_ids:string[]}>>(`SELECT delivery_hash,file_ids FROM email_outbox
        WHERE state='sent' AND kind='notice' AND binding_id=$1 AND target->>'taskId'=$2 AND target->>'revision'=$3
          AND data->>'noticeKey' LIKE 'review:%'`,[r.binding_id,n.target.taskId,String(n.target.revision)]);
      const delivered=new Set(receipts.flatMap(p=>p.file_ids));mail.files=mail.files.filter(f=>!delivered.has(f.id));
      if(includeContent && receipts.some(p=>p.delivery_hash===contentHash) && body.endsWith(n.deliveryMarkdown!)){
        body=body.slice(0,-n.deliveryMarkdown!.length).trimEnd()+'\n\n完整正文已在本邮件会话的验收邮件中送达。';
        includeContent=false;
      }
    }
    if(!first && !mail.files.length)return null;
    mail.markdown=first?body:`工单 ${n.target.taskId} 第 ${n.target.revision} 版的其余交付文件见附件。`;
    if((r.data.parts??1)>1)mail.markdown='交付附件，第 '+((r.data.part??0)+1)+' / '+r.data.parts+' 封。\n\n'+mail.markdown;
    if(items.some(f=>f.segments && mail.files.some(sent=>sent.id===f.id)))mail.markdown+='\n\n大文件已分段随邮件发送。请将同名的 .001、.002 等附件全部保存到同一目录，再用文件合并工具按编号顺序合并，即可还原原文件。';
    return {mail,deliveryHash:includeContent?contentHash:undefined};
  }
  async next() {
    // Skip retired notices without delaying the next active order.
    for(let pass=0;pass<12;pass++) {
      const lease=randomUUID();
      const [r]=await this.db.query<QueueRow[]>(`WITH picked AS (SELECT event_key FROM email_outbox
        WHERE (state='queued' AND ready_at<=now()) OR (state='leased' AND lease_until<now())
        ORDER BY ready_at,created_at LIMIT 1 FOR UPDATE SKIP LOCKED), selected AS (
        UPDATE email_outbox o SET state='leased',lease_id=$1,lease_until=now()+interval '5 minutes',attempts=attempts+1
        FROM picked WHERE o.event_key=picked.event_key RETURNING o.*) SELECT * FROM selected`,[lease]);
      if(!r)return {mail:null};
      const p=await this.prepare(r);
      if(!p){await this.retire(r);continue;}
      const [saved]=await this.db.query(`WITH saved AS (UPDATE email_outbox SET prepared_hash=$3,delivery_hash=$4,file_ids=$5
        WHERE event_key=$1 AND lease_id=$2 AND state='leased' RETURNING 1) SELECT * FROM saved`,
        [r.event_key,lease,envelopeHash(p.mail),p.deliveryHash??null,p.mail.files.map(f=>f.id)]);
      if(saved)return {mail:{...p.mail,id:r.event_key,lease}};
    }
    return {mail:null};
  }
  private async leased(id:string,lease:string) {
    const [r]=await this.db.query<QueueRow[]>("SELECT * FROM email_outbox WHERE event_key=$1 AND lease_id=$2 AND state='leased' AND lease_until>now()",[id,lease]);
    return r;
  }
  private async retire(r:QueueRow){
    await this.db.query("UPDATE email_outbox SET state='cancelled' WHERE event_key=$1 AND lease_id=$2 AND state='leased'",[r.event_key,r.lease_id]);
  }
  async file(id:string,lease:string,fileId:string) {
    const r=await this.leased(id,lease);
    const part=r?.data.attachments?.find(f=>f.id===fileId);
    if(!r || r.kind!=='notice' || !part)throw new NotFoundException('本次邮件没有此附件。');
    const range=part.start!==undefined && part.bytes!==undefined ? {start:part.start,bytes:part.bytes} : undefined;
    const file=await this.orders.file({key:r.data.noticeKey!,to:r.to_address,bindingId:r.binding_id!,target:r.target!},part.artifactId,range);
    if(!range)return file;
    if(file.content.byteLength!==range.bytes)throw new ConflictException('归档文件大小已变化。');
    return {filename:part.filename,contentType:'application/octet-stream',content:file.content};
  }
  async begin(id:string,lease:string){
    const r=await this.leased(id,lease);
    if(!r)return {allowed:false};
    const p=await this.prepare(r);
    if(!p){await this.retire(r);return {allowed:false};}
    if(envelopeHash(p.mail)!==r.prepared_hash){
      await this.db.query("UPDATE email_outbox SET state='queued',ready_at=now() WHERE event_key=$1 AND lease_id=$2 AND state='leased'",[id,lease]);return {allowed:false};
    }
    const rows=await this.db.query(`WITH started AS (UPDATE email_outbox SET state='sending',lease_until=now()+interval '10 minutes'
      WHERE event_key=$1 AND lease_id=$2 AND state='leased' AND lease_until>now() RETURNING 1) SELECT * FROM started`,[id,lease]);
    return {allowed:rows.length===1};
  }
  async finish(id:string,lease:string,outcome:'sent'|'retry'|'failed'|'unknown'){
    if(!['sent','retry','failed','unknown'].includes(outcome))throw new ConflictException('未知的邮件投递结果。');
    const rows=await this.db.query<Array<{state:string;kind:string;data:{verificationId?:string}}>>(`WITH changed AS (
      UPDATE email_outbox SET state=CASE WHEN $3='retry' THEN 'queued' ELSE $3 END,
        ready_at=now()+least(300,2^least(attempts,8)) * interval '1 second',sent_at=CASE WHEN $3='sent' THEN now() END,
        error_class=CASE WHEN $3='sent' THEN NULL ELSE $3 END
      WHERE event_key=$1 AND lease_id=$2 AND (state='sending' OR (state='leased' AND $3 IN ('retry','failed')) OR (state='unknown' AND $3='sent')) RETURNING state,kind,data)
      SELECT * FROM changed`,[id,lease,outcome]);
    const r=rows[0];
    if(r?.state==='sent' && r.kind==='verification')await this.bindings.verificationSent(r.data.verificationId!);
    return {recorded:!!r || !!(await this.db.query('SELECT 1 FROM email_outbox WHERE event_key=$1 AND lease_id=$2 AND state=$3',[id,lease,outcome])).length};
  }
}
