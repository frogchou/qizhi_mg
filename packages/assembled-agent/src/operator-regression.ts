import { isDeepStrictEqual } from 'node:util';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { hash } from './files.js';
import { Generated, object, type AssemblyResources, type AssertionReport, type Example } from './types.js';
import { stableJson } from '../../codex-runtime/src/assembly-resources.js';

const exact={additionalProperties:false} as const,digest=Type.String({pattern:'^[a-f0-9]{64}$'}),label=Type.String({minLength:1,maxLength:600});
const fixture=Generated.properties.cases.items.properties,assertion=fixture.expect.items;
const planSchema=Type.Object({version:Type.Literal(1),draftId:label,revision:Type.Integer({minimum:1}),baseCandidateId:label,basePackageDigest:digest,
  tool:Type.Object({token:label,digest},exact),evidence:Type.Array(label,{minItems:1,maxItems:8}),changes:Type.Array(Type.Object({
    name:label,beforeSha256:digest,reason:label,appendReplies:Type.Array(fixture.replies.items,{maxItems:6}),
    assertions:Type.Array(Type.Object({index:Type.Integer({minimum:0,maximum:23}),checks:Type.Array(assertion,{minItems:1,maxItems:8})},exact),{maxItems:24}),
  },exact),{minItems:1,maxItems:16})},exact);
export type OperatorRegressionPlan=Static<typeof planSchema>;
export type HostConfirmationPreview={payloadDigest:string;formalQuestion:string;trialQuestion:string};
export type HostFixtureTransport={provider:string;payloadDigest:string;requestCount:number;method:string;destination:string;encoding:string;
  mediaType:string;timeoutMs:number;authHeader:string;fields:Record<string,string>;httpStatus:number;recordId:string;mode:'offline_in_memory'};
type BoundRequest={provider:string;inputSha256:string;replySha256?:string;replyMode?:string;hostConfirmation?:HostConfirmationPreview;transport?:HostFixtureTransport};
type DeferredCheck={caseName:string;stage:'factory_trial'|'formal_operation';reason:string;verification:string};
export type OperatorRegressionAudit={plan:OperatorRegressionPlan;planSha256:string;cases:{name:string;original:Example;afterSha256:string;hostConfirmation?:HostConfirmationPreview;
  requests?:BoundRequest[]}[];review?:string[];deferred?:DeferredCheck[]};
