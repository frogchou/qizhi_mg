import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { DataSource } from 'typeorm';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TaskInputService } from '../tasks/task-input.service.js';
import { validateResponse } from '../tasks/task-interaction.service.js';
import { TaskSchedulerService } from '../tasks/task-scheduler.service.js';
import { publishFeishuMemory } from '../transactions/feishu-memory.js';
import { projectQuestion } from './material-templates.js';
import { markChannelInput } from './orders.js';
import { checkReceiptRevision, pendingQuestion, publicSources, questionOrigin } from './questions.js';
import { chatKey, Command, digest, eventDate, id, record, revision, str, uploadSubject, type Body, type Chat, type Origin, type Sql } from './scope.js';
import { publishSourceText, shareableUpload, sourceFiles } from './shared-source.js';

type Receipt = {received:true;complete:boolean};

function formPage(b: Body, ownerAction: boolean): {defer:boolean;skipped:string[]} {
  if (!ownerAction && (b.deferCompletion !== undefined || b.skippedFields !== undefined)) {
    throw new ForbiddenException('只有原发起人可保存本页回答。');
  }
  if (b.deferCompletion !== undefined && typeof b.deferCompletion !== 'boolean') throw new BadRequestException('保存本页的标志无效。');
  const defer = b.deferCompletion === true;
  if (b.skippedFields === undefined) return {defer,skipped:[]};
  const skipped = b.skippedFields;
  if (!defer || !Array.isArray(skipped) || skipped.length>30 || !skipped.every((key): key is string => typeof key==='string')
      || new Set(skipped).size!==skipped.length) throw new BadRequestException('本页跳过的选填项无效。');
  return {defer,skipped:[...skipped].sort()};
}

