import { containsCredential } from '../../../../packages/assembled-agent/src/credential-text.js';
import type { Criterion, Finding } from '../tasks/delivery-acceptance.js';

const publicGapLabels = {
  none:'该项要求的结果或操作尚未交付。',
  file:'该项文件交付未满足工单要求。',
  image:'该项图片交付未满足工单要求。',
  native_image:'该项原生生图交付未满足工单要求。',
};
const privateTerms = /密[码钥]|秘[密钥]|口令|令牌|凭据|私钥|password|passwd|passphrase|credential|authorization|bearer|secret|token|api[ _-]?key|private[ _-]?key/i;
const gapLanguage = /未|没有|缺少|缺失|尚缺|无法|不含|不足|不完整|尚待|不符|错误|不一致|\b(?:missing|absent|incomplete|omitted|no|not)\b/iu;

const compact = (text:unknown)=>typeof text==='string' ? text.normalize('NFKC').replace(/[\s\p{P}]/gu,'').toLowerCase() : '';

function protectedRuns(goal:string) {
  // Identifiers and mixed-script values cannot appear in the protected preview. Also exclude
  // Han text supplied as a credential, including quoted phrases or a value on the next line.
  const text=goal.normalize('NFKC'), runs=new Set<string>();
  for(const label of text.matchAll(new RegExp(privateTerms,'gi'))){
    const tail=text.slice(label.index!+label[0].length).replace(/^[\s"'：:=为是]+/u,'');
    const value=tail.split(/[。；，,;\r\n]/u,1)[0].slice(0,4000);
    for(const run of value.match(/\p{Script=Han}+/gu)??[]){
      const chars=[...run];
      if(chars.length===1)runs.add(run);
      for(let i=1;i<chars.length;i++)runs.add(chars[i-1]+chars[i]);
    }
  }
  return [...runs];
}

/** A notification may quote a short assessment clause, never its underlying request or authentication fields. */
export function trialDeliveryGaps(goal:string, criteria:Criterion[], findings:Finding[]) {
  const normalizedGoal=compact(goal);
  const protectedSample=privateTerms.test(goal)||containsCredential('sample',goal);
  const excluded=protectedSample?protectedRuns(goal):[];
  return criteria.filter(rule=>rule.priority==='required').flatMap(rule=>{
    const finding=findings.find(item=>item.id===rule.id && item.status==='missing');
    if(!finding)return [];
    const reason=typeof finding.reason==='string'?finding.reason.trim():'';
    const sources=[normalizedGoal,compact(rule.basis),compact(rule.requirement)].filter(Boolean);
    const clauses=reason.split(/[。！？!?；;，,\r\n]/u).map(part=>part.trim()).filter(Boolean);
    const safeClauses=clauses.filter(part=>{
      const explanation=compact(part);
      if(!explanation||part.length>100||/[<>`]|:\/\/|@/u.test(part)||privateTerms.test(part)||containsCredential('assessment',part))return false;
      if(sources.some(source=>source.includes(explanation)||explanation.includes(source)))return false;
      return !protectedSample || (/^\p{Script=Han}{4,72}$/u.test(part) && gapLanguage.test(part)
        && !excluded.some(fragment=>part.includes(fragment)));
    });
    const safeClause=safeClauses.find(part=>gapLanguage.test(part))??(clauses.length===1?safeClauses[0]:undefined);
    return [{criterionId:rule.id,summary:safeClause?safeClause+'。':publicGapLabels[rule.artifactKind??'none']}];
  });
}