const fail=(message:string):never=>{throw new Error('回归回执协议迁移：'+message);};
export function checkedOperatorPlan(value:unknown,draftId:string,revision:number) {
  if(!Value.Check(planSchema,value)||Buffer.byteLength(JSON.stringify(value))>64*1024||value.draftId!==draftId||value.revision!==revision)
    return fail('申请的格式、草稿编号或当前修订号不匹配。');
  return value;
}
export function migrateOperatorFixtures(input:{plan:OperatorRegressionPlan;draftId:string;revision:number;baseCandidateId:string;basePackageDigest:string;
  baseline:string;previousToolTokens:string[];tools:AssemblyResources['mcpTools'];
  hostConfirmation?:(tool:AssemblyResources['mcpTools'][number],input:Record<string,unknown>)=>HostConfirmationPreview|undefined}) {
  const plan=checkedOperatorPlan(input.plan,input.draftId,input.revision);
  const pin=input.tools.find(p=>p.id+'@'+p.version===plan.tool.token&&p.digest===plan.tool.digest&&p.effect==='external_write');
  if(!pin||input.previousToolTokens.some(t=>t===plan.tool.token||t===pin.id)||plan.baseCandidateId!==input.baseCandidateId||
    plan.basePackageDigest!==input.basePackageDigest)return fail('封存前版或新增的精确写入工具绑定不匹配。');
  const cases:unknown=JSON.parse(input.baseline);
  if(!Value.Check(Generated.properties.cases,cases))return fail('原用例格式无效。');
  const audit:OperatorRegressionAudit={plan,planSha256:hash(JSON.stringify(plan)),cases:[]};
  const seen=new Set<string>();
  for(const change of plan.changes){
    const index=cases.findIndex(c=>c.name===change.name),old=cases[index];
    if(!old?.required||seen.has(old.name)||hash(JSON.stringify(old))!==change.beforeSha256||
      old.replies[0]?.kind!=='native'||!change.appendReplies.length&&!change.assertions.length)return fail('受保护用例的名称、原始摘要或原生回执不匹配。');
    seen.add(old.name);
    for(const reply of change.appendReplies){
      const value:unknown=JSON.parse(reply.valueJson);
      if(reply.kind!=='mcp'||!object(value)||value.resource!==plan.tool.token||!object(value.expectedInput)||!Object.keys(value.expectedInput).length||
        !['real','simulated','unverified'].includes(String(value.mode))||value.mode==='real'&&value.fixtureMode!=='formal')
        return fail('只能追加本次已授权工具的带来源固定回执。');
    }
    if(change.appendReplies.length&&change.assertions.length)return fail('追加工具回执须保留原有所有断言。');
    if(!change.appendReplies.length){
      const checks=change.assertions.flatMap(edit=>edit.checks);
      if(!checks.some(c=>c.path==='/id'&&JSON.parse(c.valueJson)===plan.tool.token)||
        !checks.some(c=>{const v:unknown=JSON.parse(c.valueJson);return c.path==='/input'&&object(v)&&Object.keys(v).length>0;}))
        return fail('移交宿主的旧输出须改由完整请求参数及准确的工具标识共同验证。');
    }
    const edits=new Map(change.assertions.map(edit=>[edit.index,edit.checks]));
    if(edits.size!==change.assertions.length)return fail('同一旧断言只能替换一次。');
    for(const [at,checks] of edits){
      const oldCheck=old.expect[at];
      if(!oldCheck||oldCheck.operator==='artifact'||!oldCheck.path.startsWith('/output/'))return fail('原有制品、操作和非输出契约必须保留。');
      if(checks.some(c=>c.advisory||c.basis||c.operator!=='equals'||!['/id','/input'].includes(c.path)))
        return fail('替换项须逐值核对完整请求，且不得降级为参考。');
    }
    const migrated={...old,replies:[...old.replies,...change.appendReplies],expect:old.expect.flatMap((a,i)=>edits.get(i)??[a])};
    if(!Value.Check(Generated.properties.cases.items,migrated))return fail('新用例超出封存契约。');
    const requested=change.assertions.flatMap(edit=>edit.checks).find(c=>c.path==='/input');
    const observe=(expectedInput:Record<string,unknown>,reply?:{valueJson:string},mode?:string):BoundRequest=>{
      const hostConfirmation=input.hostConfirmation?.(pin,expectedInput);
      return {provider:pin.toolId,inputSha256:hash(stableJson(expectedInput)),...(reply?{replySha256:hash(reply.valueJson),replyMode:mode}:{}),
        ...(hostConfirmation?{hostConfirmation}:{})};
    };
    const requests=requested?[observe(JSON.parse(requested.valueJson))]:change.appendReplies.map(reply=>{
      const v=JSON.parse(reply.valueJson);return observe(v.expectedInput,reply,v.mode);
    });
    const hostConfirmation=requests.length===1?requests[0].hostConfirmation:undefined;
    audit.cases.push({name:old.name,original:old,afterSha256:hash(JSON.stringify(migrated)),requests,...(hostConfirmation?{hostConfirmation}:{})});cases[index]=migrated;
  }
  return {cases:JSON.stringify(cases),audit};
}
export async function observeOperatorTransports(audit:OperatorRegressionAudit,tools:AssemblyResources['mcpTools'],
  observe:(tool:AssemblyResources['mcpTools'][number],input:Record<string,unknown>,fixture:Record<string,unknown>)=>Promise<HostFixtureTransport|undefined>) {
  const pin=tools.find(t=>t.id+'@'+t.version===audit.plan.tool.token&&t.digest===audit.plan.tool.digest&&t.effect==='external_write');
  if(!pin)return fail('传输核对缺少冻结的具名工具。');
  for(const test of audit.cases){
    const change=audit.plan.changes.find(c=>c.name===test.name)!;
    for(const [i,reply] of change.appendReplies.entries()){
      const fixture=JSON.parse(reply.valueJson),bound=test.requests?.[i];
      if(!bound||bound.provider!==pin.toolId||bound.replySha256!==hash(reply.valueJson)||bound.inputSha256!==hash(stableJson(fixture.expectedInput)))
        return fail('待核对的传输与原工单具名回执或确切参数不同。');
      const transport=await observe(pin,fixture.expectedInput,fixture);
      if(!transport)continue;
      if(transport.provider!==pin.toolId||transport.mode!=='offline_in_memory'||!bound.hostConfirmation||
        bound.hostConfirmation.payloadDigest!==transport.payloadDigest||!Number.isSafeInteger(transport.requestCount)||transport.requestCount<1)
        return fail('实测传输的提供方、请求或定稿摘要与宿主确认不同。');
      bound.transport=transport;
    }
  }
}
const lostValue=Type.Object({originalAssertion:Type.Integer({minimum:0,maximum:23}),valueJson:Type.String({minLength:1,maxLength:1600})},exact);
const judgment=Type.Object({items:Type.Array(Type.Object({name:label,verdict:Type.Union([Type.Literal('preserved'),Type.Literal('lost')]),
  reason:label,scope:Type.Optional(Type.Union([Type.Literal('fixed_contract'),Type.Literal('factory_trial'),Type.Literal('formal_operation'),Type.Null()])),
  lostValue:Type.Optional(Type.Union([lostValue,Type.Null()]))},exact),{minItems:1,maxItems:16})},exact);