@Injectable()
export class FeishuMaterials {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource, @Inject(TaskInputService) private inputs: TaskInputService,
    @Inject(TaskSchedulerService) private scheduler: TaskSchedulerService) {}
  async collect(c: Chat, b: Body) {
    const taskId = id(b.taskId,'taskId'), interactionId = id(b.interactionId,'interactionId');
    const messageId = id(b.messageId,'messageId'), key = id(b.operationKey,'operationKey');
    const version = b.version===undefined ? '1' : id(b.version,'version');
    const fields = b.fields === undefined ? {} : record(b.fields);
    const text = b.text === undefined || b.text === '' ? '' : str(b.text,'text',16000);
    const files = sourceFiles(b,text), {uploadIds:uploads,documentUploadIds,linkOnly} = files;
    const ownerAction = b.ownerAction === true;
    const {defer,skipped} = formPage(b,ownerAction);
    const privateRef = b.privateRef===undefined ? undefined : id(b.privateRef,'privateRef');
    const number = b.revision===undefined ? undefined : revision(b.revision);
    const target = {taskId,interactionId,revision:number,privateRef,owner:ownerAction,
      occurredAt:b.occurredAt===undefined ? undefined : eventDate(b.occurredAt)};
    if (!ownerAction && !text && !uploads.length && !Object.keys(fields).length) throw new BadRequestException('请提供资料或答案。');
    const subject = uploadSubject(c,interactionId,privateRef), personal = c.chatType === 'p2p';
    const privateDocument = !personal && uploads.some(uploadId => !shareableUpload(files,uploadId));
    const command = new Command<Receipt>(c,'material',key,{taskId,interactionId,messageId,version,fields,text,uploads,ownerAction,linkOnly,documentUploadIds,
      privateRef,revision:number,...(defer?{deferCompletion:true}:{}),...(skipped.length?{skippedFields:skipped}:{})});
    const receipt = async (db: Sql) => {
      const prior = await command.prior(db);
      if (prior) await checkReceiptRevision(db,taskId,interactionId);
      return prior;
    };
    const writable = async (db: Sql, task: Origin, write=false) => {
      const q = await pendingQuestion(db,task,interactionId,write);
      const projection = projectQuestion(q,personal,personal || await publicSources(db,task));
      if (ownerAction && (projection.privateOnly || privateDocument)) throw new ForbiddenException('请在发起人的机器人单聊填写此问题。');
      return {q,safe:projection.fields};
    };
    const initial = await this.db.transaction(async db => {
      const task = await questionOrigin(db,c,target);
      const prior = await receipt(db);
      if (prior) return {prior};
      const {safe} = await writable(db,task);
      return {attachText:!!text && !ownerAction && !safe.length};
    });
    if (initial.prior) {
      if (initial.prior.complete) await this.resume(taskId,interactionId);
      return initial.prior;
    }
    // Unmarked, older questions accept evidence without delegating their decision to the sender.
    const note = initial.attachText ? await this.inputs.stageUpload({ownerSubject:subject,originalFilename:'补充资料.txt',
      mediaType:'text/plain',stream:Readable.from([Buffer.from(text)])}) : undefined;
    try {
      const result = await this.inputs.withFrozenUploads(taskId,[...uploads,...(note?[note.id]:[])],subject,async(db,freeze) => {
        const task = await questionOrigin(db,c,target);
        const prior = await receipt(db);
        if (prior) return prior;
        const {q,safe} = await writable(db,task,true);
        if (text && !ownerAction && !safe.length && !note) throw new ConflictException('待补项的资料来源已变化，请重新提交。');
        const required = q.response_schema.required ?? [];
        if (skipped.some(k => !Object.hasOwn(q.response_schema.properties,k) || Object.hasOwn(Object.prototype,k) ||
            required.includes(k) || Object.hasOwn(fields,k))) throw new BadRequestException('只能跳过本页未填写的选填项。');
        for (const k of Object.keys(fields)) {
          if (!Object.hasOwn(q.response_schema.properties,k) || Object.hasOwn(Object.prototype,k) ||
              (!ownerAction && !safe.includes(k))) throw new ForbiddenException('此字段需要发起人明确回答。');
        }
        const [previousMessage] = await db.query('SELECT 1 FROM feishu_materials WHERE interaction_id=$1 AND message_id=$2',[interactionId,messageId]);
        if (previousMessage) throw new ConflictException('该来源消息已提交。');
        if (task.transaction_id) {
          await db.query('SELECT id FROM factory_transactions WHERE id=$1 FOR UPDATE',[task.transaction_id]);
          const [withdrawn] = await db.query("SELECT 1 FROM feishu_withdrawals WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 AND message_id=$4 AND version IN ('',$5)",
            [...chatKey(c),messageId,version]);
          if (withdrawn) throw new ConflictException('资料消息已撤回。');
        }
        const frozen = await freeze();
        const supplied = {...fields};
        if (!ownerAction && safe.length === 1 && supplied[safe[0]] === undefined) {
          const summary = text || frozen.filter((_,i) => personal || shareableUpload(files,uploads[i])).map(f => f.displayName).join('、');
          if (summary) supplied[safe[0]] = summary;
        }
        validateResponse({...q.response_schema,required:[]},supplied);
        await db.query(`INSERT INTO feishu_materials(interaction_id,message_id,actor_open_id,content,fields,input_ids,private_contribution,skipped_fields)
          VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,[interactionId,messageId,c.openId,text,JSON.stringify(supplied),frozen.map(f=>f.id),personal,skipped]);
        // A private grant retains attribution in feishu_materials. Older releases treat every feishu_task_inputs row as group-visible.
        if (!privateRef) {
          for (const [i,f] of frozen.entries()) {
            const privateContent = personal || (i<uploads.length && !shareableUpload(files,uploads[i]));
            await markChannelInput(db,taskId,f,messageId,c.openId,privateContent);
          }
        }
        if (task.transaction_id && !ownerAction && !personal) {
          const source = {transactionId:task.transaction_id,taskId,kind:'material' as const,sourceMessageId:messageId,
            actorOpenId:c.openId,version};
          const summary = text || Object.entries(supplied).map(([k,v]) => k+' '+String(v)).join('\n');
          await publishSourceText(db,source,summary,files);
          for (const [i,uploadId] of uploads.entries()) if (shareableUpload(files,uploadId)) {
            const f = frozen[i];
            await publishFeishuMemory(db,{...source,sourceKey:`file:${messageId}:${i}`,summary:f.displayName,inputId:f.id});
          }
        }
        const contributions = await db.query<{fields:Body;input_ids:string[]}[]>(`SELECT fields,input_ids FROM feishu_materials WHERE interaction_id=$1
          ORDER BY created_at,message_id`,[interactionId]);
        const answer = Object.assign(Object.create(null) as Body,...contributions.map(x=>x.fields));
        const complete = !defer && (ownerAction || (!personal && !privateDocument && safe.length > 0 && required.every(k=>safe.includes(k))))
          && required.every(k => Object.hasOwn(answer,k));
        if (ownerAction && !defer && !complete) throw new BadRequestException('请补齐本轮问题的必填项。');
        if (complete) {
          validateResponse(q.response_schema,answer);
          const answerKey = 'feishu-' + digest(key);
          await db.query(`UPDATE task_interactions SET state='answered',answer=$2::jsonb,answer_message=$3,
            answered_by_subject=$4,answered_at=clock_timestamp(),idempotency_key=$5 WHERE id=$1`,
            [interactionId,JSON.stringify(answer),text || null,subject,answerKey]);
          const fileIds = contributions.flatMap(x=>x.input_ids);
          const attachments = await db.query(`SELECT id,display_name AS "displayName",media_type AS "mediaType",size_bytes::int AS "sizeBytes",sha256
            FROM task_inputs WHERE task_id=$1 AND id=ANY($2::text[]) ORDER BY array_position($2::text[],id)`,[taskId,fileIds]);
          await db.query(`INSERT INTO task_interaction_messages(interaction_id,sequence,role,content,structured_content,attachments)
            VALUES($1,2,'user',$2,$3::jsonb,$4::jsonb)`,[interactionId,text || null,JSON.stringify(answer),JSON.stringify(attachments)]);
          await db.query(`INSERT INTO task_activity_events(task_id,kind,state,message,detail,source)
            VALUES($1,'human_interaction_answered','awaiting_user_input','已通过飞书提交回答。',$2::jsonb,'control_plane')`,
            [taskId,JSON.stringify({interactionId,attachmentCount:attachments.length})]);
        }
        const result:Receipt = {received:true,complete};
        await command.save(db,result);
        return result;
      });
      if (result.complete) await this.resume(taskId,interactionId);
      return result;
    } finally {
      if (note) await this.inputs.discardStagedUpload(note.id,subject);
    }
  }
  private async resume(taskId: string, interactionId: string) {
    const [q] = await this.db.query("SELECT 1 FROM task_interactions WHERE task_id=$1 AND id=$2 AND state='answered'",[taskId,interactionId]);
    if (q) await this.scheduler.resumeInteraction(taskId,interactionId);
  }
}
