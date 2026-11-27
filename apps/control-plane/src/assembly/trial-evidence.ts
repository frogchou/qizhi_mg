import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DataSource } from 'typeorm';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { ExecutionProof, ReviewImage } from '../tasks/delivery-acceptance.js';
import type { DeliveryResultNode } from '../tasks/delivery-content.js';
import { decodePng } from '../../../../packages/codex-runtime/src/png.js';
import type { ImageSelfReview } from '../../../../packages/assembled-agent/src/native-review.js';
import { trialAgent, type Assertion } from './rules.js';
import { nativeDeliveries, validNativeSession } from './native-delivery.js';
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
  const [run]=await db.query(`SELECT c.config->'criteria' AS criteria,r.assertions,(NOT (c.config ? 'useRuntimeNative') AND c.config->'nativeSkills' ? 'codex.imagegen') AS "requiresImage",
    c.config->'useRuntimeNative'='true'::jsonb AS "usesRuntimeNative",
    (SELECT n.output->'output' FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
      WHERE p.task_id=t.id AND p.version=1 AND t.revision_number=0 AND c.package_digest=r.package_digest
        AND n.node_key='candidate' AND n.agent_id=$2 AND n.state='completed' AND n.output->>'status'='succeeded'
      LIMIT 1) AS "businessOutput"
    FROM assembly_runs r JOIN assembly_candidates c ON c.id=r.candidate_id JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1`,[taskId,trialAgent]);
  const versions=run?[]:await db.query(`SELECT DISTINCT n.node_key AS node,rel.agent_id,rel.version,c.config->'criteria' AS criteria,(NOT (c.config ? 'useRuntimeNative') AND c.config->'nativeSkills' ? 'codex.imagegen') AS "requiresImage",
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
  const root=await realpath(workspaces.taskRoot(taskId));
  if(nativeNodes.length) {
    const sessions=await db.query(`SELECT n.node_key AS node,${validNativeSession('n')} AS valid,
        n.output->'output'->'assemblyVerification'->'nativeSession' AS receipt FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id
        WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND n.node_key=ANY($2::text[])`,[taskId,nativeNodes]);
    for(const node of nativeNodes) {
      const entry=sessions.find((s:{node:string})=>s.node===node);
      if(!entry?.valid) {nativeGaps.push('节点 '+node+' 缺少与本次执行相符的 Codex 原生会话记录。');continue;}
      proofs.unshift({node,source:'codex-session:'+entry.receipt.turnId,text:'本次智能体已经完成真实 Codex 原生会话。该轮返回文字摘要 '+entry.receipt.textSha256+'，已交付的运行时文件数 '+entry.receipt.files.length+'。'});
    }
  }
  if(imageNodes.length) {
    const images=await db.query(`SELECT n.node_key AS node,i.name,i.sha256,i.storage_path,i.size_bytes,i.receipt,
      n.output->'output'->'assemblyVerification'->'preDeliveryReview' AS "selfReview", a.result_received_at AS "receivedAt",
      (SELECT max(e.occurred_at) FROM task_activity_events e WHERE e.task_id=p.task_id AND e.kind='agent_progress'
        AND e.detail->>'instanceId'=a.instance_id::text AND e.detail->>'nodeId'=n.id::text AND e.detail->>'runtimeStage'='reviewed'
        AND e.occurred_at<=a.result_received_at) AS "reviewedAt" FROM task_nodes n
      JOIN task_plans p ON p.id=n.plan_id LEFT JOIN LATERAL (${nativeDeliveries('n')}) i ON true
      LEFT JOIN task_attempts a ON a.task_node_id=n.id AND a.instance_id::text=n.output->>'instanceId' AND a.state='completed'
      WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND n.node_key=ANY($2::text[])`,[taskId,imageNodes]);
    for(const entry of images) {
      if(!entry.receipt) {if(legacyImages.has(entry.node))nativeGaps.push('节点 '+entry.node+' 缺少与本次原生生图回执相符的归档 PNG。');continue;}
      const {source,render,itemId}=entry.receipt;
      const key='codex-image:'+itemId;
      try {
        const file=await workspaces.resolveTaskPath(taskId,entry.storage_path);
        if(await realpath(file)!==resolve(root,entry.storage_path) || (await stat(file)).size!==Number(entry.size_bytes) || Number(entry.size_bytes)>12*1024*1024)
          throw new Error('file changed');
        const bytes=await readFile(file);
        if(createHash('sha256').update(bytes).digest('hex')!==entry.sha256) throw new Error('digest changed');
        decodePng(bytes);
        typedImages.set(entry.node+'\0'+entry.receipt.artifact.path+'\0'+entry.sha256,key);
        if(reviewImages.length<4) reviewImages.push({source:key,bytes});
        else nativeGaps.push('图片 '+entry.name+' 已归档，超出单轮看图上限，请人工查看。');
      } catch {
        nativeGaps.push('归档图片 '+entry.name+' 无法按原摘要读取，请检查工单文件。');
        continue;
      }
      const layout=render?'。已导出 '+render.width+'×'+render.height+(render.caption?'，使用楷体排入原文「'+render.caption.text.slice(0,280)+'」':''):'。交付原生底图';
      proofs.unshift({node:entry.node,source:key,text:'本轮 Codex 图像工具已返回可解码 PNG，底图 SHA-256 '+source.sha256+'。交付 '+entry.name+'，摘要 '+entry.sha256+layout+'。画面意境和审美需对照实际图片判断。'});
      const review:ImageSelfReview|undefined=entry.selfReview;
      if(review?.files?.some(f=>f.path===entry.receipt.artifact.path && f.sha256===entry.sha256)) {
        if(entry.reviewedAt && entry.receivedAt && review.status==='reviewed') {
          proofs.unshift({node:entry.node,source:'agent-image-review-order:'+itemId,text:'中台记录同一执行实例于 '+new Date(entry.reviewedAt).toISOString()
            +' 完成最终 PNG 的逐项看图自审，随后于 '+new Date(entry.receivedAt).toISOString()+' 接收智能体交付。两次使用的成品摘要均为 '+entry.sha256
            +'。下列逐项观察应与此时序一起核对；时间顺序由中台记录确认。'});
        }
        for(const item of review.items) {
          proofs.push({node:entry.node,source:'agent-image-review:'+itemId+'#'+item.id,
            text:'智能体在上报交付前已经查看最终 PNG '+entry.name+'，摘要 '+entry.sha256+'。对封存标准第 '+item.id+' 项记录 '+item.status+'：'+item.reason});
        }
        if(review.status==='unavailable'||legacyImages.has(entry.node)&&review.status!=='reviewed')
          nativeGaps.push(review.reason || '智能体交付前看图自审发现待核对项：'+review.items.filter(i=>i.status==='issue').map(i=>i.reason).join('；').slice(0,400));
      }
    }
  }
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
  const physical=nativeNodes.length?await archivedDeliverables(db,workspaces,taskId,nodes,reviewImages,typedImages,proofs):undefined;
  return {criteria:(run?.criteria??[]) as string[],proofs,nativeGaps,reviewImages,physical,failed:((run?.assertions??[]) as Assertion[]).filter(a=>a.required&&!a.passed).map(a=>a.name)};
}
