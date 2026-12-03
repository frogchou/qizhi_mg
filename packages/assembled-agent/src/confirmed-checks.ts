import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { policiesFor } from './acceptance-policy.js';
import { hasObservableAssertion } from './examples.js';
import { object, type AssemblyConfig, type Example, type GeneratedAgency } from './types.js';

type Model=(prompt:string,schema:TSchema)=>Promise<string>;
type Source={id:string;text:string};
type Bound={field:string;keyword:string;value:unknown;schema:Record<string,unknown>};
export type BoundDecision={field:string;keyword:string;value:unknown;source?:string;quote?:string;reason:string};
const basisSchema=Type.Object({id:Type.String(),source:Type.Union([Type.String(),Type.Null()]),quote:Type.Union([Type.String(),Type.Null()]),
  reason:Type.String({minLength:1,maxLength:600})},{additionalProperties:false});
const coverage=Type.Object({items:Type.Array(basisSchema)},{additionalProperties:false});
const bounds=new Set(['minimum','maximum','minLength','maxLength','minItems','maxItems','enum']);

function fieldBounds(generated:GeneratedAgency) {
  const entries:Bound[]=[],updates:(()=>void)[]=[];
  function walk(schema:unknown,field:string) {
    if(!object(schema))return;
    for(const [keyword,value] of Object.entries(schema)){
      if(bounds.has(keyword)&&(typeof value==='number'||keyword==='enum'&&Array.isArray(value)))
        entries.push({field,keyword,value,schema});
    }
    if(object(schema.properties))for(const [name,property] of Object.entries(schema.properties))walk(property,field+'/'+name);
    if(schema.items)walk(schema.items,field+'[]');
  }
  for(const group of ['inputFields','resultFields'] as const)for(const field of generated[group])if('schemaJson' in field){
    const schema:unknown=JSON.parse(field.schemaJson);
    walk(schema,group+'/'+field.name);
    updates.push(()=>{field.schemaJson=JSON.stringify(schema);});
  }
  return {entries,save:()=>updates.forEach(update=>update())};
}

function supportsBound(bound:Bound,quote:string) {
  const text=quote.normalize('NFKC');
  if(Array.isArray(bound.value))return bound.value.every(value=>text.includes(String(value)));
  if(typeof bound.value!=='number')return false;
  const declarations=[...text.matchAll(/"(minimum|maximum|minLength|maxLength|minItems|maxItems)"\s*:\s*(-?\d+(?:\.\d+)?)/gu)];
  if(declarations.length)return declarations.some(match=>match[1]===bound.keyword&&Number(match[2])===bound.value);
  const minimum=/(?:至少|不得少于|不少于|最少|最短|下限|at least|no fewer|minimum)/iu;
  const maximum=/(?:至多|不得多于|不超过|最多|最长|上限|at most|no more|maximum)/iu;
  if(bound.keyword.startsWith('min')&&maximum.test(text)&&!minimum.test(text)||bound.keyword.startsWith('max')&&minimum.test(text)&&!maximum.test(text))return false;
  // A "20 MiB" limit cannot justify minLength 20, even when the reviewer cited genuine user text.
  if(bound.value===1&&/(?:非空|至少一|不得为空|不能为空|non.?empty|at least one)/iu.test(text))return true;
  if((bound.keyword==='minLength'||bound.keyword==='maxLength')&&
    !/(?:minLength|maxLength|长度|字数|字符|个字|字母|\d\s*字(?!节)|characters?|letters?|length)/iu.test(text))return false;
  const numberText=new Intl.NumberFormat('zh-CN-u-nu-hans',{useGrouping:false}).format(bound.value);
  return (text.match(/-?\d+(?:\.\d+)?/gu)??[]).some(n=>Number(n)===bound.value)||
    (numberText!==String(bound.value)&&text.includes(numberText));
}

/** An explicit change of a linked rule to advisory applies to its fixed checks in the new version. */
export function applyRegressionPriorities(cases:Example[],previous:string[]|undefined,config:AssemblyConfig) {
  if(!previous||!config.criterionPolicies)return cases;
  const optional=new Set(config.criterionPolicies.filter(c=>c.priority==='optional').map(c=>c.requirement));
  return cases.map(test=>{
    const expect=test.expect.map(check=>{
      const match=check.basis&&/^C([1-9]\d*)$/.exec(check.basis.source);
      if(!match||!optional.has(previous[Number(match[1])-1]))return check;
      return {...check,advisory:'该依据在当前版本已由装配者设为参考。'};
    });
    return {...test,required:test.required&&expect.some(check=>!check.advisory),expect};
  });
}

/** A reviewer separate from the author inspects the whole assertion, including its fixture.
 * Newly authored constraints have no authority until they can be traced to the confirmed work or a public interface. */
