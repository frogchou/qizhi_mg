import { hash } from './files.js';
import type { AssemblyWorkspaceContext } from './draft-workspace-context.js';
import { object } from './types.js';
import { checkedInheritedContract, type InheritedContractPlan } from './inherited-contract.js';

export type OperatorSource={path:string;sha256:string;baseCandidateId:string|null;basePackageDigest:string|null;inheritContract?:InheritedContractPlan};
export function checkedOperatorSource(value:unknown):OperatorSource {
  if(!object(value)||Object.keys(value).filter(k=>k!=='inheritContract').sort().join(',')!=='baseCandidateId,basePackageDigest,path,sha256'||
    typeof value.path!=='string'||!value.path.startsWith('inputs/')||!value.path.endsWith('.ts')||value.path.length>512||
    /[\\:\x00-\x1f\x7f]/u.test(value.path)||value.path.split('/').some(p=>!p||p==='.'||p==='..')||
    typeof value.sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.sha256)||
    !(value.baseCandidateId===null&&value.basePackageDigest===null||typeof value.baseCandidateId==='string'&&value.baseCandidateId.length>0&&
      value.baseCandidateId.length<=160&&typeof value.basePackageDigest==='string'&&/^[a-f0-9]{64}$/.test(value.basePackageDigest)))
    throw new Error('请用当前工作区的一份 TypeScript 输入文件、完整摘要及所选前版指定业务源码。');
  if(value.inheritContract!==undefined){
    if(value.baseCandidateId===null)throw new Error('沿用公开契约须选定一个已封存的前版。');
    checkedInheritedContract(value.inheritContract);
  }
  return value as OperatorSource;
}
export function matchesSourceSelection(pin:OperatorSource,workspace:{candidateId:string|null;packageDigest:string|null;inputs:{path:string;sha256:string}[]}) {
  return pin.baseCandidateId===workspace.candidateId&&pin.basePackageDigest===workspace.packageDigest&&
    workspace.inputs.filter(f=>f.path===pin.path&&f.sha256===pin.sha256).length===1;
}
export function operatorSourceText(pin:OperatorSource,workspace:AssemblyWorkspaceContext|undefined,priorDigest?:string) {
  checkedOperatorSource(pin);
  const files=workspace?.files.filter(f=>f.path===pin.path);
  if(workspace?.baseCandidateId!==pin.baseCandidateId||pin.basePackageDigest!==(priorDigest??null)||
    files?.length!==1||!files[0].content.trim()||hash(files[0].content)!==pin.sha256)
    throw new Error('指定的业务源码与本次冻结工作区、摘要或前候选不一致。');
  return files[0].content;
}
