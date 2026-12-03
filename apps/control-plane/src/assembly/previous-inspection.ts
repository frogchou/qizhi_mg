import type { DataSource } from 'typeorm';
import { trialAgent } from './rules.js';
import type { Snapshot } from './operations.js';
import { TaskArtifactService } from '../tasks/task-artifact.service.js';
import { TaskWorkspaceService } from '../tasks/task-workspace.service.js';

type ExampleEvidence = {label:string;input?:unknown;expected?:unknown;actual?:unknown};
type DiagnosticNode = {node:string;capability:string|null;state:string;output:unknown;message:string|null;evidenceCount:number;artifactCount:number};
type Archive = {id:string;name:string;size:number;sha256:string;type:string};
const textMedia = /^(text\/|application\/(?:json|xml)(?:;|$))/i;

function excerpt(value:unknown,limit:number) {
  const text=typeof value==='string'?value:JSON.stringify(value);
  return text && text.length>limit ? text.slice(0,limit)+'…（节选）' : text;
}

async function inspectArchive(reader:TaskArtifactService,taskId:string,file:Archive):Promise<ExampleEvidence> {
  const archived={name:file.name,mediaType:file.type,size:Number(file.size),sha256:file.sha256};
  const evidence:ExampleEvidence={label:'该次测试的归档交付',actual:archived};
  if (Number(file.size)>2*1024*1024 || (!textMedia.test(file.type) && file.type!=='image/png')) return evidence;
  try {
    const {content}=await reader.openForDownload(taskId,file.id);
    if(textMedia.test(file.type)) {
      const decoded=new TextDecoder('utf-8',{fatal:true}).decode(content);
      evidence.actual={...archived,text:excerpt(decoded,1400)};
    } else if(content.length>=33 && content.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
      content.readUInt32BE(8)===13 && content.toString('ascii',12,16)==='IHDR') {
      evidence.actual={...archived,pngHeader:{width:content.readUInt32BE(16),height:content.readUInt32BE(20),bitDepth:content[24],colorType:content[25]}};
    }
  } catch {
    // Retain the archived identity if a historical file is unavailable or no longer verifies.
    evidence.actual={...archived,contentStatus:'未取得可校验的文件内容'};
  }
  return evidence;
}

