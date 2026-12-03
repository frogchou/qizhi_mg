import { Type, type Static } from '@sinclair/typebox';
import { isDeepStrictEqual } from 'node:util';
import { hash } from './files.js';
import { checksPublicDelivery } from './business-contracts.js';
import { Generated, object, type Example, type PreviousCandidate } from './types.js';

const opts={additionalProperties:false} as const;
const text=(maxLength:number)=>Type.String({minLength:1,maxLength,pattern:'\\S'});
const index=Type.Integer({minimum:0,maximum:23});
const eligibility=Type.Object({caseName:text(180),sourceQuote:text(1200),coverage:text(500),modelProtocol:Type.Boolean(),
  delivery:Type.Optional(Type.Union([Type.Literal('file'),Type.Literal('data'),Type.Literal('interaction')])),
  assertions:Type.Array(Type.Object({index,kind:Type.Union([Type.Literal('wording'),Type.Literal('private_field')]),reason:text(500)},opts),{maxItems:24})},opts);
export const Eligibility=Type.Array(eligibility,{maxItems:32});
const test=Generated.properties.cases.items;
// Companion orders verify a finished delivery. Migration metadata is outside the business Action.
const fileAssertion=Type.Object({...test.properties.expect.items.properties,
  path:Type.String({maxLength:300,description:'文件交付 Action 的 JSON 指针，可从 /kind、/output、/delivery、/artifacts、/risks 取值。',pattern:'^/(?:kind|output|delivery|artifacts|risks)(?:/|$)'})},opts);
const companion=Type.Object({...test.properties,required:Type.Literal(true),
  expect:Type.Array(fileAssertion,{minItems:1,maxItems:24})},opts);
const mapping=Type.Object({index,reason:text(500),replacement:Type.Array(test.properties.expect.items,{minItems:1,maxItems:8})},opts);
export function replacementSchema(cases:Example[],eligible:Eligible) {
  const existing=cases.filter(c=>c.required).map(c=>c.name),authorized=eligible.map(t=>t.caseName);
  const fileTargets=eligible.filter(t=>t.delivery==='file'||cases.find(c=>c.name===t.caseName)?.expect.some(a=>a.path.startsWith('/artifacts/'))).map(t=>t.caseName);
  return Type.Object({
    replacements:Type.Array(Type.Object({caseName:Type.String({enum:authorized}),sourceQuote:text(1200),reason:text(600),
      comparisonCase:Type.Union([Type.String({enum:existing}),Type.Null()]),modelReplies:Type.Union([test.properties.replies,Type.Null()]),
      assertions:Type.Array(mapping,{maxItems:24})},opts),{minItems:eligible.length,maxItems:eligible.length}),
    companions:Type.Optional(Type.Array(Type.Object({forCase:Type.String({enum:fileTargets.length?fileTargets:authorized}),test:companion},opts),
      {maxItems:Math.min(4,32-cases.length,fileTargets.length)}))
  },opts);
}
export type Eligible=Static<typeof Eligibility>;
type Plan=Static<ReturnType<typeof replacementSchema>>;
export type CaseMigration={caseName:string;coverage:string;reason:string;line:number;comparisonCase:string|null;original:Example;
  previousResult:unknown;beforeSha256:string;afterSha256:string;modelProtocolChanged:boolean;requiresArtifact:boolean;mappings:{index:number;original:Example['expect'][number];
  reason:string;replacement:Example['expect']}[];independentChecks?:{index:number;reason:string}[]};

