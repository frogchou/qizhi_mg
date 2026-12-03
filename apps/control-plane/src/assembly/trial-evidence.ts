import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DataSource } from 'typeorm';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { ExecutionProof, ReviewImage } from '../tasks/delivery-acceptance.js';
import type { DeliveryResultNode } from '../tasks/delivery-content.js';
import { AssemblyPlatformLimitError, checkImageBytes, ImageBudgetConfigurationError } from '../../../../packages/codex-runtime/src/image-limits.js';
import { pngDimensions } from '../../../../packages/codex-runtime/src/png.js';
import { trialAgent } from './rules.js';
import { derivedImageReceipts, nativeDeliveries, validNativeSession, type DerivedImage } from './native-delivery.js';
import { currentTrialPlan } from './trial-plan.js';
import { archivedDeliverables } from './archived-deliverables.js';

export function trialOutputProofs(output:unknown,withNativeExport=false):ExecutionProof[] {
  if(!output || typeof output!=='object' || Array.isArray(output)) return [];
  return Object.entries(output).filter(([key])=>key!=='assemblyVerification').slice(0,24).map(([key,value])=>{
    const encoded=JSON.stringify(value);
    const description=encoded.length>480 ? '值节选 '+encoded.slice(0,480) : '完整值 '+encoded;
    return {node:'candidate',source:'trial-output:'+key.slice(0,160),
      text:(withNativeExport?'业务程序在宿主排版和看图前给出的字段 ':'本次样例实际返回的结构化业务字段 ')+key.slice(0,100)+'。'+description};
  });
}