/** A trial is an example of how the program behaved. Keep these inputs and outputs separate from its reusable specification. */
export async function previousTrial(db:DataSource,workspaceRoot:string,op:Snapshot,expectedDigest?:string) {
  const empty={assertions:[],findings:{review:[],failedNodes:[],childReturns:[],receipts:[]},inspection:[] as ExampleEvidence[],feedback:op.optimizationFeedback??''};
  if(!op.priorRunId) return empty;
  const [r]=await db.query(`SELECT r.task_id AS "taskId",r.assertions,r.feedback,
    coalesce(attempt.snapshot->>'goal',t.goal) AS goal,attempt.snapshot->'input' AS input,
    CASE WHEN attempt.state='failed' THEN left(attempt.message,1200) END AS "preparationFailure",
    review.criteria,review.assessment->'items' AS findings,review.assessment->'evidence' AS evidence
    FROM assembly_runs r JOIN assembly_candidates c ON c.id=r.candidate_id JOIN tasks t ON t.id=r.task_id
    LEFT JOIN assembly_operations attempt ON attempt.id=r.id AND attempt.kind='trial' AND attempt.draft_id=c.draft_id
    LEFT JOIN LATERAL (SELECT ar.criteria,ar.assessment FROM task_acceptance_rounds ar WHERE ar.task_id=t.id AND
      (CASE WHEN $4::boolean THEN ar.id=$5::uuid ELSE ar.revision_number=t.revision_number END)
      ORDER BY ar.round DESC LIMIT 1) review ON true
    WHERE r.id=$1 AND c.id=$2 AND ($3::text IS NULL OR c.package_digest=$3) AND r.package_digest=c.package_digest`,
    [op.priorRunId,op.priorCandidateId,expectedDigest??null,Object.hasOwn(op,'priorReviewId'),op.priorReviewId??null]);
  if(!r) throw Error('所选测试与原生成包不匹配，无法使用该次结果优化。');
  const task=r.taskId;
  const [nodes,archives,attachments,receipts]=await Promise.all([
    db.query<DiagnosticNode[]>(`SELECT n.node_key AS node,n.capability,n.state,
      CASE WHEN n.node_key='candidate' AND n.agent_id=$2 THEN n.output->'output' END AS output,
      left(coalesce(n.output->'output'->>'message',n.output->'error'->>'message'),1200) AS message,
      CASE WHEN jsonb_typeof(n.output->'evidence')='array' THEN jsonb_array_length(n.output->'evidence') ELSE 0 END AS "evidenceCount",
      CASE WHEN jsonb_typeof(n.output->'artifacts')='array' THEN jsonb_array_length(n.output->'artifacts') ELSE 0 END AS "artifactCount"
      FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND p.version=1
      ORDER BY (n.node_key='candidate') DESC,n.created_at LIMIT 32`,[task,trialAgent]),
    db.query<Archive[]>(`SELECT DISTINCT ON (f.original_path) f.id,f.file_name AS name,f.media_type AS type,f.sha256,f.size_bytes AS size
      FROM task_artifacts f JOIN task_nodes n ON n.id=f.task_node_id JOIN task_plans p ON p.id=n.plan_id
      WHERE f.task_id=$1 AND p.task_id=f.task_id AND p.version=1 AND n.node_key='candidate' AND n.agent_id=$2
        AND n.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',f.original_path,'sha256',f.sha256))
      ORDER BY f.original_path,f.revision DESC LIMIT 12`,[task,trialAgent]),
    db.query(`SELECT i.display_name AS name,i.media_type AS type,i.size_bytes AS size,i.sha256
      FROM task_inputs i JOIN task_plans p ON p.task_id=i.task_id AND p.version=1
      WHERE i.task_id=$1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p.plan->'nodes')='array' THEN p.plan->'nodes' ELSE '[]'::jsonb END) n
        WHERE n->>'id'='candidate' AND n->'taskInputBindings' @> jsonb_build_array(jsonb_build_object('inputId',i.id)))
      ORDER BY i.created_at,i.id LIMIT 12`,[task]),
    db.query(`SELECT (coalesce(receipt,'{}'::jsonb)-'result') || jsonb_build_object('status',status,'requestKey',request_key) AS summary
      FROM assembly_tool_receipts WHERE task_id=$1 ORDER BY created_at LIMIT 24`,[task]),
  ]);
  const findings=op.optimizationReview?.findings??r.findings??[];
  const inspection:ExampleEvidence[]=[{label:'所选试跑的需求和业务输入',input:{goal:excerpt(r.goal,3500),fields:excerpt(r.input,3500)},
    expected:excerpt(op.optimizationReview?.criteria??r.criteria??[],4000),actual:excerpt(nodes.find(n=>n.node==='candidate')?.output,4500)}];
  if(op.optimizationReview) {
    const review=op.optimizationReview;
    inspection.push({label:'操作时这次样例的验收记录',actual:{state:review.state,round:review.reviewRound,
      decision:review.reviewDecision,acceptedFeedback:excerpt(review.feedback,1400)}});
  }
  if(attachments.length) inspection.push({label:'该次工单冻结的输入资料',input:attachments});
  if(attachments.length && Array.isArray(r.evidence)) {
    const fragments=r.evidence.filter((e:{source?:string})=>typeof e?.source==='string'&&attachments.some((file:{name:string;sha256:string})=>e.source!.startsWith('input:'+file.name+'#'+file.sha256.slice(0,12)+'-'))).slice(0,8);
    for(const fragment of fragments) inspection.push({label:'该次输入资料的核验摘录',input:excerpt(fragment.text,650)});
  }
  const reader=new TaskArtifactService(db,new TaskWorkspaceService({root:workspaceRoot, db}));
  // Read files sequentially to keep memory bounded even for a trial with many artifacts.
  for(const file of archives) inspection.push(await inspectArchive(reader,task,file));
  return {assertions:r.assertions??[],feedback:op.optimizationFeedback??r.feedback??'',inspection,
    findings:{review:findings,preparationFailure:r.preparationFailure??null,failedNodes:nodes.filter(n=>n.state==='failed').map(({node,capability,message})=>({node,capability,message})),
      childReturns:nodes.filter(n=>n.node!=='candidate').map(({node,capability,state,evidenceCount,artifactCount})=>({node,capability,state,evidenceCount,artifactCount})),
      receipts:receipts.map((row:{summary:unknown})=>row.summary)}};
}