function hasFact(value:unknown,fact:string|number,quoted=false,depth=0):boolean {
  if(depth>20)return false;
  if(typeof value==='string'){
    const s=value.trim();
    if(s===fact||quoted&&typeof fact==='string'&&s.includes(fact))return true;
    if(s.startsWith('{')||s.startsWith('[')){try{return hasFact(JSON.parse(s),fact,quoted,depth+1);}catch{/* It may be ordinary text. */}}
    return false;
  }
  if(value===fact)return true;
  return !!value&&typeof value==='object'&&Object.values(value).some(v=>hasFact(v,fact,quoted,depth+1));
}
function confirmedLoss(change:OperatorRegressionPlan['changes'][number],old:Example,witness:Static<typeof lostValue>|undefined|null) {
  if(!witness||!change.assertions.some(a=>a.index===witness.originalAssertion))return false;
  let value:unknown;try{value=JSON.parse(witness.valueJson);}catch{return false;}
  if(!(typeof value==='string'&&value.trim()||typeof value==='number'&&Number.isFinite(value)))return false;
  const fact=typeof value==='string'?value.trim():value as number,previous=old.expect[witness.originalAssertion];
  if(!previous||!hasFact(JSON.parse(previous.valueJson),fact,true)||!hasFact([old.inputJson,...old.files.map(f=>f.content),...old.replies.map(r=>r.valueJson)],fact))return false;
  const requested=change.assertions.flatMap(a=>a.checks).filter(a=>a.path==='/input');
  return requested.length>0&&requested.every(a=>!hasFact(JSON.parse(a.valueJson),fact));
}
export async function reviewOperatorFixtures(audit:OperatorRegressionAudit,cases:Example[],source:string,
  review:(prompt:string,schema:typeof judgment)=>Promise<string>,contractChecks?:AssertionReport[]) {
  const items=audit.cases.map(c=>{
    const change=audit.plan.changes.find(row=>row.name===c.name)!;
    const fresh=cases.find(test=>test.name===c.name),edits=new Map(change.assertions.map(edit=>[edit.index,edit.checks]));
    const checked=c.original.expect.flatMap((check,index)=>edits.get(index)??[check]);
    if(!fresh?.required||fresh.inputJson!==c.original.inputJson||!isDeepStrictEqual(fresh.files,c.original.files)||
      !isDeepStrictEqual(fresh.replies,[...c.original.replies,...change.appendReplies])||checked.some(check=>!fresh.expect.some(a=>
        a.path===check.path&&a.operator===check.operator&&a.valueJson===check.valueJson&&Boolean(a.advisory)===Boolean(check.advisory))))
      return fail('最终必需用例丢失原工单、文件、已绑定回执或具体断言。');
    for(const edit of change.assertions){
      const before=c.original.expect[edit.index];
      if(before.operator==='equals'&&confirmedLoss(change,c.original,{originalAssertion:edit.index,valueJson:before.valueJson}))
        return fail('原工单和被移交断言中相同的具体业务值在完整工具请求中缺失。');
    }
    const offline=contractChecks?.find(row=>row.name===c.name);
    if(contractChecks){
      if(!offline?.required||!offline.passed||!c.requests?.length)return fail('迁移工单缺少实测通过的确切请求。');
      const observed=offline.fixedRequests??[],expected=c.requests,matching=observed.slice(-expected.length);
      if(matching.length!==expected.length||expected.some((r,i)=>matching[i].token!==audit.plan.tool.token||
        matching[i].provider!==r.provider||matching[i].inputSha256!==r.inputSha256||matching[i].replySha256!==r.replySha256||matching[i].replyMode!==r.replyMode))
        return fail('实际执行的具名请求、完整参数、回执顺序或模式不符。');
    }
    return {old:c.original,new:fresh,reason:change.reason,requests:c.requests,offline};
  });
  const raw:unknown=JSON.parse(await review('独立复核操作者申请的企业工具回执迁移。逐条比较原输入、文件、断言、具名请求和候选业务源码。offline.fixedRequests 记录实际执行的 SDK 请求与对应固定回执摘要，hostConfirmation 是同一请求在正式和试跑确认组件的实际展示。transport 是生产提供方代码经内存接收器运行得到的请求、回执和定稿摘要。线下没有人作答或对外写入。\n'+
    '检查原工单的字段、成品、失败及重新确认覆盖。scope=fixed_contract 指可在本固定场景重现的合同丢失。若原断言被移交给宿主，给出 lostValue 的原断言索引和缺失的精确业务值，它须同时出现在原输入资料和旧断言中。真人操作、正式服务端是否创建、实际授权或在线传输分别以 factory_trial 或 formal_operation 登记后续验证。原工单里的上传文件不能代表正式回执。违规虚报或绕过具名工具应指明可复现的执行差异。\n'+JSON.stringify({items,source,evidence:audit.plan.evidence}),judgment));
  if(!Value.Check(judgment,raw)||raw.items.length!==items.length||items.some(i=>raw.items.filter(r=>r.name===i.old.name).length!==1))
    return fail('独立审查没有逐一覆盖原工单。');
  const deferred:DeferredCheck[]=[];
  const summary=raw.items.map(r=>{
    const item=items.find(i=>i.old.name===r.name)!,change=audit.plan.changes.find(c=>c.name===r.name)!;
    if(r.verdict==='lost'&&confirmedLoss(change,item.old,r.lostValue))return fail(r.name+'：原工单和被移交断言中的定稿值在完整工具请求中缺失。');
    const formal=item.requests?.some(b=>b.replyMode==='real');
    if(r.verdict==='lost'){
      const measured=!!item.offline?.passed&&!!item.requests?.length;
      // A handoff replaces old output assertions. Its presentation must have been checked independently.
      // Appending a receipt instead retains all original assertions and adds a verified exact request.
      const hasBoundaryProof=change.assertions.length?item.requests?.every(b=>!!b.hostConfirmation):
        item.requests?.every(b=>b.replyMode!=='real'||!!b.transport);
      if(!measured||!hasBoundaryProof&&(change.assertions.length>0||r.scope!=='factory_trial'&&r.scope!=='formal_operation'))return fail(r.name+'：'+r.reason);
    }
    if(r.verdict==='lost'||formal||r.scope==='factory_trial'||r.scope==='formal_operation'){
      const stage=r.scope==='formal_operation'||formal?'formal_operation':'factory_trial';
      deferred.push({caseName:r.name,stage,reason:r.verdict==='lost'||r.scope==='factory_trial'||r.scope==='formal_operation'?r.reason:'固定回执只演练该具名工具的正式结果分支。',
        verification:stage==='formal_operation'?'需要正式办理时，在本人确认对应定稿后核对生产工具回执、实际创建编号及本单摘要。':'在真实工厂工单核对当前本人的确认问题、定稿与配图及试跑回执。'});
    }
    return r.name+'：'+(r.verdict==='lost'?'已实测核对固定请求和原有断言；需另在相应办理阶段核实审查意见。':r.reason);
  });
  audit.deferred=deferred;
  return summary;
}