/** The evaluator can compare frozen input with the archived output, including structured text without a narrative answer. */
export async function assemblyEvidence(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,nodes:DeliveryResultNode[]=[]) {
  const [run]=await db.query(`SELECT c.id AS "candidateId",(NOT (c.config ? 'useRuntimeNative') AND c.config->'nativeSkills' ? 'codex.imagegen') AS "requiresImage",
    c.config->'useRuntimeNative'='true'::jsonb AS "usesRuntimeNative",
    t.revision_number AS "revisionNumber",
    (SELECT n.output->'output' FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
      WHERE p.task_id=t.id AND ${currentTrialPlan}
        AND n.node_key='candidate' AND n.agent_id=$2 AND n.state='completed' AND n.output->>'status'='succeeded'
      LIMIT 1) AS "businessOutput"
    FROM assembly_runs r JOIN assembly_candidates c ON c.id=r.candidate_id JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1`,[taskId,trialAgent]);
  const versions=run?[]:await db.query(`SELECT DISTINCT n.node_key AS node,(NOT (c.config ? 'useRuntimeNative') AND c.config->'nativeSkills' ? 'codex.imagegen') AS "requiresImage",
    c.config->'useRuntimeNative'='true'::jsonb AS "usesRuntimeNative"
    FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN assembly_releases rel ON rel.agent_id=n.agent_id AND rel.version=n.agent_version
    JOIN assembly_candidates c ON c.id=rel.candidate_id WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1)`,[taskId]);
  if(!run&&!versions.length)return;
  const proofs=trialOutputProofs(run?.businessOutput,Boolean(run?.requiresImage));
  const bindings:{node:string;requiresImage:boolean;usesRuntimeNative:boolean}[]=run?[{...run,node:'candidate'}]:versions;
  const nativeNodes=bindings.filter(b=>b.usesRuntimeNative).map(b=>b.node);
  const legacyImages=new Set(bindings.filter(b=>b.requiresImage).map(b=>b.node));
  const imageNodes=[...new Set([...legacyImages,...nativeNodes])];
  const nativeGaps:string[]=[];
  const reviewImages:ReviewImage[]=[];
  const typedImages=new Map<string,string>();
  const derived=new Map<string,DerivedImage>();
  const root=await realpath(await workspaces.resolveTaskRoot(taskId));
  if(nativeNodes.length) {
    const sessions=await db.query(`SELECT n.node_key AS node,${validNativeSession('n')} AS valid,
        n.output->'output'->'assemblyVerification'->'nativeSession' AS receipt FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
        WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND n.node_key=ANY($2::text[])`,[taskId,nativeNodes]);
    for(const node of nativeNodes) {
      const entry=sessions.find((s:{node:string})=>s.node===node);
      if(!entry?.valid) {nativeGaps.push('节点 '+node+' 缺少与本次执行相符的 Codex 原生会话记录。');continue;}
      for(const image of derivedImageReceipts(entry.receipt))derived.set(node+'\0'+image.path+'\0'+image.sha256,image);
      proofs.unshift({node,source:'codex-session:'+entry.receipt.turnId,text:'本次智能体已经完成真实 Codex 原生会话。该轮返回文字摘要 '+entry.receipt.textSha256+'，已交付的运行时文件数 '+entry.receipt.files.length+'。'});
    }
  }
  if(imageNodes.length) {
    const images=await db.query(`SELECT n.node_key AS node,i.name,i.sha256,i.storage_path,i.size_bytes,i.receipt FROM task_nodes n
      JOIN task_plans p ON p.id=n.plan_id LEFT JOIN LATERAL (${nativeDeliveries('n')}) i ON true
      WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND n.node_key=ANY($2::text[])`,[taskId,imageNodes]);
    for(const entry of images) {
      if(!entry.receipt) {if(legacyImages.has(entry.node))nativeGaps.push('节点 '+entry.node+' 缺少与本次原生生图回执相符的归档 PNG。');continue;}
      const {source,render,itemId}=entry.receipt;
      const key='codex-image:'+itemId;
      let geometry:string;
      try {
        const file=await workspaces.resolveTaskPath(taskId,entry.storage_path);
        if(await realpath(file)!==resolve(root,entry.storage_path) || (await stat(file)).size!==Number(entry.size_bytes))
          throw new Error('file changed');
        checkImageBytes(Number(entry.size_bytes),'export');
        const bytes=await readFile(file);
        if(createHash('sha256').update(bytes).digest('hex')!==entry.sha256) throw new Error('digest changed');
        const {w,h}=pngDimensions(bytes,'export');
        geometry=w+'×'+h;
        if(render&&(w!==render.width||h!==render.height)) {
          nativeGaps.push(`归档 PNG ${entry.name} 实际尺寸 ${geometry}，回执要求 ${render.width}×${render.height}。`);
          continue;
        }
        typedImages.set(entry.node+'\0'+entry.receipt.artifact.path+'\0'+entry.sha256,key);
        if(reviewImages.length<4) reviewImages.push({source:key,bytes});
        else nativeGaps.push('图片 '+entry.name+' 已归档，超出单轮看图上限，请人工查看。');
      } catch(error) {
        const reason=error instanceof AssemblyPlatformLimitError||error instanceof ImageBudgetConfigurationError?
          ' 当前节点未完成解码核验。'+error.message:' 未能按原摘要读取并解码，请检查工单文件。';
        nativeGaps.push('归档图片 '+entry.name+reason);
        continue;
      }
      const caption=render?.caption?'。使用楷体排入原文「'+render.caption.text.slice(0,280)+'」':'';
      proofs.unshift({node:entry.node,source:key,text:`本轮 Codex 生图底图 SHA-256 ${source.sha256}。交付 ${entry.name} 经解码为 PNG，原始尺寸 ${geometry} 像素，文件 ${entry.size_bytes} 字节，SHA-256 ${entry.sha256}${caption}。`});
    }
  }
  const [dialogs,receipts]=await Promise.all([
    db.query(`SELECT q.id,q.title,q.answer FROM task_interactions q JOIN task_nodes n ON n.id=q.task_node_id JOIN task_plans p ON p.id=n.plan_id
      WHERE q.task_id=$1 AND q.state='resumed' AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) ORDER BY q.requested_at LIMIT 16`,[taskId]),
    db.query(`SELECT log.caller_id,log.request_key,log.status,log.receipt FROM assembly_tool_receipts log
      WHERE log.task_id=$1 AND (NOT $2::boolean OR EXISTS(SELECT 1 FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
        WHERE n.id=log.caller_id AND p.task_id=log.task_id AND p.version=(SELECT current_plan_version FROM tasks WHERE id=$1)))
      ORDER BY (log.receipt->>'effect'='external_write') DESC NULLS LAST,log.created_at LIMIT 32`,[taskId,(run?.revisionNumber??0)>0])]);
  for(const d of dialogs) proofs.push({node:'assembly',source:'task-interaction:'+d.id,text:'此工单已实际提问并恢复。'+d.title+'。用户回答 '+JSON.stringify(d.answer).slice(0,450)});
  const writes:{source:string;mode:'real'|'simulated'}[]=[];
  const attemptedWrites:string[]=[];
  for(const r of receipts) if(r.receipt){
    const source='tool-receipt:'+r.caller_id+'/'+r.request_key;
    const result=r.receipt.result;
    if(r.receipt.effect==='external_write')attemptedWrites.push(source);
    if(r.status==='completed'&&r.receipt.effect==='external_write'&&result!=null&&result.isError!==true&&['real','simulated'].includes(r.receipt.mode))
      writes.push({source,mode:r.receipt.mode});
    proofs.push({node:r.caller_id,source,
    text:'此工单平台记录的工具回执。工具 '+r.receipt.resource+'，适配器 '+r.receipt.provider+'，模式 '+r.receipt.mode+'，状态 '+r.status+'。'+
      (r.receipt.effect==='read'?'返回值 '+JSON.stringify(result??null).slice(0,420):
        result?.structuredContent?'返回记录 '+JSON.stringify(Object.fromEntries(Object.entries(result.structuredContent)
          .filter(([key,value])=>['id','recordId','status','httpStatus','created'].includes(key)&&['number','string','boolean'].includes(typeof value)))).slice(0,300):'')});
  }
  const files=await db.query(`SELECT 'input' AS kind,display_name AS name,workspace_relative_path AS path,sha256,size_bytes,(provenance->>'submissionPosition')::int AS position
    FROM task_inputs i WHERE i.task_id=$1 AND (NOT $2::boolean OR EXISTS (
      SELECT 1 FROM task_input_audits grant_log JOIN task_nodes n ON n.id=grant_log.detail->>'taskNodeId' JOIN task_plans p ON p.id=n.plan_id
      WHERE grant_log.task_id=i.task_id AND grant_log.task_input_id=i.id AND grant_log.action='bound_to_node' AND n.node_key='candidate'
        AND p.task_id=i.task_id AND p.version=(SELECT current_plan_version FROM tasks WHERE id=$1)))
    UNION ALL SELECT 'artifact',a.file_name,a.storage_path,a.sha256,a.size_bytes,NULL FROM task_artifacts a JOIN task_nodes n ON n.id=a.task_node_id
    JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1)
    AND n.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256)) ORDER BY kind,position,name LIMIT 20`,[taskId,(run?.revisionNumber??0)>0]);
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
  const physical=await archivedDeliverables(db,workspaces,taskId,nodes,reviewImages,typedImages,proofs,derived);
  return {context:{writes,attemptedWrites},proofs,nativeGaps,reviewImages,physical};
}
