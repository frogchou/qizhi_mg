import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { Readable } from 'node:stream';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { TaskInputService, type TaskInputSummary } from '../tasks/task-input.service.js';
import { TaskService } from '../tasks/tasks.service.js';
import { publishFeishuMemory, revokeFeishuMemory } from '../transactions/feishu-memory.js';
import { binding, chatKey, Command, eventDate, group, id, ids, lock, origin, record, str, uploadSubject, type Body, type Chat, type Sql } from './scope.js';
import { publishSourceText, shareableUpload, sourceFiles, type SourceFiles } from './shared-source.js';
import { pendingQuestion, questionOrigin } from './questions.js';

type Candidate = {messageId:string;openId:string;text:string;version:string} & SourceFiles;
type Created = {taskId:string;state:string};
function candidates(value: unknown, c: Chat): Candidate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || (value.length && c.chatType !== 'group')) throw new BadRequestException('候选资料只能来自本群。');
  const selected = value.map(raw => {
    const item = record(raw);
    const text = item.text === '' || item.text === undefined ? '' : str(item.text,'text',16000);
    const files = sourceFiles(item,text);
    if (!text && !files.uploadIds.length) throw new BadRequestException('候选项缺少内容。');
    return {messageId:id(item.messageId,'messageId'),openId:id(item.openId,'openId'),text,
      version:id(item.version,'version'),...files};
  });
  if (new Set(selected.map(i => i.messageId)).size !== selected.length) throw new BadRequestException('重复的候选消息。');
  return selected;
}
export async function markChannelInput(db: Sql, taskId: string, input: TaskInputSummary, messageId: string, openId: string, privateContent: boolean) {
  await db.query('INSERT INTO feishu_task_inputs(task_id,input_id,source_message_id,actor_open_id,private_content) VALUES($1,$2,$3,$4,$5)',
    [taskId,input.id,messageId,openId,privateContent]);
}

