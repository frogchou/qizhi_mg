import {createHash,randomUUID} from 'node:crypto';
import {BadRequestException} from '@nestjs/common';
import type {EntityManager} from 'typeorm';
import type {EmailNotice,EmailTarget} from './orders.js';

export type Sql = Pick<EntityManager,'query'>;
export const mailHash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const serviceAccount=()=>(process.env.MG_EMAIL_ACCOUNT || 'qizhiagent@163.com').trim().toLowerCase();
export function headerId(id:unknown):string {
  if(typeof id!=='string' || !/^<[^<>\s\x00-\x1f\x7f]{1,994}>$/.test(id)) throw new BadRequestException('无效的邮件标识。');
  return id;
}
// Keep the original subject stable across receipts, questions, revisions and split attachments.
export function replySubject(subject:string) {
  const original=subject.trim().replace(/^(?:(?:re|回复|回覆|答复)\s*[:：]\s*)+/iu,'');
  return 'Re: '+(original || '栖知工单');
}
export type AttachmentPart = {id:string;artifactId:string;filename:string;start?:number;bytes?:number;segments?:number};
export type EnvelopeData = {subject?:string; markdown?:string; challengeKey?:string; verificationId?:string;
  noticeKey?:string; part?:number; parts?:number; attachments?:AttachmentPart[]};
export type QueueRow = {event_key:string;binding_id:string|null;to_address:string;message_id:string;parent_id:string|null;
  kind:'challenge'|'verification'|'note'|'notice';target:EmailTarget|null;data:EnvelopeData;state:string;lease_id:string;prepared_hash:string|null};
export type MailEnvelope = {to:string;messageId:string;inReplyTo?:string;references?:string[]; subject:string;markdown:string;
  files:{id:string;filename:string}[]};
export async function queueMail(db:Sql, key:string, to:string, bindingId:string|null, kind:QueueRow['kind'],
  target:EmailTarget|null,parent:string|null,data:EnvelopeData) {
  const domain=serviceAccount().split('@')[1];
  await db.query(`INSERT INTO email_outbox(event_key,binding_id,to_address,message_id,parent_id,kind,target,data)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(event_key) DO NOTHING`,
    [key,bindingId,to,'<qizhi.'+randomUUID()+'@'+domain+'>',parent,kind,target,data]);
}
export const envelopeHash=(m:MailEnvelope)=>mailHash(JSON.stringify([m.messageId,m.to,m.subject,m.markdown,m.files.map(f=>[f.id,f.filename])]));
export function noticeParts(notice:EmailNotice, budget:number) {
  const parts:AttachmentPart[][]=[[]];let used=0;
  for(const item of notice.files) {
    const size=item.size ?? budget, count=Math.max(1,Math.ceil(size/budget));
    for(let i=0;i<count;i++){
      const start=i*budget,bytes=Math.min(size-start,budget);
      if(parts.at(-1)!.length>=12 || (parts.at(-1)!.length && used+bytes>budget)) {parts.push([]);used=0;}
      const file:AttachmentPart=count===1 ? {id:item.id,artifactId:item.id,filename:item.filename} :
        {id:item.id+'/'+start+'/'+bytes,artifactId:item.id,filename:item.filename+'.'+String(i+1).padStart(Math.max(3,String(count).length),'0'),start,bytes,segments:count};
      parts.at(-1)!.push(file);used+=bytes;
    }
  }
  return parts;
}
