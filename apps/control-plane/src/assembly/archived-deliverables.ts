import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DataSource } from 'typeorm';
import { decodePng } from '../../../../packages/codex-runtime/src/png.js';
import { primaryArtifactPaths,selectDeliveryNodes,type DeliveryResultNode } from '../tasks/delivery-content.js';
import type { ExecutionProof,PhysicalDelivery,ReviewImage } from '../tasks/delivery-acceptance.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { TaskArtifactService } from '../tasks/task-artifact.service.js';

const convert=promisify(execFile);
const maxImageBytes=12*1024*1024;
const rasterPreview=[
  'from PIL import Image','import io,sys','im=Image.open(io.BytesIO(sys.stdin.buffer.read()))',
  'assert im.format in ("JPEG","WEBP","GIF","PNG") and im.width*im.height <= 8000000',
  'im.load()','im.thumbnail((2000,2000))','im.convert("RGBA").save(sys.stdout.buffer,format="PNG")',
].join('\n');

async function reviewPng(bytes:Buffer,name:string):Promise<Buffer> {
  if(/\.png$/i.test(name)) {
    try {decodePng(bytes);return bytes;} catch { /* Pillow also supports interlaced PNGs. */ }
  }
  const conversion=convert(process.env.MG_ASSEMBLY_IMAGE_PYTHON||'python3',['-I','-c',rasterPreview],
    {encoding:'buffer',timeout:15_000,maxBuffer:maxImageBytes,windowsHide:true});
  conversion.child.stdin?.on('error',()=>{});
  conversion.child.stdin?.end(bytes);
  const {stdout}=await conversion;
  decodePng(stdout);
  return stdout;
}

/** Verify the files a user can actually download from this delivery, including files from other producing nodes. */
export async function archivedDeliverables(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,nodes:DeliveryResultNode[],
  images:ReviewImage[],typed:Map<string,string>,proofs:ExecutionProof[]) {
  const physical:PhysicalDelivery={file:false,image:false,nativeImage:false};
  const primary=new Map(selectDeliveryNodes(nodes).map(n=>[n.nodeKey,new Set(primaryArtifactPaths(n))]));
  if(![...primary.values()].some(paths=>paths.size))return physical;
  const rows=await db.query<{node:string;id:string;original_path:string}[]>(
    `SELECT n.node_key AS node,a.id,a.original_path FROM task_artifacts a
     JOIN task_nodes n ON n.id=a.task_node_id JOIN task_plans p ON p.id=n.plan_id
     JOIN task_attempts attempt ON attempt.id=a.task_attempt_id AND attempt.instance_id::text=n.output->>'instanceId'
     WHERE p.task_id=$1 AND p.version=(SELECT max(version) FROM task_plans WHERE task_id=$1) AND n.node_key=ANY($2)
       AND n.output->'artifacts' @> jsonb_build_array(jsonb_build_object('path',a.original_path,'sha256',a.sha256))`,[taskId,[...primary.keys()]]);
  const downloads=new TaskArtifactService(db,workspaces);
  for(const row of rows) {
    if(!primary.get(row.node)?.has(row.original_path))continue;
    try {
      const file=await downloads.openForDownload(taskId,row.id);
      if(file.sizeBytes!==file.content.length||!file.sizeBytes)continue;
      physical.file=true;
      proofs.unshift({node:row.node,source:'download:'+row.id,text:'已通过桌面「交付成果」使用的下载服务读取本次主交付附件 '+file.fileName+
        '。工单内的下载入口 GET /v1/tasks/'+taskId+'/artifacts/'+row.id+'，文件 '+file.sizeBytes+' 字节，核验 SHA-256 '+file.sha256+'。'});
      const key=typed.get(row.node+'\0'+row.original_path+'\0'+file.sha256);
      if(key) {physical.image=true;physical.nativeImage=true;continue;}
      if(!/\.(png|jpe?g|webp|gif)$/i.test(file.fileName)||file.sizeBytes>maxImageBytes)continue;
      const bytes=await reviewPng(file.content,file.fileName);
      physical.image=true;
      const source='archive-image:'+file.sha256.slice(0,24);
      proofs.push({node:row.node,source,text:'实际交付的 '+file.fileName+' 已核验文件摘要并解码。摘要 '+file.sha256});
      if(images.length<4)images.push({source,bytes});
    } catch { /* Only verified bytes can satisfy a physical delivery requirement. */ }
  }
  return physical;
}
