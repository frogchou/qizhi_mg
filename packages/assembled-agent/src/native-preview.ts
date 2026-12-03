import { isAbsolute, relative, sep } from 'node:path';
import { canonicalDirectory, fileName, hash, readCreatedOutput } from './files.js';
import { previewOutput } from './native-handoff.js';
import { exportNativeFile, nativeFileBudget, nativeHandoff, nativeSessionProof, nativeTaskScope, restoreNativeRounds } from './native-task.js';
import { object } from './types.js';

export type RestoreNativePreviewInput={
  workspacePath:string;taskRoot:string;taskId:string;taskNodeId:string;packageDigest:string;trial:boolean;
  roundDigests:string[];priorOutput:Record<string,unknown>;expectedArtifacts:{name:string;sha256:string}[];verifyOnly?:boolean;includeReview?:boolean;
};

/** Restage exactly the named, independently matched final bytes in the original attempt. The caller archives them through TaskArtifactService. */
export async function restoreNativePreview(input:RestoreNativePreviewInput) {
  const root=await canonicalDirectory(input.workspacePath),taskRoot=await canonicalDirectory(input.taskRoot);
  const local=relative(taskRoot,root);
  if(!input.taskId||!input.taskNodeId||!/^[a-f0-9]{64}$/.test(input.packageDigest)||typeof input.trial!=='boolean'||
    isAbsolute(local)||local==='..'||local.startsWith('..'+sep)||!input.roundDigests.length||!input.expectedArtifacts.length)
    throw new Error('缺少原工单、候选、检查点或预期成品的核验依据。');
  const scope=nativeTaskScope(input.taskId,input.taskNodeId,input.packageDigest,input.trial);
  const history=await restoreNativeRounds(root,scope,input.roundDigests),last=history[history.length-1];
  const previous=input.priorOutput.assemblyVerification;
  const prior=object(previous)&&object(previous.nativeSession)?previous.nativeSession:undefined;
  if(last.wait||!prior||prior.threadId!==last.threadId||prior.turnId!==last.turnId||prior.textSha256!==last.textSha256||!Array.isArray(prior.files))
    throw new Error('已保存的任务结果与当前原生会话或完成轮次不匹配。');
  const handoff=await nativeHandoff(root,history);
  if(!handoff||handoff.issue||!handoff.preview)throw new Error(handoff?.issue??'此检查点没有指定可恢复的预览成品。');
  const expected=new Map(input.expectedArtifacts.map(f=>[fileName(f.name),f.sha256]));
  if(expected.size!==input.expectedArtifacts.length||expected.size!==handoff.files.length||
    !handoff.files.every(f=>expected.get(f.name)===f.sha256))
    throw new Error('指定成品与独立核过的文件名或摘要不匹配。');
  if(handoff.files.reduce((total,f)=>total+f.sizeBytes,0)>nativeFileBudget)throw new Error('本次成品合计超过原生文件交付预算。');
  const output=previewOutput(input.priorOutput,handoff,input.includeReview);
  for(const file of handoff.files){
    try{
      const existing=await readCreatedOutput(root,file.name,nativeFileBudget,file.sha256,input.verifyOnly);
      if(hash(existing)!==file.sha256)throw new Error('已有同名交付文件的摘要不同。');
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const files=[],runtimeArtifacts=[];
  let remaining=nativeFileBudget;
  for(const file of handoff.files){
    const result=await exportNativeFile(root,history,{ref:file.ref,name:file.name},remaining,undefined,file,input.verifyOnly?'verify_only':'create_or_verify');
    files.push(result.delivery);remaining-=result.delivery.sizeBytes;
    if(result.image)runtimeArtifacts.push(result.image);
  }
  const receipts=history.flatMap(r=>r.receipts);
  return {artifacts:files.map(f=>f.artifact),output:{...output,assemblyVerification:{
    nativeSession:nativeSessionProof(history,files),...(receipts.length?{receipts}:{}),...(runtimeArtifacts.length?{runtimeArtifacts}:{})}}};
}
