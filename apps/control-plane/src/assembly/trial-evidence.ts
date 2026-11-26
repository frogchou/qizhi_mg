import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DataSource } from 'typeorm';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { ExecutionProof } from '../tasks/delivery-acceptance.js';
import { trialAgent, type Assertion } from './rules.js';

export function trialOutputProofs(output:unknown):ExecutionProof[] {
  if(!output || typeof output!=='object' || Array.isArray(output)) return [];
  return Object.entries(output).slice(0,24).map(([key,value])=>{
    const encoded=JSON.stringify(value);
    const description=encoded.length>480 ? '值节选 '+encoded.slice(0,480) : '完整值 '+encoded;
    return {node:'candidate',source:'trial-output:'+key.slice(0,160),
      text:'本次样例实际返回的结构化业务字段 '+key.slice(0,100)+'。'+description};
  });
}

/** The evaluator can compare frozen input with the archived output, including structured text without a narrative answer. */
export async function assemblyEvidence(db:DataSource,workspaces:TaskWorkspaceService,taskId:string) {
  const [run]=await db.query(`SELECT c.config->'criteria' AS criteria,r.assertions,
    (SELECT n.output->'output' FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
      WHERE p.task_id=t.id AND p.version=1 AND t.revision_number=0 AND c.package_digest=r.package_digest
        AND n.node_key='candidate' AND n.agent_id=$2 AND n.state='completed' AND n.output->>'status'='succeeded'
      LIMIT 1) AS "businessOutput"
    FROM assembly_runs r JOIN assembly_candidates c ON c.id=r.candidate_id JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1`,[taskId,trialAgent]);
  const versions=run?[]:await db.query(`SELECT DISTINCT rel.agent_id,rel.version,c.config->'criteria' AS criteria
    FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN assembly_releases rel ON rel.agent_id=n.agent_id AND rel.version=n.agent_version
    JOIN assembly_candidates c ON c.id=rel.candidate_id WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1)`,[taskId]);
  if(!run&&!versions.length)return;
  const proofs=trialOutputProofs(run?.businessOutput);
  const [dialogs,receipts]=await Promise.all([
    db.query(`SELECT q.id,q.title,q.answer FROM task_interactions q JOIN task_nodes n ON n.id=q.task_node_id JOIN task_plans p ON p.id=n.plan_id
      WHERE q.task_id=$1 AND q.state='resumed' AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) ORDER BY q.requested_at LIMIT 16`,[taskId]),
    db.query(`SELECT caller_id,request_key,status,receipt FROM assembly_tool_receipts WHERE task_id=$1 ORDER BY created_at LIMIT 32`,[taskId])]);
  for(const d of dialogs) proofs.push({node:'assembly',source:'task-interaction:'+d.id,text:'此工单已实际提问并恢复。'+d.title+'。用户回答 '+JSON.stringify(d.answer).slice(0,450)});
  for(const r of receipts) if(r.receipt)proofs.push({node:r.caller_id,source:'tool-receipt:'+r.request_key,
    text:'此工单平台记录的工具回执。工具 '+r.receipt.resource+'，适配器 '+r.receipt.provider+'，模式 '+r.receipt.mode+'，状态 '+r.status+'。'+
      (r.receipt.effect==='read'?'返回值 '+JSON.stringify(r.receipt.result??null).slice(0,420):'')});
  for(const a of (run?.assertions??[]) as Assertion[]) proofs.push({node:'candidate',source:'trial-assertion:'+a.name,text:(a.required?'必需':'选测')+'固定用例'+(a.passed?'通过':'失败')+'。'+a.message});
  for(const v of versions) for(const criterion of v.criteria as string[])proofs.push({node:v.agent_id,source:'approved-config:'+v.agent_id+'@'+v.version,text:'本工单绑定版本的业务规则：'+criterion});
  const files=await db.query(`SELECT 'input' AS kind,display_name AS name,workspace_relative_path AS path,sha256,size_bytes,(provenance->>'submissionPosition')::int AS position FROM task_inputs WHERE task_id=$1
    UNION ALL SELECT 'artifact',a.file_name,a.storage_path,a.sha256,a.size_bytes,NULL FROM task_artifacts a JOIN task_nodes n ON n.id=a.task_node_id
    JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1)
    AND n.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256)) ORDER BY kind,position,name LIMIT 20`,[taskId]);
  const root=await realpath(workspaces.taskRoot(taskId));
  for(const f of files) {
    if(!/\.(csv|tsv|txt|md|json)$/i.test(f.name)||Number(f.size_bytes)>256*1024)continue;
    const path=await workspaces.resolveTaskPath(taskId,f.path);
    try {
      if(await realpath(path)!==resolve(root,f.path)||(await stat(path)).size!==Number(f.size_bytes))continue;
      const bytes=await readFile(path);
      if(createHash('sha256').update(bytes).digest('hex')!==f.sha256)continue;
      const decoded=bytes.toString('utf8'),content=decoded.slice(0,2400);
      for(let i=0;i<content.length;i+=600)proofs.push({node:'assembly',source:f.kind+':'+f.name+'#'+f.sha256.slice(0,12)+'-'+i,
        text:(f.position?'用户提交顺序 '+f.position+'。':'')+(decoded.length>2400?'文件节选。':'已核验完整文件，共 '+bytes.length+' 字节。')+'\n'+content.slice(i,i+600)});
    } catch { /* An unreadable sample supplies no evidence. */ }
  }
  return {criteria:(run?.criteria??[]) as string[],proofs,failed:((run?.assertions??[]) as Assertion[]).filter(a=>a.required&&!a.passed).map(a=>a.name)};
}
