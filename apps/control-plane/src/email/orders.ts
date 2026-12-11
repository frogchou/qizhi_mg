import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { DataSource, EntityManager } from 'typeorm';
import { pendingQuestion } from '../intake/questions.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TaskArtifactService, type ArtifactRange } from '../tasks/task-artifact.service.js';
import { TaskInputService } from '../tasks/task-input.service.js';
import { TaskSchedulerService } from '../tasks/task-scheduler.service.js';
import { TaskService } from '../tasks/tasks.service.js';
import { emailAddress } from './bindings.js';
import { readEmailAnswer } from './orders-form.js';
import { currentNotice, noticesForOrder, orderOrigin, orderPage, type EmailNotice, type EmailTarget, type NoticeRef } from './orders-notices.js';
import { boundSender, OrderCommand, type EmailActionReceipt, type EmailAttachment, type EmailContext } from './orders-receipts.js';

export type {EmailNotice,EmailTarget,EmailContext,EmailAttachment};
const closed='这封邮件对应的待办已经处理或发生变化。请回复本工单最新的问题或验收邮件。';
class ReplayedReply extends Error { constructor(readonly receipt:EmailActionReceipt){super();} }

async function replyOrigin(db:EntityManager,c:EmailContext,target:EmailTarget){
  const origin=await orderOrigin(db,target.taskId,{to:emailAddress(c.from),bindingId:c.bindingId,receivedAt:new Date(c.receivedAt)});
  if(!origin) throw new ForbiddenException('此邮件绑定无权处理该工单。');
  return origin;
}
function reviewDecision(text:string,files:EmailAttachment[]) {
  const body=text.trim();
  // Mail clients can append a CID logo even to a text-only acceptance. Explicit file attachments still require revision.
  if (/^通过[。.!！]?$/.test(body) && files.every(f=>f.inline && /^image\//i.test(f.contentType))) return {accept:true,message:''};
  const revise=body.match(/^要求修改[\s：:，,。]*(.*)$/s);
  if (revise && (revise[1].trim() || files.length)) return {accept:false,message:revise[1].trim()};
  throw new BadRequestException('请回复「通过」，或回复「要求修改」并写明修改意见或附上修改资料。');
}

@Injectable()
export class EmailOrders {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db:DataSource,
    @Inject(TaskService) private tasks:TaskService,@Inject(TaskInputService) private inputs:TaskInputService,
    @Inject(TaskArtifactService) private artifacts:TaskArtifactService,@Inject(TaskSchedulerService) private scheduler:TaskSchedulerService){}

  private async stage<T>(subject:string,files:EmailAttachment[],consume:(ids:string[])=>Promise<T>):Promise<T> {
    const limits=this.inputs.limits();
    if (files.length>limits.maxInputCount || files.reduce((sum,f)=>sum+f.content.length,0)>limits.maxTotalBytes)
      throw new BadRequestException('附件超过本单允许的数量或总字节限制。');
    const ids:string[]=[];
    try {
      for(const f of files) {
        const upload=await this.inputs.stageUpload({ownerSubject:subject,originalFilename:f.filename,mediaType:f.contentType,
          stream:Readable.from([f.content])});
        ids.push(upload.id);
      }
      return await consume(ids);
    } finally {
      await Promise.all(ids.map(id=>this.inputs.discardStagedUpload(id,subject)));
    }
  }

  async create(c:EmailContext,subject:string,text:string,files:EmailAttachment[]):Promise<{taskId:string}> {
    const title=subject.trim(),body=text.trim();
    const goal=title && body && title!==body ? title+'\n\n'+body : body||title;
    if(!goal) throw new BadRequestException('请在邮件正文写明工单需求。');
    const command=new OrderCommand(c,subject,text,files);
    const prior=await this.db.transaction(async db=>{
      await boundSender(db,c);
      return command.prior(db);
    });
    return this.stage(command.subject,prior?[]:files,async inputIds=>{
      const result=await this.tasks.createChannelTask('email',{goal,inputIds,uploadSubject:command.subject,
        prepare:async db=>{
          const sender=await boundSender(db,c);
          const replay=await command.prior(db);
          return replay ? {replay:{taskId:replay.taskId,state:'received'}} : {ownerTokenId:sender.tokenId};
        },
        commit:async(db,taskId)=>{
          const sender=await boundSender(db,c);
          await db.query(`INSERT INTO email_origins(task_id,binding_id,owner_token_id,address,root_message_id,subject)
            VALUES($1,$2,$3,$4,$5,$6)`,[taskId,sender.id,sender.tokenId,sender.address,c.messageId,subject]);
          await command.save(db,taskId);
        }});
      return {taskId:result.taskId};
    });
  }

  async reply(c:EmailContext,target:EmailTarget,text:string,files:EmailAttachment[]):Promise<EmailActionReceipt> {
    const command=new OrderCommand(c,target,text,files);
    const check=async (db:EntityManager)=>{
      const task=await replyOrigin(db,c,target);
      const prior=await command.prior(db);
      if(prior) return prior;
      if(task.revision_number!==target.revision || target.kind==='task' ||
          (target.kind==='review' && task.state!=='awaiting_review')) return command.save(db,target.taskId,closed);
    };
    let receipt=await this.db.transaction(check);
    if(!receipt) {
      try {
        if(target.kind==='question') {
          receipt=await this.answer(c,command,target,text,files);
        } else {
          const decision=reviewDecision(text,files);
          const fence={source:'email' as const,key:command.actionKey,revisionNumber:target.revision,uploadSubject:command.subject,
            authorize:async(db:EntityManager)=>{
              await replyOrigin(db,c,target);
              const prior=await command.prior(db);
              if(prior) throw new ReplayedReply(prior);
            },
            committed:async(db:EntityManager)=>{await command.save(db,target.taskId);}};
          const reviewId=target.reviewId??undefined;
          if(decision.accept) await this.tasks.reviewTask(target.taskId,'accept',reviewId,fence);
          else await this.stage(command.subject,files,inputIds=>this.tasks.requestRevision(target.taskId,
            {decision:'revise',reviewId,message:decision.message,inputIds},command.actionKey,fence));
          receipt={taskId:target.taskId};
        }
      } catch(error) {
        if(error instanceof ReplayedReply) receipt=error.receipt;
        else if(error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException) {
          const notice=error instanceof BadRequestException?error.message:closed;
          receipt=await this.db.transaction(async db=>{
            await replyOrigin(db,c,target);
            return await command.prior(db)??await command.save(db,target.taskId,notice);
          });
        } else throw error;
      }
    }
    // A process can exit after committing the answer but before resuming the node.
    if(!receipt.notice && target.kind==='question' && target.interactionId) {
      const [waiting]=await this.db.query("SELECT 1 FROM task_interactions WHERE task_id=$1 AND id=$2 AND state='answered'",
        [target.taskId,target.interactionId]);
      if(waiting) await this.scheduler.resumeInteraction(target.taskId,target.interactionId);
    }
    return receipt;
  }

  private answer(c:EmailContext,command:OrderCommand,target:EmailTarget,text:string,files:EmailAttachment[]) {
    const {taskId,interactionId}=target;
    if(!interactionId) throw new BadRequestException('回复缺少对应问题，请回复本工单的问题邮件。');
    return this.stage(command.subject,files,ids=>this.inputs.withFrozenUploads(taskId,ids,command.subject,async(db,freeze)=>{
      const task=await replyOrigin(db,c,target);
      const prior=await command.prior(db);
      if(prior) return prior;
      if(task.revision_number!==target.revision) return command.save(db,taskId,closed);
      const q=await pendingQuestion(db,task,interactionId,true);
      const response=readEmailAnswer(q.response_schema,text,files.map(f=>f.filename));
      const frozen=await freeze();
      const attachments=frozen.map(({id,displayName,mediaType,sizeBytes,sha256})=>({id,displayName,mediaType,sizeBytes,sha256}));
      await db.query(`UPDATE task_interactions SET state='answered',answer=$2,answer_message=$3,answered_by_subject=$4,
        answered_at=clock_timestamp(),idempotency_key=$5 WHERE id=$1`,[interactionId,JSON.stringify(response),text||null,'email:'+c.bindingId,command.actionKey]);
      await db.query(`INSERT INTO task_interaction_messages(interaction_id,sequence,role,content,structured_content,attachments)
        VALUES($1,2,'user',$2,$3,$4)`,[interactionId,text||null,JSON.stringify(response),JSON.stringify(attachments)]);
      await db.query(`INSERT INTO task_activity_events(task_id,kind,state,message,detail,source)
        VALUES($1,'human_interaction_answered','awaiting_user_input','已通过邮件提交回答。',$2,'control_plane')`,
        [taskId,{interactionId,attachmentCount:frozen.length}]);
      return command.save(db,taskId);
    }));
  }

  async project(after='',limit=100):Promise<{notices:EmailNotice[];next?:string}>{
    if(!Number.isInteger(limit)||limit<1||limit>500) throw new BadRequestException('分页大小须为 1 到 500。');
    const page=await orderPage(this.db,after,limit);
    const notices:EmailNotice[]=[];
    for(const row of page.slice(0,limit)) {
      const current=await this.db.transaction(async db=>{
        const task=await orderOrigin(db,row.task_id);
        return task?noticesForOrder(db,task):[];
      });
      notices.push(...current);
    }
    return {notices,...(page.length>limit?{next:page[limit-1].task_id}:{})};
  }
  current(ref:NoticeRef):Promise<EmailNotice|null> {
    return this.db.transaction(db=>currentNotice(db,ref));
  }
  file(ref:NoticeRef,id:string,range?:ArtifactRange):Promise<EmailAttachment> {
    return this.db.transaction(async db=>{
      const notice=await currentNotice(db,ref);
      if(!notice?.files.some(f=>f.id===id)) throw new NotFoundException('当前邮件没有这份交付文件。');
      const f=await this.artifacts.openForDownload(ref.target.taskId,id,db,range);
      return {filename:f.fileName,contentType:f.mediaType,content:f.content};
    });
  }
}
