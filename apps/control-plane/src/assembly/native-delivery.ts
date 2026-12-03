/** Only registered PNGs from this node whose immutable digest matches a host-issued image receipt. */
export function nativeDeliveries(node:'n'|'sample') {
  const receipts=node+".output->'output'->'assemblyVerification'->'runtimeArtifacts'";
  return `SELECT a.id,a.file_name AS name,a.sha256,a.storage_path,a.size_bytes,r AS receipt FROM task_artifacts a
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${receipts})='array' THEN ${receipts} ELSE '[]'::jsonb END) r
    WHERE a.task_node_id=${node}.id AND a.media_type='image/png' AND a.size_bytes>0
      AND r->>'skill'='codex.imagegen' AND length(r->>'threadId')>0 AND length(r->>'turnId')>0 AND length(r->>'itemId')>0
      AND r->'source'->>'sha256' ~ '^[0-9a-f]{64}$' AND r->'artifact'->>'sha256'=a.sha256 AND r->'artifact'->>'path'=a.original_path
      AND ${node}.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256))`;
}

/** The sealed host adds this receipt only after a real native turn. Bind it to the successful reporting attempt. */
export function validNativeSession(node:'n'|'sample') {
  const s=node+".output->'output'->'assemblyVerification'->'nativeSession'";
  return `coalesce((length(${s}->>'threadId')>0 AND length(${s}->>'turnId')>0
    AND ${s}->>'textSha256' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${s}->'files')='array'
    AND EXISTS (SELECT 1 FROM task_attempts completed WHERE completed.task_node_id=${node}.id AND completed.state='completed'
      AND completed.result_received_at IS NOT NULL AND completed.instance_id::text=${node}.output->>'instanceId')),false)`;
}
import { object } from '../../../../packages/assembled-agent/src/types.js';


export type DerivedImage={path:string;sha256:string;size:number;width:number;height:number;sourceSha256:string;itemId:string;proofSha256:string;kind:string};
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const nativeRef=(v:unknown):v is string=>typeof v==='string'&&/^native-[a-f0-9]{64}$/.test(v);
/** The session supplies a relationship to a provider event. The caller still needs the matching downloaded product. */
export function derivedImageReceipts(session:unknown):DerivedImage[] {
  if(!object(session)||!Array.isArray(session.files)||!Array.isArray(session.imageEvents))return [];
  const events=session.imageEvents.filter(object),result:DerivedImage[]=[];
  for(const f of session.files){
    if(!object(f)||!object(f.artifact)||!object(f.source)||!object(f.declaredSource)||!object(f.sourceEvidence))continue;
    const artifact=f.artifact,source=f.declaredSource,proof=f.sourceEvidence,geometry=f.render??f.dimensions;
    if(f.mediaType!=='image/png'||!nativeRef(f.ref)||!digest(f.source.sha256)||!digest(artifact.sha256)||typeof artifact.path!=='string'||
      typeof f.sizeBytes!=='number'||!Number.isSafeInteger(f.sizeBytes)||f.sizeBytes<=0||source.nativeImage!==true||source.mediaType!=='image/png'||
      !nativeRef(source.ref)||source.ref===f.ref||!digest(source.sha256)||!digest(proof.sha256)||!object(geometry)||
      typeof geometry.width!=='number'||typeof geometry.height!=='number'||!Number.isSafeInteger(geometry.width)||!Number.isSafeInteger(geometry.height)||
      geometry.width<=0||geometry.height<=0||!f.render&&f.source.sha256!==artifact.sha256)continue;
    const match=events.filter(e=>e.ref===source.ref&&e.sha256===source.sha256&&e.threadId===f.threadId&&e.turnId===f.turnId&&
      typeof e.threadId==='string'&&e.threadId&&typeof e.turnId==='string'&&e.turnId&&typeof e.itemId==='string'&&e.itemId);
    if(match.length!==1)continue;
    const linked=proof.kind==='png_metadata'&&proof.ref===f.ref&&proof.sha256===f.source.sha256||
      proof.kind==='handoff'&&session.threadId===f.threadId&&session.turnId===f.turnId&&proof.sha256===session.textSha256||
      proof.kind==='session_report'&&nativeRef(proof.ref)&&proof.ref!==f.ref&&proof.ref!==source.ref;
    if(linked)result.push({path:artifact.path,sha256:artifact.sha256,size:f.sizeBytes,width:geometry.width,height:geometry.height,
      sourceSha256:source.sha256,itemId:String(match[0].itemId),proofSha256:proof.sha256,kind:String(proof.kind)});
  }
  return result;
}
