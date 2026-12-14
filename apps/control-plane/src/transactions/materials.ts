import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { EntityManager } from 'typeorm';
import { canonicalDirectory, ensureDirectory, hash, localPath, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { checkedText, projectDirectories } from './initialize.js';
import type { TransactionDirectory, TransactionResult } from './types.js';

type FrozenInput = {
  id:string; originalFilename:string; sourceType:string; storagePath:string;
  sha256:string; sizeBytes:string | number; mediaType:string;
};

async function matchesArchive(root:string, item:TransactionResult) {
  try {
    const bytes = await readRegular(root,item.path,item.sizeBytes);
    if (bytes.length !== item.sizeBytes || hash(bytes) !== item.sha256) throw new Error('digest');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new ConflictException('事务中已有的资料副本不符合登记摘要。');
  }
}

/** Call in the same database transaction as the memory publisher. The project lock serializes registrations and closure. */
export async function registerTransactionMaterial(db:EntityManager, workspaces:TaskWorkspaceService, id:string, raw:unknown, actor:string):Promise<string> {
  const body = raw as {taskId?:unknown;inputId?:unknown;directory?:unknown} | null;
  const taskId = checkedText(body?.taskId,'来源工单标识',160);
  const inputId = checkedText(body?.inputId,'附件标识',160);
  const [{path:directory}] = projectDirectories([{path:body?.directory,purpose:'原始资料'}]);
  const [project] = await db.query<Array<{status:string;directories:TransactionDirectory[]}>>(
    "SELECT status,directories FROM factory_transactions WHERE id=$1 AND owner_kind='personal' AND test_candidate_id IS NULL FOR UPDATE",[id]);
  if (!project) throw new NotFoundException('事务不存在。');
  if (project.status !== 'active') throw new ConflictException('请先恢复事务，再登记原始资料。');
  if (!project.directories.some(d=>d.path === directory)) throw new BadRequestException('请选择事务中已登记的资料目录。');
  const [source] = await db.query<FrozenInput[]>(`SELECT i.id,i.original_filename AS "originalFilename",i.source_type AS "sourceType",
    i.workspace_relative_path AS "storagePath",i.sha256,i.size_bytes AS "sizeBytes",i.media_type AS "mediaType"
    FROM task_inputs i JOIN tasks t ON t.id=i.task_id
    WHERE t.transaction_id=$1 AND t.id=$2 AND i.id=$3 AND i.source_type<>'agent_artifact'
      AND i.source_ref ? 'uploadId' AND NOT (i.source_ref ?| ARRAY['transactionId','artifactId'])
      AND NOT (i.provenance ?| ARRAY['transactionId','artifactId','resultPath'])
      AND EXISTS (SELECT 1 FROM task_input_audits a
        WHERE a.task_id=t.id AND a.task_input_id=i.id AND a.action='frozen')`,[id,taskId,inputId]);
  if (!source) throw new NotFoundException('该事务工单中没有这份原始附件。');
  const sourcePath = localPath(source.storagePath);
  const [inputs,owner,original,name,...tail] = sourcePath.split('/');
  if (inputs !== 'inputs' || owner !== inputId || original !== 'original' || !name || tail.length) {
    throw new ConflictException('原始附件存储位置与工单记录不符。');
  }
  // Distinct attachments can share their original name. An upload's identity and configured directory are stable.
  const key = hash(inputId);
  const root = await canonicalDirectory(workspaces.transactionRoot(id));
  const item: TransactionResult = {path:posix.join(directory,key,name),title:source.originalFilename,originalPath:source.originalFilename,
    sha256:source.sha256,sizeBytes:Number(source.sizeBytes),mediaType:source.mediaType};
  if (!await matchesArchive(root,item)) {
    const taskRoot = await canonicalDirectory(workspaces.taskRoot(taskId,id));
    const bytes = await readRegular(taskRoot,sourcePath,item.sizeBytes).catch(()=>{
      throw new ConflictException('无法读取与工单记录相符的冻结附件。');
    });
    if (bytes.length !== item.sizeBytes || hash(bytes) !== item.sha256) throw new ConflictException('冻结附件的大小或摘要有变动。');
    const parent = await ensureDirectory(root,directory);
    const staging = await mkdtemp(join(parent,'.material-'));
    try {
      await writeFile(join(staging,name),bytes,{flag:'wx',mode:0o600});
      // Renaming a complete directory cannot replace an existing nonempty archive.
      await rename(staging,join(parent,key));
    } finally {
      await rm(staging,{recursive:true,force:true});
    }
  }
  const [prior] = await db.query<Array<{id:string}>>(`SELECT id FROM transaction_memory
    WHERE transaction_id=$1 AND task_id=$2 AND kind='material_added' AND snapshot->>'inputId'=$3 AND snapshot->>'directory'=$4`,
    [id,taskId,inputId,directory]);
  if (prior) return prior.id;
  const [event] = await db.query<Array<{id:string}>>(`INSERT INTO transaction_memory
    (transaction_id,task_id,kind,summary,transaction_status,snapshot,results,actor_token_id)
    VALUES($1,$2,'material_added',$3,'active',$4::jsonb,$5::jsonb,$6) RETURNING id`,[
    id,taskId,`登记原始资料「${item.title}」至 ${directory}`,
    JSON.stringify({inputId,directory,sourceType:source.sourceType,originalFilename:source.originalFilename}),JSON.stringify([item]),actor,
  ]);
  return event.id;
}