export async function groundGeneratedChecks(generated:GeneratedAgency,config:AssemblyConfig,protectedCases:Example[],interfaces:Source[],model:Model) {
  const policies=policiesFor(config.criteria,config.criterionPolicies);
  const sources:Source[]=[
    ...policies.flatMap((p,i)=>p.priority==='required'?[{id:'C'+(i+1),text:p.requirement}]:[]),
    {id:'description',text:config.description},{id:'workflow',text:config.workflow},...interfaces,
  ];
  const fields=fieldBounds(generated),decisions:BoundDecision[]=[];
  const reviews:{id:string;subject:unknown;bound?:Bound;check?:Example['expect'][number]}[]=[];
  for(const bound of fields.entries)reviews.push({id:'B'+(reviews.length+1),subject:{field:bound.field,keyword:bound.keyword,value:bound.value},bound});
  for(const [i,test] of generated.cases.entries()){
    if(!test.required)continue;
    const old=protectedCases.find(c=>c.name===test.name);
    for(const [j,check] of test.expect.entries()){
      if(old?.expect.some(a=>a.path===check.path&&a.operator===check.operator&&a.valueJson===check.valueJson))continue;
      delete check.basis;delete check.advisory;
      reviews.push({id:'T'+(i+1)+'.'+(j+1),subject:{case:i+1,path:check.path,operator:check.operator,value:check.valueJson},check});
    }
  }
  for(let offset=0;offset<reviews.length;offset+=32){
    const batch=reviews.slice(offset,offset+32);
    const samples=[...new Set(batch.flatMap(r=>object(r.subject)&&typeof r.subject.case==='number'?[r.subject.case]:[]))].map(index=>{
      const {name,inputJson,files,replies}=generated.cases[index-1];return {case:index,name,inputJson,files,replies};
    });
    const prompt=['装配断言依据核对。独立逐项核对 proposed 中的每一个固定断言和字段取值范围。',
      '对每个 id 返回一次。只有确认条款或选定公开接口直接要求该对象、行为、数值、单位、方向及在该固定输入下的预期结果时，才填 sources 中的 source id、该依据的连续原文 quote 和 reason。实际可重复的计算、逐字保留输入、文件交付或检查真实业务值可以作证。明确说明如何从依据和本例的已给数据推出该断言。',
      '生成的输入、文件名、字段描述、用例标题、预设回执和程序本身不能增加业务规则。仅检查作者选择的具体文案、格式、长度、视觉风格、内部字段或无依据的精确常量，或用一个笼统要求解释额外限制时，source 和 quote 都填 null，说明为何只供参考。参考条件不能升级成必需。协议字段类型不能证明某个任意样例值或阈值是必需的。成品缺失、用户明确的尺寸、输入中应保留的定稿内容等须核对实际交付。',
      JSON.stringify({sources,policies,samples,proposed:batch.map(r=>({id:r.id,subject:r.subject}))})].join('\n');
    const response:unknown=JSON.parse(await model(prompt,coverage));
    if(!Value.Check(coverage,response)||response.items.length!==batch.length)throw new Error('固定检查的依据复核记录不完整，请重新核对。');
    for(const item of batch){
      const rows=response.items.filter(row=>row.id===item.id),r=rows[0];
      if(rows.length!==1||!r.reason.trim())throw new Error('固定检查的依据未与具体断言逐项对应。');
      const source=sources.find(s=>s.id===r.source),quote=r.quote?.trim();
      const supported=!!source&&!!quote&&quote.length<=1600&&source.text.includes(quote)&&(!item.bound||supportsBound(item.bound,quote));
      const reason=!supported&&r.source?'引用的条款未能支持这项具体检查。':r.reason;
      if(item.bound){
        const {field,keyword,value,schema}=item.bound;
        if(!supported)delete schema[keyword];
        decisions.push({field,keyword,value,...(supported?{source:source.id,quote}:{}),reason});
      }else if(item.check){
        if(supported)item.check.basis={source:source.id,quote};
        else item.check.advisory=reason;
      }
    }
  }
  fields.save();
  const protectedNames=new Set(protectedCases.filter(c=>c.required).map(c=>c.name));
  const suiteChecksDelivery=generated.cases.some(c=>c.required&&hasObservableAssertion(c));
  for(const test of generated.cases){
    if(!test.required||protectedNames.has(test.name))continue;
    const checks=test.expect.filter(a=>!a.advisory);
    // After wording or ordering is ruled advisory, a generic action kind cannot make the new case a release gate.
    if(!checks.length||suiteChecksDelivery&&checks.length<test.expect.length&&checks.every(a=>a.path==='/kind'))test.required=false;
  }
  return decisions;
}
