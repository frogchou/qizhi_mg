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
