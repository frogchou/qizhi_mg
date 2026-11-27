import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { retryProposal } from '../../apps/control-plane/src/assembly/retry-proposal.js';
import type { Snapshot } from '../../apps/control-plane/src/assembly/operations.js';

it('resumes only the Codex author from the same failed test definition and exact operator evidence',async()=>{
  const root=await mkdtemp(join(tmpdir(),'assembly-replay-')),op=randomUUID();
  try{
    const s={priorCandidateId:'a',priorRunId:'r',optimizationFeedback:'核对差异'} as Snapshot;
    const failing={reason:'必需用例至少需要一项实际交付内容、输入或交互断言。',snapshot:s};
    const body=JSON.stringify({source:'export function run(){}',cases:[],inputFields:[],resultFields:[]});
    for(const [name,keys,value] of [['model-aaa',['source','cases','inputFields','resultFields'],body],['model-bbb',['verdict','sourceQuote'],'private review']] as const){
      const dir=join(root,'operations',op,name);await mkdir(dir,{recursive:true});
      await writeFile(join(dir,'response-schema.json'),JSON.stringify({properties:Object.fromEntries(keys.map(k=>[k,{}]))}));
      await writeFile(join(dir,'.mg-codex-last-message.txt'),value);
    }
    expect(await retryProposal(root,op,failing,s)).toEqual({operationId:op,body});
    expect(await retryProposal(root,op,{...failing,reason:'业务源码通用性审查未通过。src/business.ts:8。修正目标 1 缺少能区分旧行为与新行为的必需用例和源码证据。'},s)).toEqual({operationId:op,body});
    expect(await retryProposal(root,op,failing,{...s,optimizationFeedback:'另一意见'})).toBeUndefined();
    expect(await retryProposal(root,op,failing,{...s,priorRunId:'another'})).toBeUndefined();
    expect(await retryProposal(root,op,{...failing,reason:'通用性审查失败'},s)).toBeUndefined();
    expect(await retryProposal(root,randomUUID(),failing,s)).toBeUndefined();
  }finally{await rm(root,{recursive:true,force:true});}
});
