import { basename, posix } from 'node:path';
import type { EntityManager } from 'typeorm';
import { atomicWrite, hash, localPath } from '../../../../packages/assembled-agent/src/files.js';
import { buildTaskDelivery } from '../tasks/delivery-content.js';
import type { TaskArtifactService } from '../tasks/task-artifact.service.js';
import type { TransactionResult } from './types.js';
import type { WorkNote } from '../tasks/work-notes.js';
import { writeTransactionFile } from './files.js';

export type PendingMemory = {
  id: string; taskId: string | null; kind: string; summary: string; transactionStatus: string;
  snapshot: Record<string, unknown>; results: TransactionResult[]; createdAt: Date;
  notes?: WorkNote[];
};

export async function archiveAccepted(db: EntityManager, root: string, event: PendingMemory, artifacts: TaskArtifactService) {
  const id = event.taskId!;
  const revision = Number(event.snapshot.revision_number);
  const plans = await db.query('SELECT id,version FROM task_plans WHERE task_id=$1',[id]);
  const nodes = await db.query(`SELECT n.id,n.plan_id,n.node_key,n.capability,n.state,n.output,n.depends_on FROM task_nodes n
      JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND
      NOT EXISTS(SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id) ORDER BY n.created_at,n.id`,[id]);
  const files = await db.query('SELECT id,task_node_id,original_path,revision,sha256 FROM task_artifacts WHERE task_id=$1 ORDER BY created_at,id',[id]);
  const revisions = await db.query('SELECT revision_number,plan_version FROM task_revisions WHERE task_id=$1 AND revision_number=$2',[id,revision]);
  const acceptanceRounds = await db.query('SELECT round,revision_number,assessment FROM task_acceptance_rounds WHERE task_id=$1 AND revision_number=$2',[id,revision]);
  const delivery = buildTaskDelivery({task:event.snapshot,plans,nodes,artifacts:files,revisions,acceptanceRounds});
  const prefix = `results/${id}/r${revision}`;
  const results: TransactionResult[] = [];
  for (const [i,answer] of delivery.answers.entries()) {
    const bytes = Buffer.from(answer.body);
    const markdown = answer.format === 'markdown';
    const file = `answer-${i+1}.${markdown ? 'md' : 'txt'}`;
    const path = await atomicWrite(root,prefix,file,bytes);
    results.push({path,title:answer.title,sha256:hash(bytes),sizeBytes:bytes.length,
      mediaType:markdown?'text/markdown; charset=utf-8':'text/plain; charset=utf-8'});
  }
  for (const artifactId of delivery.artifactIds) {
    const item = await artifacts.openForDownload(id,artifactId,db);
    const original = localPath(item.originalPath);
    const path = posix.join(prefix,'files',item.taskNodeId,original);
    await writeTransactionFile(root,path,item.content);
    results.push({path,title:item.fileName,originalPath:original,artifactId,sha256:item.sha256,
      sizeBytes:item.sizeBytes,mediaType:item.mediaType});
  }
  const excerpt = delivery.answers.map(a=>a.body.trim()).filter(Boolean).join('\n').slice(0,600);
  const names = results.filter(r=>r.artifactId).map(r=>r.title).slice(0,12);
  // A revision can have private instructions. Use only the original request in the common history.
  const [origin] = await db.query<{goal:string}[]>('SELECT goal FROM tasks WHERE id=$1',[id]);
  const summary = [`已验收工单（修订 ${revision}）：${origin.goal}`,excerpt,
    names.length ? '交付文件：'+names.join('、') : ''].filter(Boolean).join('\n');
  return {results,summary,excerpt};
}

