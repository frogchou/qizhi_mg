import { execFile } from 'node:child_process';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import type { DataSource } from 'typeorm';
import { AssemblyPlatformLimitError, checkImageBytes, exportImageByteLimit, ImageBudgetConfigurationError, nodeImageLimits } from '../../../../packages/codex-runtime/src/image-limits.js';
import { pngDimensions } from '../../../../packages/codex-runtime/src/png.js';
import { primaryArtifactPaths,selectDeliveryNodes,type DeliveryResultNode } from '../tasks/delivery-content.js';
import type { ExecutionProof,PhysicalDelivery,ReviewImage } from '../tasks/delivery-acceptance.js';
import type { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import { TaskArtifactService } from '../tasks/task-artifact.service.js';
import type { DerivedImage } from './native-delivery.js';

const convert=promisify(execFile);
const formats:Record<string,string>={'.png':'PNG','.jpg':'JPEG','.jpeg':'JPEG','.webp':'WEBP','.gif':'GIF'};
const rasterPreview=`from PIL import Image
import io, sys
expected, max_pixels, max_scanlines = sys.argv[1:]
raw = sys.stdin.buffer.read()
def open_original():
    return Image.open(io.BytesIO(raw), formats=[expected])
with open_original() as im:
    w, h = im.size
    if w * h > int(max_pixels):
        raise ValueError("image exceeds pixel budget")
    if expected == "PNG":
        if im.n_frames != 1 or raw[28] != 1:
            raise ValueError("expected a single interlaced PNG")
        bits = raw[24] * {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[raw[25]]
        # Bound the uncompressed scanlines of the seven Adam7 passes before Pillow loads the image.
        total = 0
        for x, y, dx, dy in [(0,0,8,8),(4,0,8,8),(0,4,4,8),(2,0,4,4),(0,2,2,4),(1,0,2,2),(0,1,1,2)]:
            cols, rows = (w-x+dx-1)//dx, (h-y+dy-1)//dy
            if cols > 0 and rows > 0:
                total += rows * (1 + (cols*bits+7)//8)
        if total > int(max_scanlines):
            raise ValueError("image exceeds scanline budget")
    im.verify()
with open_original() as im:
    im.load()
    im.thumbnail((2000,2000))
    im.convert("RGBA").save(sys.stdout.buffer, format="PNG")
print(f"{w}x{h}", file=sys.stderr)`;

export async function inspectArchivedImage(bytes:Buffer,format:string) {
  const limits=nodeImageLimits();
  if(format==='PNG'&&bytes[28]!==1) {
    const {w,h}=pngDimensions(bytes,'export',limits);
    return {bytes,w,h};
  }
  const python=process.env.MG_ASSEMBLY_IMAGE_PYTHON??(process.platform==='win32'?'python':'/usr/bin/python3');
  const conversion=convert(python,['-I','-c',rasterPreview,format,String(limits.maxPixels),String(limits.maxScanlineBytes)],
    {encoding:'buffer',timeout:15_000,maxBuffer:exportImageByteLimit,windowsHide:true});
  conversion.child.stdin?.on('error',()=>{});
  conversion.child.stdin?.end(bytes);
  const {stdout,stderr}=await conversion;
  pngDimensions(stdout,'export');
  const geometry=/^(\d+)x(\d+)$/m.exec(stderr.toString('ascii').trim());
  if(!geometry)throw new Error('归档图片缺少原始尺寸。');
  return {bytes:stdout,w:Number(geometry[1]),h:Number(geometry[2])};
}

/** Verify the files a user can actually download from this delivery, including files from other producing nodes. */
export async function archivedDeliverables(db:DataSource,workspaces:TaskWorkspaceService,taskId:string,nodes:DeliveryResultNode[],
  images:ReviewImage[],typed:Map<string,string>,proofs:ExecutionProof[],derived:ReadonlyMap<string,DerivedImage>=new Map()) {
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
      const format=formats[extname(file.fileName).toLowerCase()];
      if(!format)continue;
      checkImageBytes(file.sizeBytes,'export');
      const {bytes,w,h}=await inspectArchivedImage(file.content,format);
      physical.image=true;
      const lineage=derived.get(row.node+'\0'+row.original_path+'\0'+file.sha256);
      if(format==='PNG'&&lineage?.size===file.sizeBytes&&lineage.width===w&&lineage.height===h){
        physical.nativeImage=true;
        proofs.push({node:row.node,source:'codex-derived:'+lineage.itemId,text:'本次原生生图事件 '+lineage.itemId+
          ' 的底图摘要 '+lineage.sourceSha256+'。会话通过 '+lineage.kind+'（摘要 '+lineage.proofSha256+'）登记了成品来源。已核对正式下载的加工成品 '+file.fileName+
          '、摘要 '+file.sha256+' 和解码尺寸 '+w+'×'+h+'。'});
      }
      const source='archive-image:'+file.sha256.slice(0,24);
      proofs.push({node:row.node,source,text:`下载的 ${file.fileName} 已解码为 ${format}，原始尺寸 ${w}×${h} 像素，文件 ${file.sizeBytes} 字节，SHA-256 ${file.sha256}。`});
      if(images.length<4)images.push({source,bytes});
    } catch(error) {
      if(error instanceof AssemblyPlatformLimitError||error instanceof ImageBudgetConfigurationError)
        proofs.push({node:row.node,source:'archive-image-budget:'+row.id,text:'本节点未完成交付图片的解码核验。'+error.message});
    }
  }
  return physical;
}
