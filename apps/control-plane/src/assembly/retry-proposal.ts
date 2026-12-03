import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalDirectory, readRegular } from '../../../../packages/assembled-agent/src/files.js';
import { object } from '../../../../packages/assembled-agent/src/types.js';
import type { Snapshot } from './operations.js';
import { generationRequest } from './generation-history.js';
import { ASSEMBLY_PLATFORM_LIMIT } from '../../../../packages/codex-runtime/src/image-limits.js';
import { generationLimit } from '../../../../packages/assembled-agent/src/generation-attempts.js';
import { requiredBaseline } from '../../../../packages/assembled-agent/src/examples.js';

const evidence=(s:Snapshot)=>[s.config,s.description,s.priorCandidateId,s.priorPackageDigest,s.priorRunId,
  s.priorReviewId,s.regressionCandidateId,s.regressionPackageDigest,s.optimizationFeedback,s.optimizationReview,s.workspace,generationRequest(s),s.regressionMigration,s.operatorSource,s.fixedCaseSelection,s.promoteFixedCase];
export const sameGenerationInput=(previous:Snapshot,current:Snapshot)=>isDeepStrictEqual(evidence(previous),evidence(current));
const operationId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function lastCheck(workspace:string) {
  for(let n=generationLimit;n>=0;n--){
    try{
      const check:unknown=JSON.parse((await readRegular(workspace,'generation-check-'+n+'.json',256*1024)).toString('utf8'));
      return object(check)?check:undefined;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
}

/** A changed specification can use host measurements. Prior program text, cases, reports and work-order material remain private. */
export async function priorOfflineCheck(root:string,opId:string,previous:Snapshot,current:Snapshot) {
  if(!operationId.test(opId)||!previous.config||!current.config)return;
  const context=(s:Snapshot)=>[s.config.agentId,s.config.version,s.config.capability,s.config.capabilities,s.config.skills,s.config.nativeSkills,
    s.config.useRuntimeNative,s.config.mcpTools,s.config.datasetIds,s.workspace,s.priorCandidateId,s.priorPackageDigest,s.priorRunId,
    s.priorReviewId,s.regressionCandidateId,s.regressionPackageDigest,s.optimizationFeedback,s.optimizationReview,s.regressionMigration,s.operatorSource,s.fixedCaseSelection,s.promoteFixedCase];
  if(!isDeepStrictEqual(context(previous),context(current)))return;
  try{
    const check=await lastCheck(await canonicalDirectory(join(root,'operations',opId)));
    if(check?.stage!=='离线交付测试')return;
    const limits=[];
    for(const entry of Array.isArray(check.limits)?check.limits.slice(0,32):[]){
      if(!object(entry)||entry.code!==ASSEMBLY_PLATFORM_LIMIT||!['render_dimensions','image_pixels','png_scanlines','image_bytes'].includes(String(entry.limit))||!object(entry.details))continue;
      const details=entry.details;
      const fields=['width','height','minEdge','maxEdge','maxPixels','scanlineBytes','maxScanlineBytes','bytes','maxBytes'];
      limits.push({limit:entry.limit,...Object.fromEntries(fields.filter(k=>Number.isSafeInteger(details[k])).map(k=>[k,details[k]]))});
    }
    return JSON.stringify({stage:check.stage,...(Number.isSafeInteger(check.failedCount)?{failedCount:check.failedCount}:{}),limits});
  }catch{return;}
}

/** A test-definition rejection leaves the Codex author's response intact. Reapply today's validators and independent review. */
export async function retryProposal(root:string,opId:string,failed:{reason:string;snapshot:Snapshot},current:Snapshot) {
  const checkRejected=failed.reason.startsWith('原生交付固定测试未通过。')||/^生成已停止（3\/3 次）。最后未通过的环节为离线交付测试。/u.test(failed.reason)
    || /^必需用例.*实际交付内容/u.test(failed.reason)
    || /^业务源码通用性审查未通过。src\/business\.ts:\d+。修正目标 \d+ 缺少能区分旧行为与新行为的必需用例和源码证据。/u.test(failed.reason);
  if(!sameGenerationInput(failed.snapshot,current)||!operationId.test(opId))return;
  try {
    const workspace=await canonicalDirectory(join(root,'operations',opId));
    try{
      const record:unknown=JSON.parse((await readRegular(workspace,'generation-attempt.json',16*1024*1024)).toString('utf8'));
      if(object(record)&&record.state==='rejected'&&record.stage==='离线交付测试'&&typeof record.body==='string'&&Buffer.byteLength(record.body)<=2*1024*1024){
        const proposal:unknown=JSON.parse(record.body);
        if(object(proposal)&&(typeof proposal.source==='string'||object(proposal.sourcePatch))&&Array.isArray(proposal.cases)){
          const retained=object(record.offline)?record.offline.cases:undefined;
          return {operationId:opId,body:record.body,...(Array.isArray(retained)&&retained.length?{checkedCases:requiredBaseline(JSON.stringify(retained))}:{})};
        }
      }
    }catch{/* Older operation journals may only retain the provider's original author capture. */}
    if(!checkRejected&&(await lastCheck(workspace))?.stage!=='离线交付测试')return;
    const dirs=(await readdir(workspace,{withFileTypes:true})).filter(d=>d.isDirectory()&&/^model-[a-zA-Z0-9]+$/.test(d.name));
    if(dirs.length>64) return;
    const authors:{dir:string;mtime:number}[]=[];
    for(const d of dirs) {
      const dir=await canonicalDirectory(join(workspace,d.name));
      const schema=JSON.parse((await readRegular(dir,'response-schema.json',128*1024)).toString('utf8'));
      if(!object(schema.properties)||!['inputFields','resultFields','cases'].every(k=>Object.hasOwn(schema.properties,k))
        || !(Object.hasOwn(schema.properties,'source') || Object.hasOwn(schema.properties,'sourcePatch'))) continue;
      const saved=join(dir,'.mg-codex-last-message.txt');
      authors.push({dir,mtime:(await stat(saved)).mtimeMs});
    }
    const latest=authors.sort((a,b)=>b.mtime-a.mtime)[0];
    if(!latest) return;
    const body=(await readRegular(latest.dir,'.mg-codex-last-message.txt',2*1024*1024)).toString('utf8');
    const parsed:unknown=JSON.parse(body);
    if(object(parsed)&&(typeof parsed.source==='string'||object(parsed.sourcePatch))&&Array.isArray(parsed.cases))
      return {operationId:opId,body};
  } catch {
    // Historic captures are optional. A missing or invalid response falls back to a fresh Codex call.
  }
}
