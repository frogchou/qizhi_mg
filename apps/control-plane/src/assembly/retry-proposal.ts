import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalDirectory, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { object } from '../../../../packages/assembled-agent/src/types.js';
import type { Snapshot } from './operations.js';

const evidence=(s:Snapshot)=>[s.config,s.description,s.priorCandidateId,s.priorPackageDigest,s.priorRunId,
  s.priorReviewId,s.regressionCandidateId,s.regressionPackageDigest,s.optimizationFeedback,s.optimizationReview];

/** A test-definition rejection leaves the Codex author's response intact. Reapply today's validators and independent review. */
export async function retryProposal(root:string,opId:string,failed:{reason:string;snapshot:Snapshot},current:Snapshot) {
  const checkRejected=/^必需用例.*实际交付内容/u.test(failed.reason)
    || /^业务源码通用性审查未通过。src\/business\.ts:\d+。修正目标 \d+ 缺少能区分旧行为与新行为的必需用例和源码证据。/u.test(failed.reason);
  if(!checkRejected||!isDeepStrictEqual(evidence(failed.snapshot),evidence(current))||
     !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(opId)) return;
  try {
    const workspace=await canonicalDirectory(join(root,'operations',opId));
    const dirs=(await readdir(workspace,{withFileTypes:true})).filter(d=>d.isDirectory()&&/^model-[a-zA-Z0-9]+$/.test(d.name));
    if(dirs.length>64) return;
    const authors:{dir:string;mtime:number}[]=[];
    for(const d of dirs) {
      const dir=await canonicalDirectory(join(workspace,d.name));
      const schema=JSON.parse((await readRegular(dir,'response-schema.json',128*1024)).toString('utf8'));
      if(!object(schema.properties)||!['source','inputFields','resultFields','cases'].every(k=>Object.hasOwn(schema.properties,k))) continue;
      const saved=join(dir,'.mg-codex-last-message.txt');
      authors.push({dir,mtime:(await stat(saved)).mtimeMs});
    }
    const latest=authors.sort((a,b)=>b.mtime-a.mtime)[0];
    if(!latest) return;
    const body=(await readRegular(latest.dir,'.mg-codex-last-message.txt',2*1024*1024)).toString('utf8');
    const parsed:unknown=JSON.parse(body);
    if(object(parsed)&&typeof parsed.source==='string'&&Array.isArray(parsed.cases))
      return {operationId:opId,body};
  } catch {
    // Historic captures are optional. A missing or invalid response falls back to a fresh Codex call.
  }
}