@Injectable()
export class FeishuOrders {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource,
    @Inject(TaskService) private tasks: TaskService, @Inject(TaskInputService) private inputs: TaskInputService) {}
  async create(c: Chat, body: Body) {
    const key = id(body.operationKey,'operationKey'), messageId = id(body.messageId,'messageId');
    const goal = str(body.goal,'goal',32000).trim(), selected = candidates(body.candidates,c);
    const directFiles = sourceFiles(body,goal), {uploadIds:direct,documentUploadIds} = directFiles;
    const datasets = body.datasetIds === undefined ? undefined : ids(body.datasetIds,'datasetIds');
    const inputIds = [...direct,...selected.flatMap(i=>i.uploadIds)];
    const expectedBinding = body.bindingId === undefined ? undefined : id(body.bindingId,'bindingId');
    const occurredAt = eventDate(body.occurredAt);
    const request = {messageId,goal,selected,direct,documentUploadIds,datasets:datasets ?? [],expectedBinding,occurredAt:occurredAt.toISOString()};
    // Older commands hashed omitted and explicitly empty lists identically. Replay their original receipt.
    const command = datasets?.length ? new Command<Created>(c,'create',key,request)
      : new Command<Created>(c,'create',key,{...request,datasetMode:datasets ? 'selected' : 'owner'},request);
    let ownerTokenId: string, transactionId: string|undefined;
    const created = await this.tasks.createFeishuTask({
      goal,inputIds,uploadSubject:uploadSubject(c,messageId),
      prepare: async (db: EntityManager) => {
        transactionId = await group(db,c);
        const user = await binding(db,c,occurredAt);
        if (!user || (expectedBinding && user.bindingId !== expectedBinding)) throw new ForbiddenException('本次未创建工单。请先在栖知完成飞书绑定，再重新发送需求。');
        ownerTokenId = user.id;
        const replay = await command.prior(db);
        if (replay) {
          await origin(db,c,replay.taskId,true);
          return {replay};
        }
        await lock(db,['demand',...chatKey(c),messageId]);
        const [old] = await db.query('SELECT 1 FROM feishu_origins WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 AND message_id=$4',[...chatKey(c),messageId]);
        if (old) throw new ConflictException('此消息已经创建工单。');
        if (transactionId) {
          // Serialize candidate publication and withdrawals with the group snapshot taken by the task creator.
          await db.query('SELECT id FROM factory_transactions WHERE id=$1 FOR UPDATE',[transactionId]);
        }
        const [withdrawn] = await db.query(`SELECT 1 FROM feishu_withdrawals w JOIN unnest($4::text[],$5::text[]) s(message_id,version)
          ON s.message_id=w.message_id AND (w.version='' OR w.version=s.version)
          WHERE w.app_id=$1 AND w.tenant_key=$2 AND w.chat_id=$3`,
          [...chatKey(c),[messageId,...selected.map(i=>i.messageId)],['',...selected.map(i=>i.version)]]);
        if (withdrawn) throw new ConflictException('来源消息已撤回或编辑，请重新确认候选。');
        return {ownerTokenId,transactionId,scope:{authorizedDatasetIds:datasets}};
      },
      commit: async (db: EntityManager, taskId: string, frozen: TaskInputSummary[]) => {
        await db.query(`INSERT INTO feishu_origins(task_id,app_id,tenant_key,chat_id,chat_type,open_id,owner_token_id,message_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[taskId,...chatKey(c),c.chatType,c.openId,ownerTokenId,messageId]);
        const byUpload = new Map(frozen.map(f => [f.provenance.uploadId,f]));
        for (const uploadId of direct) await markChannelInput(db,taskId,byUpload.get(uploadId)!,messageId,c.openId,
          c.chatType==='p2p' || !shareableUpload(directFiles,uploadId));
        for (const item of selected) {
          const source = {transactionId:transactionId!,taskId,sourceMessageId:item.messageId,actorOpenId:item.openId,version:item.version};
          await publishSourceText(db,{...source,kind:'conclusion'},item.text,item);
          for (const [idx,uploadId] of item.uploadIds.entries()) {
            const file = byUpload.get(uploadId)!;
            await markChannelInput(db,taskId,file,item.messageId,item.openId,!shareableUpload(item,uploadId));
            if (shareableUpload(item,uploadId)) await publishFeishuMemory(db,{...source,kind:'material',sourceKey:`file:${item.messageId}:${idx}`,summary:file.displayName,inputId:file.id});
          }
        }
        await command.save(db,{taskId,state:'received'});
      }
    });
    return {taskId:created.taskId,state:'received'};
  }

  async result(c: Chat, body: Body) {
    const key = id(body.operationKey,'operationKey');
    return this.db.transaction(async db => {
      await group(db,c);
      if (!(await binding(db,c))) throw new ForbiddenException('飞书绑定无效。');
      await lock(db,['command',...chatKey(c),'create',key]);
      const [row] = await db.query<{result:Created}[]>(`SELECT result FROM feishu_commands
        WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3 AND operation='create' AND operation_key=$4`,[...chatKey(c),key]);
      if (row) await origin(db,c,row.result.taskId,true);
      return {result:row?.result ?? null};
    });
  }
  async retract(c: Chat, body: Body) {
    const messageId = id(body.messageId,'messageId');
    const version = body.version===undefined ? undefined : id(body.version,'version');
    return this.db.transaction(async db => {
      await lock(db,['demand',...chatKey(c),messageId]);
      const [groupRow] = c.chatType==='group' ? await db.query('SELECT transaction_id FROM feishu_groups WHERE app_id=$1 AND tenant_key=$2 AND chat_id=$3',chatKey(c)) : [];
      if (groupRow) await db.query('SELECT id FROM factory_transactions WHERE id=$1 FOR UPDATE',[groupRow.transaction_id]);
      // An authentic recall is still effective if it arrives after a leave, or before the group is first observed.
      await db.query(`INSERT INTO feishu_withdrawals(app_id,tenant_key,chat_id,message_id,version)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...chatKey(c),messageId,version??'']);
      if (groupRow) await revokeFeishuMemory(db,groupRow.transaction_id,messageId,version);
      return {retracted:true};
    });
  }

  limits() { return this.inputs.limits(); }
  async upload(c: Chat, target: string, key: string|undefined, sha: string|undefined,
    file: {filename:string;mimetype:string;file:Readable}, privateRef?: string) {
    if (sha !== undefined && !/^[a-f0-9]{64}$/.test(sha)) throw new BadRequestException('文件摘要格式无效。');
    const subject = uploadSubject(c,target,privateRef);
    const authorize = async (db: EntityManager) => {
      const [q] = privateRef ? [] : await db.query('SELECT task_id FROM task_interactions WHERE id=$1',[target]);
      if (q || privateRef) {
        const task = await questionOrigin(db,c,{taskId:q?.task_id,interactionId:target,privateRef});
        await pendingQuestion(db,task,target);
      } else {
        await group(db,c);
        if (!(await binding(db,c))) throw new ForbiddenException('只能为此群的明确待补项上传资料。');
      }
    };
    await this.db.transaction(authorize);
    const pending = await this.inputs.stageUpload({ownerSubject:subject,originalFilename:file.filename,mediaType:file.mimetype,stream:file.file});
    const answer = await this.db.transaction(async db => {
      await authorize(db);
      if (sha && pending.sha256 !== sha) return {error:'文件摘要不符。'};
      if (!key) return {uploadId:pending.id};
      await lock(db,['upload',subject,key]);
      const [prior] = await db.query(`SELECT u.id,u.sha256,u.original_filename,u.media_type,u.state,u.expires_at FROM feishu_uploads f
        JOIN task_input_uploads u ON u.id=f.upload_id WHERE f.subject=$1 AND f.upload_key=$2`,[subject,key]);
      if (prior && (prior.sha256 !== pending.sha256 || prior.original_filename !== pending.originalFilename || prior.media_type !== pending.mediaType)) {
        return {error:'同一上传键已用于不同文件。'};
      }
      if (prior && (prior.state === 'consumed' || (prior.state === 'ready' && new Date(prior.expires_at) > new Date()))) return {uploadId:prior.id as string};
      await db.query(`INSERT INTO feishu_uploads(subject,upload_key,upload_id) VALUES($1,$2,$3)
        ON CONFLICT(subject,upload_key) DO UPDATE SET upload_id=excluded.upload_id`,[subject,key,pending.id]);
      return {uploadId:pending.id};
    }).catch(async error => {
      await this.inputs.discardStagedUpload(pending.id,subject);
      throw error;
    });
    if (answer.uploadId !== pending.id) await this.inputs.discardStagedUpload(pending.id,subject);
    if (answer.error) throw new ConflictException(answer.error);
    return {uploadId:answer.uploadId};
  }
}
