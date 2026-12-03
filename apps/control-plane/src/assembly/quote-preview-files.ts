import { BadRequestException } from '@nestjs/common';
import { extname } from 'node:path';
import type { DataSource, EntityManager } from 'typeorm';
import { atomicWrite, fileName, hash, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { restoreNativeRounds } from '../../../../packages/assembled-agent/src/native-task.js';
import { inspectArchivedImage } from './archived-deliverables.js';
import type { QuotePayload } from '../../../../packages/codex-runtime/src/quote-tool.js';
import { TaskArtifactService } from '../tasks/task-artifact.service.js';
import { TaskWorkspaceService } from '../tasks/task-workspace.service.js';
import type { BrokerInvocation } from './resources.broker.js';
import { maxQuoteImageBytes, type QuoteFile } from './quote-publication.js';

const imageFormats:Record<string,[string,string]>={'.png':['PNG','image/png'],'.jpg':['JPEG','image/jpeg'],'.jpeg':['JPEG','image/jpeg'],'.webp':['WEBP','image/webp']};
async function validateImage(file:QuoteFile) {
  const ext=extname(file.name).toLowerCase();
  if(file.bytes.length===0 || file.bytes.length>maxQuoteImageBytes)throw new BadRequestException('配图应在 20 MiB 以内。');
  try {
    const entry=imageFormats[ext];
    if(!entry)throw Error();
    await inspectArchivedImage(file.bytes,entry[0]);
    return {...file,mediaType:entry[1]};
  }catch{throw new BadRequestException('配图需要可读取且与扩展名相符的 PNG、JPEG 或 WebP 文件。');}
}
export async function quoteImage(db:DataSource,tx:EntityManager,op:BrokerInvocation,workspaces:TaskWorkspaceService,image:NonNullable<QuotePayload['image']>):Promise<QuoteFile> {
  const archive=new TaskArtifactService(db,workspaces);
  const [registered]=await tx.query<{id:string}[]>('SELECT id FROM task_artifacts WHERE task_id=$1 AND sha256=$2 AND size_bytes BETWEEN 1 AND $3 ORDER BY created_at,id LIMIT 1',[op.taskId,image.sha256,maxQuoteImageBytes]);
  if(registered){
    const file=await archive.openForDownload(op.taskId,registered.id,tx);
    return validateImage({name:file.fileName,sha256:file.sha256,bytes:file.content,mediaType:file.mediaType});
  }
  if(!image.nativeRef || !op.lease)throw new BadRequestException('请先交回成品，提供本工单已归档的图片摘要或本节点原生文件引用。');
  const [node]=await tx.query<{key:string;revision:number;attempt:string}[]>(
    'SELECT n.node_key AS key,t.revision_number AS revision,a.id AS attempt FROM task_nodes n JOIN task_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id JOIN task_attempts a ON a.task_node_id=n.id WHERE t.id=$1 AND n.id=$2 AND a.instance_id=$3 AND a.lease_token=$4 AND a.state=\'leased\' FOR UPDATE OF n',
    [op.taskId,op.callerId,op.lease.instanceId,op.lease.leaseToken]);
  if(!node)throw new BadRequestException('当前配图缺少有效的执行实例。');
  const workspace=await workspaces.createNodeWorkspace(op.taskId,node.key,node.revision);
  const scope=hash(JSON.stringify([op.taskId,op.callerId,op.lease.packageDigest,op.trial]));
  const digests:string[]=[];
  for(let index=1;index<=48;index++){
    let bytes:Buffer;
    try {bytes=await readRegular(workspace,'checkpoints/native-tasks/'+scope+'/round-'+index+'/completed.json',4*1024*1024);}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')break;throw e;}
    digests.push(hash(bytes));
    const record=JSON.parse(bytes.toString('utf8'));
    if(!Array.isArray(record.files)||!record.files.some((f:{ref?:string})=>f.ref===image.nativeRef))continue;
    const rounds=await restoreNativeRounds(workspace,scope,digests);
    const file=rounds.at(-1)!.files.find(f=>f.ref===image.nativeRef && f.sha256===image.sha256);
    if(!file)break;
    const data=await readRegular(workspace,file.source.path,maxQuoteImageBytes);
    if(hash(data)!==image.sha256)throw new BadRequestException('原生图片内容已改变，请重新取得配图。');
    const verified=await validateImage({name:fileName(file.name),bytes:data,sha256:image.sha256,mediaType:file.mediaType});
    const path=await atomicWrite(workspace,'publication-preview/'+image.sha256,verified.name,data);
    await archive.archiveVerifiedArtifacts({taskId:op.taskId,taskNodeId:op.callerId,taskAttemptId:node.attempt,nodeWorkspace:workspace,artifacts:[{path,sha256:image.sha256}]},tx);
    return verified;
  }
  throw new BadRequestException('当前节点已完成的原生会话中没有与该编号和摘要相符的配图。');
}

