import { ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { resolveEmailBinding } from './bindings.js';
import type { EmailTarget } from './orders-notices.js';

export type EmailContext={from:string;bindingId:string;messageKey:string;receivedAt:string;messageId:string};
export type EmailAttachment={filename:string;contentType:string;content:Buffer;inline?:boolean};
export type EmailActionReceipt={taskId:string;notice?:string};
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');

/** Protect the original sender's authority until the transaction consuming this message commits. */
export async function boundSender(db:EntityManager,c:EmailContext) {
  await db.query(`SELECT t.id FROM console_tokens t JOIN email_bindings b ON b.token_id=t.id
    WHERE b.id::text=$1 FOR SHARE OF t,b`,[c.bindingId]);
  const binding=await resolveEmailBinding(db,c.from,new Date(c.receivedAt));
  if (!binding || binding.id!==c.bindingId) throw new ForbiddenException('邮件发起人的绑定已失效。');
  return binding;
}

export class OrderCommand {
  readonly subject:string;
  readonly actionKey:string;
  private readonly requestHash:string;
  constructor(private c:EmailContext,target:EmailTarget|string,body:string,files:EmailAttachment[]) {
    this.actionKey='email-'+hash(JSON.stringify([c.bindingId,c.messageId]));
    this.subject=this.actionKey;
    const targetKey=typeof target==='string' ? ['create',target] :
      ['reply',target.taskId,target.kind,target.revision,target.interactionId??null,target.reviewId??null];
    this.requestHash=hash(JSON.stringify([c.messageId,targetKey,body,files.map(f=>[f.filename,f.contentType,hash(f.content),...(f.inline?['inline']:[])])]));
  }
  async prior(db:EntityManager):Promise<EmailActionReceipt|undefined>{
    const c=this.c;
    // Both a transport retry and a redelivery under a different mailbox UID identify the same action.
    for(const lock of ['key:'+c.messageKey,'message:'+c.messageId]) {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['email-order',c.bindingId,lock])]);
    }
    const [row]=await db.query(`SELECT task_id,notice,request_hash FROM email_order_receipts
      WHERE binding_id=$1 AND (message_key=$2 OR message_id=$3)`,[c.bindingId,c.messageKey,c.messageId]);
    if(row?.request_hash && row.request_hash!==this.requestHash) throw new ConflictException('此邮件标识已用于另一份内容。');
    return row ? {taskId:row.task_id,...(row.notice?{notice:row.notice}:{})} : undefined;
  }
  async save(db:EntityManager,taskId:string,notice?:string):Promise<EmailActionReceipt>{
    const c=this.c;
    await db.query(`INSERT INTO email_order_receipts(binding_id,message_key,message_id,task_id,request_hash,notice)
      VALUES($1,$2,$3,$4,$5,$6)`,[c.bindingId,c.messageKey,c.messageId,taskId,this.requestHash,notice??null]);
    return notice?{taskId,notice}:{taskId};
  }
}