export function location(source:string,quote:string) {
  const code=source.replace(/\r\n/g,'\n'),part=quote.trim().replace(/\r\n/g,'\n'),start=code.indexOf(part);
  if(!part||start<0||code.indexOf(part,start+1)!==-1) throw new Error('审查引用的源码片段必须逐字、唯一地定位到当前 src/business.ts。');
  return {line:1+(code.slice(0,start).match(/\n/g)?.length??0),start,end:start+part.length};
}
export function authorizeMigrations(targets:Eligible,previous:PreviousCandidate,baseline:Example[],confirmed:string) {
  if(!targets.length)return [];
  const prior:unknown=JSON.parse(previous.cases),seen=new Set<string>(),authorized:Eligible=[];
  for(const t of targets) {
    if(!t.modelProtocol&&!t.assertions.length) continue;
    const old=baseline.find(c=>c.name===t.caseName);
    if(!old||!Array.isArray(prior)||!prior.some(c=>isDeepStrictEqual(c,old))||seen.has(t.caseName))
      throw new Error('回归迁移只能针对所选原包中与受保护基线一致的必需用例。');
    const indices=new Set<number>();
    const modelProtocol=t.modelProtocol&&old.replies.some(reply=>reply.kind==='model');
    const assertions=t.assertions.filter(issue=>{
      const check=old.expect[issue.index];
      if(!check||indices.has(issue.index)) throw new Error('回归迁移的旧断言索引缺失或重复。');
      indices.add(issue.index);
      // Runtime file references and export recipes are SDK contracts. Keep the entire assertion on the original order.
      if(check.path==='/runtimeArtifacts'||check.path.startsWith('/runtimeArtifacts/'))return false;
      const value:unknown=JSON.parse(check.valueJson);
      const eligible=issue.kind==='wording'?typeof value==='string'&&/^\/(?:output\/|question$|message$|title$)/.test(check.path)
        :check.path.startsWith('/output/')&&typeof value!=='number';
      const field=check.path.split('/')[2];
      if(!eligible||issue.kind==='private_field'&&field&&confirmed.includes('"'+field+'"')||typeof value==='string'&&value.length>1&&confirmed.includes(value))
        throw new Error('保留已确认文字、实际制品、数值与调用契约的原断言，不能列为迁移项：'+check.path);
      return true;
    });
    if(!modelProtocol&&!assertions.length)continue;
    seen.add(t.caseName);
    location(previous.source,t.sourceQuote);
    authorized.push({...t,modelProtocol,assertions});
  }
  return authorized;
}
export function retainedChecks(cases:Example[],eligible:Eligible) {
  return cases.map(c=>{
    const target=eligible.find(t=>t.caseName===c.name);
    return target?{...c,expect:c.expect.filter((_,i)=>!target.assertions.some(a=>a.index===i))}:c;
  });
}
export function obsoleteFields(baseline:Example[],eligible:Eligible) {
  const retained=new Set(retainedChecks(baseline,eligible).flatMap(c=>c.expect.map(a=>a.path.split('/')[2])));
  return new Set(baseline.flatMap(c=>c.expect.filter(a=>a.path.startsWith('/output/')).map(a=>a.path.split('/')[2])).filter(n=>!retained.has(n)));
}
function meaningful(a:Example['expect'][number]) {
  if(a.operator==='artifact') return true;
  const value:unknown=JSON.parse(a.valueJson);
  return (checksPublicDelivery(a.path)||/^\/(?:output\/|artifacts\/\d+\/content$|question$|message$|prompt$|input\/|files\/\d+\/content$)/.test(a.path))
    &&value!==null&&value!==''&&!(Array.isArray(value)&&!value.length);
}
export function sameWorkOrder(a:Example,b:Example){
  return isDeepStrictEqual([JSON.parse(a.inputJson),a.files],[JSON.parse(b.inputJson),b.files]);
}
export function applyReplacements(input:{baseline:Example[];cases:Example[];eligible:Eligible;proposed:Plan['replacements'];companions?:Plan['companions'];source:string;assertions:unknown}) {
  const {baseline,eligible,proposed,source}=input;
  const cases=structuredClone(input.cases),audit:CaseMigration[]=[];
  if(proposed.length!==eligible.length || new Set(proposed.map(p=>p.caseName)).size!==proposed.length)
    throw new Error('迁移审查必须对每个已定位的旧用例逐项映射。');
  const companions=new Map<string,string>();
  for(const item of input.companions??[]){
    const target=eligible.find(t=>t.caseName===item.forCase),original=baseline.find(c=>c.name===item.forCase),peer=item.test;
    if(!target||!original||!(target.delivery==='file'||original.expect.some(a=>a.path.startsWith('/artifacts/'))))
      throw new Error('只有文件交付可补建对照，请从 companions 移除 '+item.forCase+'。');
    if(companions.has(item.forCase)) throw new Error('同一文件用例只需一条对照：'+item.forCase);
    if(!peer.required||!peer.expect.some(a=>a.operator==='artifact'))
      throw new Error('对照 '+peer.name+' 必须设置 required=true，并使用 artifact 断言核验实际文件。');
    const same=cases.find(c=>sameWorkOrder(c,peer));
    if(same?.required&&same.name!==original.name&&same.expect.some(a=>a.operator==='artifact')){
      companions.set(item.forCase,same.name);continue;
    }
    if(same||cases.some(c=>c.name===peer.name)) throw new Error('对照 '+peer.name+' 须使用新的用例名称及不同题材的实际工单。');
    cases.push(peer);companions.set(item.forCase,peer.name);
  }
  for(const p of proposed) {
    const permit=eligible.find(t=>t.caseName===p.caseName),old=baseline.find(c=>c.name===p.caseName),next=cases.find(c=>c.name===p.caseName);
    if(!permit||!old||!next)throw new Error('迁移必须核对已授权原用例。');
    const suggested=input.cases.find(c=>c.required&&c.name===p.comparisonCase);
    if(p.comparisonCase!==null&&!suggested)throw new Error('comparisonCase 只能选择清单内的实际必需用例名称，或填 null。');
    const peer=companions.get(old.name)??(suggested&&!sameWorkOrder(suggested,old)?suggested.name:null);
    const {line}=location(source,p.sourceQuote);
    if(p.modelReplies){
      const fixed=(c:Example['replies'])=>c.filter(r=>r.kind!=='model');
      if(!permit.modelProtocol||!isDeepStrictEqual(fixed(old.replies),fixed(p.modelReplies)))
        throw new Error('只可迁移已判定废弃的文本模型协议，须保留原人工、工具及业务能力回执和顺序。');
      next.replies=p.modelReplies;
    }
    const byIndex=new Map(p.assertions.map(a=>[a.index,a]));
    if(byIndex.size!==p.assertions.length||byIndex.size!==permit.assertions.length||permit.assertions.some(a=>!byIndex.has(a.index)))
      throw new Error('每条可迁移原断言都须一一映射；未经批准的断言不可修改。');
    const artifactCase=permit.delivery==='file'||old.expect.some(a=>a.path.startsWith('/artifacts/'));
    const mappings=p.assertions.map(a=>{
      if(!a.replacement.every(meaningful)||artifactCase&&!a.replacement.some(r=>r.operator==='artifact'))
        throw new Error('替换断言需验证原业务交付；原先交付文件时必须直接校验实际制品字节。');
      return {index:a.index,original:old.expect[a.index],reason:a.reason,replacement:a.replacement};
    });
    // inheritCases places immutable old checks first and any compatible additions after them.
    const retained=next.expect.filter((_,i)=>!byIndex.has(i)),added:Example['expect']=[];
    next.expect=next.expect.flatMap((oldCheck,i)=>{
      const mapping=byIndex.get(i);
      if(!mapping)return [oldCheck];
      if(mapping.replacement.every(a=>retained.some(b=>isDeepStrictEqual(a,b)))) throw new Error('替换不能只重复已经保留的旧断言。');
      return mapping.replacement.filter(a=>{
        if([...retained,...added].some(b=>isDeepStrictEqual(a,b)))return false;
        added.push(a);return true;
      });
    });
    if(next.expect.length>24) throw new Error('迁移后单个固定用例超过 24 项断言。');
    const previousResult=Array.isArray(input.assertions)?input.assertions.filter(r=>object(r)&&r.name===old.name)
      .map(r=>({passed:r.passed===true,required:r.required===true,reportSha256:hash(JSON.stringify(r))})):[];
    audit.push({caseName:old.name,coverage:permit.coverage,reason:p.reason,line,comparisonCase:artifactCase?peer:null,original:old,previousResult,requiresArtifact:artifactCase,
      beforeSha256:hash(JSON.stringify(old)),afterSha256:hash(JSON.stringify(next)),modelProtocolChanged:!isDeepStrictEqual(old.replies,next.replies),mappings});
  }
  return {cases,audit};
}
