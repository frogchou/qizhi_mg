import { basename } from 'node:path';
import type { EntityManager } from 'typeorm';
import type { CompiledTaskPlan } from '../../../../packages/agent-protocol/src/index.js';
import { hash, localPath } from '../../../../packages/assembled-agent/src/files.js';
import { copyTransactionFile } from '../transactions/files.js';
import type { TransactionContext, TransactionMemory, TransactionResult } from '../transactions/types.js';

/** File bindings stay local to this work order, including when two orders reuse one result. */
export function transactionInputId(taskId: string, result: TransactionResult): string {
  return 'tx-' + hash(JSON.stringify([taskId, result.path, result.sha256]));
}

export function transactionFileIndex(taskId: string, context: TransactionContext) {
  return context.files.map(file => ({
    inputId: transactionInputId(taskId, file), title: file.title, path: file.path,
    source: file.path.startsWith('results/') ? 'accepted_result' : 'registered_material',
    mediaType: file.mediaType, sizeBytes: file.sizeBytes,
  }));
}

export function transactionBrief(context: TransactionContext) {
  // Never carry work notes into the collaborative brief, even after narrowing its audience.
  const includeNotes = !context.everShared && !context.groupSnapshot;
  // Preserve whole decisions, newest first, without flooding every plan in a long-running project.
  const decisions:Pick<TransactionMemory,'id'|'summary'|'taskId'|'createdAt'>[]=[];
  let remaining=32_000;
  for (const {id,summary,taskId,createdAt} of context.decisions??[]) {
    const item={id,summary,taskId,createdAt};
    remaining-=JSON.stringify(item).length+1;
    if (remaining<0) break;
    decisions.push(item);
  }
  const additionalDecisions=(context.decisions?.length??0)-decisions.length;
  return {
    id:context.id, name:context.name, description:context.description,
    ...(decisions.length ? {decisions} : {}),
    ...(additionalDecisions ? {additionalDecisions} : {}),
    memory:context.memory.filter(m=>m.kind!=='decision').slice(0,8).map(({id,kind,summary,createdAt,taskId,notes}) => ({kind,summary:summary.slice(0,1000),createdAt,taskId,
      ...(includeNotes && notes?.length?{memoryId:id,noteCount:notes.length,notes:notes.slice(-4).map(n=>({...n,text:n.text.slice(0,500),
        ...(n.text.length>500?{truncated:true}:{})}))}:{})})),
  };
}

/** Freeze only catalog entries selected by the validated plan. */
export async function freezeTransactionBindings(manager: EntityManager, taskId: string, workspace: string, context: TransactionContext, plan: CompiledTaskPlan) {
  const wanted = new Set(plan.nodes.flatMap(n => n.type === 'agent_call' ? (n.taskInputBindings ?? []).map(b => b.inputId) : []));
  for (const file of context.files) {
    const id = transactionInputId(taskId, file);
    if (!wanted.has(id)) continue;
    const path = localPath(file.path);
    const accepted = path.startsWith('results/');
    const reserved = ['memory','tasks','results'].includes(path.split('/')[0].toLowerCase());
    const orderFile = file.orderSource && /^tasks\/[^/]+\/(inputs|artifacts)\//.exec(path)?.[1] === file.orderSource;
    if (!accepted && !orderFile && (reserved || !context.directories.some(dir => path.startsWith(dir.path + '/')))) {
      throw new Error('只能绑定此事务的工单文件、正式成果或已登记的项目资料。');
    }
    const stored = 'inputs/transaction/' + path;
    await copyTransactionFile(context.root, path, workspace, stored, file);
    const source = {transactionId:context.id, resultPath:path};
    const sourceType = accepted || file.orderSource === 'artifacts' || (context.groupSnapshot && file.artifactId) ? 'agent_artifact' : 'uploaded_file';
    const provenance = {...source, sourceType, ...(context.groupSnapshot ? {feishuGroupMemory:true} : {})};
    await manager.query(`INSERT INTO task_inputs(id,task_id,source_type,display_name,original_filename,media_type,size_bytes,sha256,workspace_relative_path,source_ref,provenance)
      VALUES ($1,$2,$11,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
    [id,taskId,file.title.slice(0,255),basename(path),file.mediaType,file.sizeBytes,file.sha256,stored,source,provenance,sourceType]);
  }
}
