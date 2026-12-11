import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { ensureDirectory } from '../../../../packages/assembled-agent/src/files.js';
import type { EntityManager } from 'typeorm';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { copyTransactionFile } from './files.js';
import type { FactoryTransaction, TransactionContext, TransactionResult } from './types.js';

type Reader = Pick<EntityManager,'query'>;
type Publication = {
  transactionId: string; taskId: string; kind: 'conclusion'|'material'|'delivery';
  sourceKey: string; version: string; summary: string; sourceMessageId: string; actorOpenId?: string;
  receiptId?: string; inputId?: string; artifactId?: string;
};

async function lockGroup(db: Reader, id: string) {
  const [group] = await db.query("SELECT id FROM factory_transactions WHERE id=$1 AND owner_kind='channel_group' FOR UPDATE", [id]);
  if (!group) throw new NotFoundException('该群事务不存在。');
}

/** Only callers that have authorized the candidate, material, or individual delivery receipt may publish. */
export async function publishFeishuMemory(db: EntityManager, item: Publication) {
  await lockGroup(db,item.transactionId);
  if (!item.sourceKey || !item.version || !item.sourceMessageId || (item.kind==='delivery' && !item.receiptId) ||
      (item.inputId && item.artifactId) || (item.artifactId && item.kind!=='delivery')) {
    throw new BadRequestException('群共享记录的来源或交付凭据无效。');
  }
  const [origin] = await db.query(`SELECT t.state,i.sha256 AS input_hash,a.sha256 AS artifact_hash
    FROM tasks t LEFT JOIN task_inputs i ON i.task_id=t.id AND i.id=$3
    LEFT JOIN task_artifacts a ON a.task_id=t.id AND a.id=$4
    WHERE t.id=$1 AND t.transaction_id=$2 AND t.source_system='feishu'`,
    [item.taskId,item.transactionId,item.inputId??null,item.artifactId??null]);
  if (!origin || (item.inputId && !origin.input_hash) || (item.artifactId && !origin.artifact_hash) ||
      (item.kind==='delivery' && origin.state!=='accepted')) throw new ConflictException('无法从这张工单发布该共享条目。');
  const digest = origin.input_hash ?? origin.artifact_hash ?? createHash('sha256').update(item.summary).digest('hex');
  const [prior] = await db.query(`SELECT id,kind,summary,source_message_id,sha256 FROM feishu_group_memory
    WHERE transaction_id=$1 AND source_key=$2 AND version=$3`,[item.transactionId,item.sourceKey,item.version]);
  if (prior) {
    if (prior.kind!==item.kind || prior.sha256!==digest || prior.source_message_id!==item.sourceMessageId || prior.summary!==item.summary)
      throw new ConflictException('同一来源版本已有不同的共享内容。');
    return String(prior.id);
  }
  const [created] = await db.query(`INSERT INTO feishu_group_memory
    (transaction_id,task_id,kind,source_key,version,source_message_id,actor_open_id,receipt_id,summary,input_id,artifact_id,sha256)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [item.transactionId,item.taskId,item.kind,item.sourceKey,item.version,item.sourceMessageId,item.actorOpenId??null,item.receiptId??null,
      item.summary,item.inputId??null,item.artifactId??null,digest]);
  return String(created.id);
}

export async function revokeFeishuMemory(db: EntityManager, transactionId: string, sourceMessageId: string,version?:string) {
  await lockGroup(db,transactionId);
  await db.query(`UPDATE feishu_group_memory SET revoked_at=clock_timestamp()
    WHERE transaction_id=$1 AND source_message_id=$2 AND revoked_at IS NULL AND ($3::text IS NULL OR version=$3)`,[transactionId,sourceMessageId,version??null]);
}

/** Capture the latest published version of each source under the same group lock as publication and revocation. */
export async function freezeFeishuMemory(db: EntityManager, workspaces: TaskWorkspaceService, taskId: string, transactionId: string) {
  await lockGroup(db,transactionId);
  const entries = await db.query(`SELECT m.*,coalesce(i.original_filename,a.file_name) AS name,
    coalesce(i.workspace_relative_path,a.storage_path) AS path,coalesce(i.media_type,a.media_type) AS media_type,
    coalesce(i.size_bytes,a.size_bytes) AS size_bytes FROM (
      SELECT DISTINCT ON (source_key) * FROM feishu_group_memory WHERE transaction_id=$1
      ORDER BY source_key,created_at DESC,id DESC
    ) m LEFT JOIN task_inputs i ON i.id=m.input_id AND i.task_id=m.task_id
    LEFT JOIN task_artifacts a ON a.id=m.artifact_id AND a.task_id=m.task_id WHERE m.revoked_at IS NULL`,[transactionId]);
  const root = await workspaces.resolveTaskRoot(taskId,db);
  await ensureDirectory(root,'shared-snapshot');
  for (const entry of entries) {
    let file: TransactionResult | null = null;
    if (entry.input_id || entry.artifact_id) {
      const name = entry.name;
      if (!name || basename(name)!==name || name==='.' || name==='..' || /[\\/\x00-\x1f]/.test(name) || !entry.path)
        throw new ConflictException('群共享文件缺少有效的归档记录。');
      const path = 'shared-snapshot/'+entry.id+'/'+name.replace(/[<>:"|?*]/g,'_');
      file = {path,title:name,mediaType:entry.media_type,sizeBytes:Number(entry.size_bytes),sha256:entry.sha256,
        ...(entry.artifact_id?{artifactId:entry.artifact_id}:{})};
      await copyTransactionFile(await workspaces.resolveTaskRoot(entry.task_id,db),entry.path,root,path,file);
    }
    await db.query('INSERT INTO feishu_task_memory(task_id,memory_id,frozen_file) VALUES($1,$2,$3::jsonb)',
      [taskId,entry.id,file ? JSON.stringify(file) : null]);
  }
}

export async function feishuTaskContext(db: Reader, taskId: string, root: string): Promise<TransactionContext> {
  const [group] = await db.query<FactoryTransaction[]>(`SELECT g.id,g.name,g.description,g.status,
    g.created_at AS "createdAt",g.updated_at AS "updatedAt" FROM tasks t JOIN factory_transactions g ON g.id=t.transaction_id
    WHERE t.id=$1 AND t.source_system='feishu' AND g.owner_kind='channel_group'`,[taskId]);
  if (!group) throw new NotFoundException('找不到本单冻结的群事务。');
  const entries = await db.query<Array<{id:string;kind:string;summary:string;createdAt:string;file:TransactionResult|null}>>(`
    SELECT m.id,m.kind,m.summary,m.created_at AS "createdAt",s.frozen_file AS file
    FROM feishu_task_memory s JOIN feishu_group_memory m ON m.id=s.memory_id
    WHERE s.task_id=$1 AND m.transaction_id=$2 ORDER BY m.created_at DESC,m.id`,[taskId,group.id]);
  return {...group,root,groupSnapshot:true,directories:[{path:'shared-snapshot',purpose:'本工单冻结的群共享文件'}],
    memory:entries.map(({file,...entry})=>({...entry,taskId:null,transactionStatus:'active',results:file?[file]:[]})),
    files:entries.flatMap(e=>e.file?[e.file]:[])};
}
