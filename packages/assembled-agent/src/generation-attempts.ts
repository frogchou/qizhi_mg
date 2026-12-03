import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OfflineCheck } from './generation-feedback.js';

export const generationLimit=3;
export type GenerationAttempt={
  number:number; state:'writing'|'checking'|'rejected'; correction:string; issues:string[];
  body?:string; stage?:string; reason?:string;offline?:OfflineCheck;stop?:'platform'|'unchanged'|'fixed_source';
};

// The operation lock gives this journal one writer. A restart may recheck a saved answer without spending another author turn.
export async function readAttempt(root:string):Promise<GenerationAttempt|undefined> {
  try {return JSON.parse(await readFile(join(root,'generation-attempt.json'),'utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
export async function saveAttempt(root:string,record:GenerationAttempt) {
  await mkdir(root,{recursive:true,mode:0o700});
  const path=join(root,'generation-attempt.json');
  await writeFile(path+'.tmp',JSON.stringify(record),{mode:0o600});
  await rename(path+'.tmp',path);
  if(record.state==='rejected')await writeFile(join(root,'generation-check-'+record.number+'.json'),
    JSON.stringify({attempt:record.number,stage:record.stage,reason:record.reason,...(record.stop&&{stop:record.stop}),
      ...(record.offline&&{failedCount:record.offline.failedCount,limits:record.offline.limits})},null,2),{mode:0o600});
}
export function stopped(attempt:number,stop:NonNullable<GenerationAttempt['stop']>,reason:string) {
  const turns=attempt?attempt+'/'+generationLimit+' 次':'复核上次提案';
  const next=stop==='fixed_source'?'选定源码的实际输出与本次固定用例不同。请对照下方预期和实测值，更新工作区源码或修正本草稿的用例后再生成。':stop==='platform'?'当前节点的图片组件无法执行这项必需规格。可换用支持该规格的执行能力、调整节点资源，或由装配者修改本草稿的该项要求后再生成。':
    '已按上轮证据修正一次，必需用例实测结果仍相同。请查看以下预期和实际结果，补充针对性的修正说明后再生成。';
  return new Error('生成已停止（'+turns+'）。'+next+'\n'+reason);
}
export function exhausted(stage:string,reason:string) {
  const next=stage==='编写程序'?'请查看节点的 Codex 连接、登录或额度，再重新生成。':
    '如果以下要求符合预期，可直接重新生成。要改变业务要求时，可在组装页调整后再生成。';
  return new Error('生成已停止（3/3 次）。最后未通过的环节为'+stage+'。'+next+'\n'+reason);
}
