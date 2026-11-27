import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateCandidate, runAssertions, type AssemblyConfig } from '../../packages/assembled-agent/src/index.js';
import type { Example, GeneratedAgency } from '../../packages/assembled-agent/src/types.js';
import type { Action, Job } from '../../packages/assembled-agent/src/sdk.js';
import { artifactFingerprint, verifyArtifact } from '../../packages/assembled-agent/src/artifact-assertions.js';
import { validateExamples } from '../../packages/assembled-agent/src/examples.js';
import { replacementSchema } from '../../packages/assembled-agent/src/regression-migration.js';
import { deflateSync } from 'node:zlib';

const config:AssemblyConfig={agentId:'scene-writer',version:'1.0.0',displayName:'场景描述',capability:'creative.describe',
  description:'根据当前工单生成场景文字。',workflow:'依据实际输入和已核验附件撰写描述。',criteria:['描述符合本次题材'],
  skills:[],mcpTools:[],datasetIds:[],capabilities:[]};
const scenario='请描述一队驼商雨后经过盐湖栈桥';
const wording='骆驼的影子映在盐湖水面上';
const example:Example={name:'盐湖行程',required:true,inputJson:JSON.stringify({brief:scenario}),files:[],
  replies:[{kind:'model',valueJson:JSON.stringify(JSON.stringify({subject:'雨后商队'}))}],
  expect:[{path:'/output/summary',operator:'contains',valueJson:JSON.stringify(wording)}]};
const source=[
  'export function run(job){',
  '  if (!job.reply) return {kind:"model",prompt:"以 JSON summary 返回本次工单的场景描述："+job.input.brief};',
  '  const plan=JSON.parse(job.reply.text);',
  '  return {kind:"finish",output:{summary:plan.summary}};',
  '}',
].join('\n');
const fresh:Example={...example,name:'港口吊桥',inputJson:JSON.stringify({brief:'描写港口吊桥升起的情景'}),
  replies:[{kind:'model',valueJson:JSON.stringify(JSON.stringify({summary:'塔吊在货船后方升起'}))}],
  expect:[{path:'/output/summary',operator:'contains',valueJson:JSON.stringify('塔吊')}]};
const generated:GeneratedAgency={source,inputFields:[],resultFields:[{type:'string',name:'summary',description:'当前场景的描述'}],cases:[fresh]};
const passed={verdict:'pass',sourceQuote:'summary:plan.summary',reason:'程序使用本轮模型答复中的描述。',counterexample:'把输入换成冬季渔港，程序仍按新的题材请求并返回对应描述。',repair:'',fixtureAdditions:[]};
const specialized={kind:'fixture_binding',basis:'business_source',objectiveIndex:null};
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'generality-'));vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));});
afterEach(async()=>{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
function build(respond:(prompt:string)=>unknown,extras:Partial<Parameters<typeof generateCandidate>[0]>={}){
  return generateCandidate({config,workspacePath:join(root,'operation'),packagePath:join(root,'candidate'),
    resources:{skills:[],mcpTools:[]},runner:{async run(input){return {lastMessage:JSON.stringify(respond(input.prompt))};}},...extras});
}
it('blocks a literal branch on an entire test request independently of a reviewer claiming success',async()=>{
  const branch='  if (job.input.brief === '+JSON.stringify(scenario)+') return {kind:"finish",output:{summary:'+JSON.stringify(wording)+'}};';
  const fixedSource=source.replace('  if (!job.reply)',branch+'\n  if (!job.reply)');
  const answer={...generated,source:fixedSource,cases:[example]};
  await expect(build(p=>p.startsWith('装配通用性审查')?passed:answer)).rejects.toThrow(/src\/business\.ts:2.*整条.*测试.*输入/s);
  await expect(readFile(join(root,'candidate','seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it('retires obsolete public fields when the operator chooses a breaking version with new acceptance criteria',async()=>{
  const prior={version:'1.2.3',source:'export const onlyExample=1;',cases:JSON.stringify([example]),assertions:[],findings:[],feedback:'',
    resultSchema:JSON.stringify({type:'object',properties:{previousExampleOnly:{type:'boolean'}}})};
  let authored=false;
  await build(prompt=>{
    if(prompt.startsWith('装配历史诊断')) return {reuseSource:false,guidance:'按当前工单的主题生成描述。'};
    if(prompt.startsWith('装配通用性审查')) return passed;
    expect(prompt).not.toContain('previousExampleOnly');
    expect(prompt).toContain('主版本已更新');
    authored=true;return generated;
  },{config:{...config,version:'2.0.0'},previous:prior});
  expect(authored).toBe(true);
});
it('allows exact commissioned commands and supplies closed literal collections to the independent reviewer',async()=>{
  const code=['export function run(job){','  const states=["pending","ready","final"];',
    '  if(job.input.brief==='+JSON.stringify(scenario)+') return {kind:"finish",output:{summary:states[1]}};',
    '  return {kind:"finish",output:{summary:states[0]}};','}'].join('\n');
  const fixed={...example,replies:[],expect:[{...example.expect[0],valueJson:'"ready"'}]};
  await expect(build(p=>{
    if(!p.startsWith('装配通用性审查')) return {...generated,source:code,cases:[fixed]};
    expect(p).toContain('有限字面量集合');
    expect(p).toContain('"values":["pending","ready","final"]');
    return {...passed,sourceQuote:'summary:states[1]'};
  },{config:{...config,workflow:'收到约定命令「'+scenario+'」时固定输出 ready，否则报告 pending。'}})).resolves.toHaveProperty('packageDigest');
});
it('blocks subject-specific compositions before the first seal, even with different words or a model action',async()=>{
  const closed=source.replace('plan.summary','plan.subject ? "荒野立着一队旅行者" : "旷野里依稀有人影"');
  const quote='plan.subject ? "荒野立着一队旅行者" : "旷野里依稀有人影"';
  let reviews=0;
  await expect(build(prompt=>{
    if(!prompt.startsWith('装配通用性审查')) return {...generated,source:closed};
    expect(prompt).toContain(quote);
    expect(prompt).toContain('港口吊桥');
    reviews++;
    return {...passed,verdict:'revise',blocker:specialized,sourceQuote:quote,reason:'两个分支都返回固定人物和地形。',counterexample:'改为港口起重机仍得到荒野。',repair:'从当次模型答复中提取开放的场景描述。'};
  })).rejects.toThrow(/src\/business\.ts:4.*固定人物.*港口起重机/s);
  expect(reviews).toBe(2);
  await expect(readFile(join(root,'candidate','seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it('keeps original trials and rejected legacy code out of the author prompt and audits the corrected source',async()=>{
  const old='export function run(){return '+JSON.stringify(wording)+'}';
  const observed='两个客服柜台的排队栏始终画成同一条河道';
  const revised=source.replace('plan.summary','"水边总有一排旅人"');
  const authors:string[]=[],reviews:string[]=[];
  await build(prompt=>{
    if(prompt.startsWith('装配历史诊断')){
      for(const value of [scenario,wording,observed]) expect(prompt).toContain(value);
      return {reuseSource:false,guidance:'移除上一版本的固定场景，保留从实际工单读取资料的流程。'};
    }
    if(prompt.startsWith('装配通用性审查')){
      reviews.push(prompt);
      return reviews.length===1?{...passed,verdict:'revise',blocker:specialized,sourceQuote:'"水边总有一排旅人"',reason:'产出被固定为水边旅人。',counterexample:'另一份工单要求描写闹市街景，仍会得到旅人。',repair:'最终描述应直接使用经过校验的本轮模型回复。'}:passed;
    }
    authors.push(prompt);
    for(const value of [scenario,wording,observed,old]) expect(prompt).not.toContain(value);
    expect(prompt).toContain('保留从实际工单读取资料');
    return authors.length===1?{...generated,source:revised}:generated;
  },{previous:{source:old,cases:JSON.stringify([example]),assertions:[{message:wording}],findings:[observed],feedback:scenario,
    inspection:[{label:'操作员实测',input:{brief:scenario},expected:wording,actual:observed}]}});
  expect(authors).toHaveLength(2);
  expect(reviews).toHaveLength(2);
  expect(authors[1]).toContain('最终描述应直接使用');
  expect(authors[1]).not.toContain('水边总有一排旅人');
  const audit=JSON.parse(await readFile(join(root,'candidate','build.json'),'utf8')).generality;
  expect(audit.reviews.map((r:{verdict:string})=>r.verdict)).toEqual(['revise','pass']);
  expect(audit.reviews[0]).toMatchObject({line:4,reason:expect.stringContaining('水边旅人')});
});
it('preserves grounded interface conventions from a contaminated predecessor without permitting its specific answer as a convention',async()=>{
  const missing='没有收到已核验的参考文件';
  const old=['export function run(job){','  if(!job.files.length) return {kind:"user",question:'+JSON.stringify(missing)+'};',
    '  return {kind:"finish",output:{summary:'+JSON.stringify(wording)+'}};','}'].join('\n');
  const clarify={...fresh,name:'附件缺失',replies:[],expect:[{path:'/question',operator:'contains',valueJson:JSON.stringify(missing)}]};
  const conventions=[{sourceQuote:'question:'+JSON.stringify(missing),rule:'保留缺少附件时的通用补问措辞「'+missing+'」。'},
    {sourceQuote:'summary:'+JSON.stringify(wording),rule:'摘要使用「'+wording+'」。'},
    {sourceQuote:'return',rule:'没有唯一依据的旧版提示不应阻断新候选。'}];
  await build(p=>{
    if(p.startsWith('装配历史诊断')) return {reuseSource:false,guidance:'保留通用的附件检查。',conventions};
    if(p.startsWith('装配通用性审查')) return passed;
    expect(p).toContain(missing);
    expect(p).not.toContain(wording);
    return generated;
  },{previous:{source:old,cases:JSON.stringify([example,clarify]),findings:[],assertions:[],feedback:''}});
  const audit=JSON.parse(await readFile(join(root,'candidate','build.json'),'utf8')).generality.history;
  expect(audit.reusedSource).toBe(false);
  expect(audit.conventions).toEqual([{line:2,rule:conventions[0].rule}]);
});
it('allows one repair for each distinct validation phase without sharing the rejected answers',async()=>{
  let authors=0,reviews=0;
  await build(p=>{
    if(p.startsWith('装配通用性审查')) return ++reviews===1
      ?{...passed,verdict:'revise',blocker:{kind:'fabricated_delivery',basis:'business_source',objectiveIndex:null},sourceQuote:'"交付文件已生成"',
        reason:'源码只返回已生成的声明，实际没有文件。',counterexample:'要求下载时得不到文件。',repair:'交付实际工作说明要求的业务内容。'}:passed;
    authors++;
    return authors===1?{...generated,resultFields:[]}:authors===2?{...generated,source:source.replace('plan.summary','"交付文件已生成"')}:generated;
  });
  expect(authors).toBe(3);
  expect(reviews).toBe(2);
});
it('lists literal protected error and clarification text only when the former implementation can be reused',async()=>{
  const missing='当前资料未包含可处理的记录',question='请提供能够辨认资料来源的附件';
  const old=['export function run(job){','  if(!job.files.length)return {kind:"fail",message:'+JSON.stringify(missing)+'};',
    '  return {kind:"user",question:'+JSON.stringify(question)+'};','}'].join('\n');
  const tests:Example[]=[
    {...fresh,name:'缺少资料',replies:[],expect:[{path:'/message',operator:'equals',valueJson:JSON.stringify(missing)}]},
    {...example,name:'询问来源',replies:[],expect:[{path:'/question',operator:'contains',valueJson:JSON.stringify('辨认资料来源')}]},
  ];
  const previous={source:old,cases:JSON.stringify(tests),feedback:'',findings:[],assertions:[]};
  for(const reuseSource of [true,false]){
    await build(p=>{
      if(p.startsWith('装配历史诊断'))return {reuseSource,guidance:'保留资料缺失和信息不完整的分支。',conventions:[]};
      if(p.startsWith('装配通用性审查'))return passed;
      if(reuseSource){
        expect(p).toContain('保留 /message 的既有提示，完整文字为「'+missing+'」。');
        expect(p).toContain('保留 /question 的既有提示，必须含有「辨认资料来源」。');
      }else{expect(p).not.toContain(missing);expect(p).not.toContain('辨认资料来源');}
      expect(p).not.toContain(scenario);return generated;
    },{previous,regressionCases:JSON.stringify(tests),packagePath:join(root,String(reuseSource))});
  }
});
it('preserves every protected expectation and records provenance for additive test-only model fields',async()=>{
  const fixtureAdditions=[{caseName:example.name,replyIndex:0,fieldsJson:JSON.stringify({summary:wording}),sourceQuote:'summary:plan.summary',
    reason:'旧回执只提供题材。新程序由本次模型答复读取描述，将原断言措辞保存在本例的模型回执中。'}];
  await build(prompt=>{
    if(prompt.startsWith('装配历史诊断')) return {reuseSource:false,guidance:'修复开放的描述处理。'};
    if(prompt.startsWith('装配通用性审查')){
      expect(prompt).toContain(wording);
      return {...passed,fixtureAdditions};
    }
    expect(prompt).not.toContain(wording);
    expect(prompt).not.toContain(scenario);
    return generated;
  },{optimizeFromTrial:true,previous:{source:'export function run(){return "旧规则"}',cases:JSON.stringify([example]),feedback:'',assertions:[],findings:[]},regressionCases:JSON.stringify([example])});
  const cases:Example[]=JSON.parse(await readFile(join(root,'candidate','tests/cases.json'),'utf8'));
  expect(cases[0]).toEqual({...example,replies:[{kind:'model',valueJson:JSON.stringify(JSON.stringify({subject:'雨后商队',summary:wording}))}]});
  const audit=JSON.parse(await readFile(join(root,'candidate','build.json'),'utf8')).generality;
  expect(audit.fixtureMigrations).toEqual([expect.objectContaining({caseName:example.name,replyIndex:0,fields:['summary'],
    beforeSha256:expect.stringMatching(/^[a-f0-9]{64}$/),afterSha256:expect.stringMatching(/^[a-f0-9]{64}$/),reason:fixtureAdditions[0].reason})]);
  expect(await readFile(join(root,'candidate','src/business.ts'),'utf8')).not.toContain(wording);
});
it('refuses to overwrite prior model facts, invent a receipt, or accept an ungrounded model review',async()=>{
  const invalid=[
    {caseName:example.name,replyIndex:0,fieldsJson:'{"subject":"伪造新题材"}',sourceQuote:'summary:plan.summary',reason:'尝试改写回执'},
    {caseName:example.name,replyIndex:1,fieldsJson:'{"summary":"预期文本"}',sourceQuote:'summary:plan.summary',reason:'该步实际为工具'},
    {caseName:example.name,replyIndex:0,fieldsJson:'{"x":"假回执里的答案"}',sourceQuote:'summary:plan.summary',reason:'x 只出现在 export 等其他单词中'},
    {caseName:example.name,replyIndex:0,fieldsJson:'{"summary":"随意补入结果"}',sourceQuote:'const plan=JSON.parse(job.reply.text);',reason:'引用没有定位到字段消费'},
  ];
  for(const patch of invalid){
    const protectedCase={...example,replies:[...example.replies,{kind:'mcp',valueJson:'{"mode":"unverified","value":null}'}]};
    await expect(build(p=>p.startsWith('装配历史诊断')?{reuseSource:false,guidance:'修复模型接口。'}:p.startsWith('装配通用性审查')?{...passed,fixtureAdditions:[patch]}:generated,
      {optimizeFromTrial:true,previous:{source:'export function run(){return 0}',cases:JSON.stringify([protectedCase]),assertions:[],findings:[],feedback:''},regressionCases:JSON.stringify([protectedCase])})).rejects.toThrow(/迁移/);
  }
  await expect(build(p=>p.startsWith('装配通用性审查')?{...passed,sourceQuote:'这段代码并不存在'}:generated)).rejects.toThrow(/源码片段/);
  await expect(readFile(join(root,'candidate','seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it('allows commissioned fixed wording, including short values also used by fixtures',async()=>{
  const status='拒绝';
  const code='export function run(job){return {kind:"finish",output:{summary:job.input.approved?"放行":"拒绝"}}}';
  const answer={...generated,source:code,inputFields:[{name:'approved',type:'boolean',description:'当前审批状态'}],cases:[{
    ...fresh,inputJson:JSON.stringify({brief:'检查记录',approved:false}),replies:[],expect:[{path:'/output/summary',operator:'equals',valueJson:JSON.stringify(status)}]}]};
  await expect(build(p=>p.startsWith('装配通用性审查')?{...passed,sourceQuote:'job.input.approved?"放行":"拒绝"',reason:'已确认流程规定两个状态值。',counterexample:'改成已审批时返回放行。'}:answer,
    {config:{...config,workflow:'读取当前审批状态，已审批输出放行，未审批输出拒绝。'}})).resolves.toHaveProperty('packageDigest');
});

const privateField='onlySaltCart';
const oldSource='export function run(){return {kind:"finish",output:{onlySaltCart:true,count:1},artifacts:[{name:"scene.txt",content:"旧固定结果"}]}}';
const oldCase:Example={...example,expect:[{path:'/output/'+privateField,operator:'equals',valueJson:'true'},
  {path:'/output/count',operator:'equals',valueJson:'1'},{path:'/artifacts/0/name',operator:'equals',valueJson:'"scene.txt"'}]};
const privateBody='仅该客户可见的当次工单退回说明';
const oldVersion={source:oldSource,cases:JSON.stringify([oldCase]),resultSchema:JSON.stringify({type:'object',properties:{onlySaltCart:{type:'boolean'},count:{type:'integer'}}}),
  assertions:[{name:oldCase.name,required:true,passed:false,message:privateBody}],findings:[],feedback:privateBody,inspection:[{label:'私有',actual:privateBody}],
  packageDigest:'a'.repeat(64),runId:'run-for-repair'};
const permit={caseName:oldCase.name,sourceQuote:'onlySaltCart:true',coverage:'保留对用户所选场景的交付验证。',modelProtocol:true,
  delivery:'file',
  assertions:[{index:0,kind:'private_field',reason:'旧布尔字段只描述一条测试题材。'}]};
function run(job:Job):Action {
  if(job.reply?.kind!=='model')return {kind:'model',prompt:'使用 description 撰写本次题材：'+job.input.brief};
  const plan=JSON.parse(job.reply.text);
  return {kind:'finish',output:{count:1},artifacts:[{name:'scene.txt',content:plan.description}]};
}
const recordSource='export '+run.toString();
const delivered=(value:string)=>({path:'/artifacts/0',operator:'artifact' as const,valueJson:JSON.stringify({format:'text',contains:[value]})});
const modelReply=(description:string)=>({kind:'model',valueJson:JSON.stringify(JSON.stringify({description}))});
const peer:Example={...fresh,replies:[modelReply('高架桥上方的起重机')],expect:[delivered('起重机')]};
const recordCandidate={source:recordSource,inputFields:[],resultFields:[{name:'count',type:'integer',description:'制品张数'}],cases:[peer]};
const conversion={caseName:oldCase.name,sourceQuote:'plan.description',reason:'改用当次模型的开放描述作为文本的内容。',comparisonCase:peer.name,
  modelReplies:[modelReply('商队倒映在盐湖里')],assertions:[{index:0,reason:'检查已生成文本中来自该工单的具体元素。',replacement:[delivered('商队倒映在盐湖里')]}]};
function migrationRunner(p:string,conversionReply:unknown=conversion,eligibility:unknown=permit) {
  if(p.startsWith('装配历史诊断')) return {reuseSource:false,guidance:'按工单内容开放生成。',eligible:[eligibility]};
  if(p.startsWith('装配回归迁移')){
    expect(p).not.toContain(privateBody);expect(p).toContain(scenario);
    return {replacements:[conversionReply]};
  }
  if(p.startsWith('装配通用性审查')){
    expect(p).toContain('独立复核另一会话');
    return {...passed,sourceQuote:'plan.description',reason:'程序从当前模型回复读取开放描述，并写成可检查的文件。',migrationChecks:[
      {caseName:oldCase.name,index:0,reason:'新断言可识别交付文本中缺少实际场景。'},{caseName:oldCase.name,index:-1,reason:'新回执描述源自原工单，并在文件中验证。'}]};
  }
  expect(p).not.toContain(privateField);expect(p).not.toContain(scenario);expect(p).not.toContain(privateBody);
  return recordCandidate;
}
const opted={previous:oldVersion,regressionCases:JSON.stringify([oldCase]),optimizeFromTrial:true};
it('writes strict provider schemas with every declared object key required for all four roles',async()=>{
  const roles=new Set<string>();
  function checkObjects(node:unknown){
    if(!node||typeof node!=='object')return;
    const record=node as Record<string,unknown>;
    if(record.type==='object'&&record.properties&&typeof record.properties==='object'){
      expect(record.required).toEqual(Object.keys(record.properties));
      expect(record.additionalProperties).toBe(false);
    }
    for(const child of Object.values(node))checkObjects(child);
  }
  await build(()=>{throw Error('unexpected outer runner');},{...opted,runner:{async run(input){
    const schema=JSON.parse(await readFile(input.outputSchemaPath!,'utf8'));
    checkObjects(schema);
    const role=['装配历史诊断','装配回归迁移','装配通用性审查'].find(r=>input.prompt.startsWith(r))??'业务作者';
    roles.add(role);
    if(role==='装配历史诊断')expect(schema.required).toEqual(expect.arrayContaining(['conventions','eligible','objectives']));
    if(role==='装配通用性审查')expect(schema.required).toEqual(expect.arrayContaining(['migrationChecks','objectiveChecks','repairType','issueKey','blocker','trialConcerns']));
    if(role==='装配回归迁移'){
      const options=schema.properties.replacements.items.properties.comparisonCase.anyOf;
      expect(options).toEqual([{type:'string',enum:[oldCase.name,peer.name]},{type:'null'}]);
      expect(schema.required).toContain('companions');
      const fileTest=schema.properties.companions.items.properties.test;
      expect(fileTest.properties.required.const).toBe(true);
      expect(fileTest.properties.expect.items.properties.path.description).toContain('/artifacts');
      const localCompanions=replacementSchema([oldCase,peer],[]).properties.companions;
      const actionPath=new RegExp(localCompanions.items.properties.test.properties.expect.items.properties.path.pattern!);
      expect(actionPath.test('/artifacts/0')).toBe(true);
      expect(actionPath.test('/comparisonCase')).toBe(false);
    }
    return {lastMessage:JSON.stringify(migrationRunner(input.prompt))};
  }}});
  expect(roles).toEqual(new Set(['业务作者','装配历史诊断','装配回归迁移','装配通用性审查']));
});
it('repairs an invented comparison name using the full authorized list and can supply a missing file companion',async()=>{
  let attempts=0;
  const result=await build(p=>{
    if(p.startsWith('装配回归迁移')){
      expect(p).toContain(JSON.stringify([oldCase.name]));
      if(!attempts++)return {replacements:[{...conversion,comparisonCase:'换一项新题材，在这里编写验证计划，不能作为现存用例名称'}]};
      expect(p).toContain('不能只返回上一条出错项');
      return {replacements:[{...conversion,comparisonCase:null}],companions:[{forCase:oldCase.name,test:peer}]};
    }
    if(p.startsWith('为栖知中台'))return {...recordCandidate,cases:[]};
    return migrationRunner(p);
  },opted);
  const checked=await runAssertions({packagePath:join(root,'candidate'),workspacePath:root,expectedDigest:result.packageDigest,isolated:async({job})=>run(job)});
  expect(attempts).toBe(2);
  expect(checked).toMatchObject([{passed:true,message:expect.stringContaining(peer.name)},{name:peer.name,passed:true}]);
});
it('uses an independently executable non-file assertion for a migrated clarification with no peer',async()=>{
  const oldQuestion={...oldCase,name:'请求补充所需资料',replies:[],expect:[{path:'/question',operator:'contains' as const,valueJson:'"旧样例称呼"'}]};
  const prior={...oldVersion,cases:JSON.stringify([oldQuestion])},ask='请补充当前资料的来源';
  const agenda=(job:Job):Action=>({kind:'user',question:ask+String(job.input.brief).length});
  const source='export function run(job){return {kind:"user",question:'+JSON.stringify(ask)+'+String(job.input.brief).length}}';
  const result=await build(p=>{
    if(p.startsWith('装配历史诊断'))return {reuseSource:false,guidance:'验证需要补充的资料。',eligible:[{...permit,caseName:oldQuestion.name,modelProtocol:false,
      delivery:'interaction',assertions:[{index:0,kind:'wording',reason:'旧样例称呼与当前资料来源无关。'}]}]};
    if(p.startsWith('装配回归迁移'))return {replacements:[{caseName:oldQuestion.name,comparisonCase:null,sourceQuote:'String(job.input.brief).length',modelReplies:null,
      reason:'保留缺少来源时的补问。',assertions:[{index:0,reason:'补问应明确要求来源。',replacement:[{...oldQuestion.expect[0],valueJson:'"资料的来源"'}]}]}]};
    if(p.startsWith('装配通用性审查'))return {...passed,sourceQuote:'String(job.input.brief).length',migrationChecks:[{caseName:oldQuestion.name,index:0,reason:'空泛补问会失败。'}]};
    return {source,inputFields:[],resultFields:[],cases:[]};
  },{previous:prior,regressionCases:JSON.stringify([oldQuestion]),optimizeFromTrial:true});
  const audit=JSON.parse(await readFile(join(root,'candidate','build.json'),'utf8')).generality.caseMigrations[0];
  expect(audit).toMatchObject({comparisonCase:null,requiresArtifact:false});
  expect(await runAssertions({packagePath:join(root,'candidate'),workspacePath:root,expectedDigest:result.packageDigest,isolated:async({job})=>agenda(job)}))
    .toMatchObject([{name:oldQuestion.name,passed:true}]);
});
it('runs meaningful multi-turn checkpoint assertions alongside observable deliveries',()=>{
  const stateCase={...oldCase,name:'比例跨轮保留',replies:[{kind:'model' as const,valueJson:'"补充排版"'}],
    expect:[{path:'/state/layout/ratio',operator:'equals' as const,valueJson:'[4,3]'}]};
  expect(()=>validateExamples({...recordCandidate,cases:[peer,stateCase]})).not.toThrow();
  expect(()=>validateExamples({...recordCandidate,cases:[stateCase]})).toThrow('实际交付内容');
  expect(()=>validateExamples({...recordCandidate,cases:[peer,{...stateCase,replies:[]}]})).toThrow('实际交付内容');
});
it('chooses a comparable delivered file when a suggested peer returns a data result, and reports a missing compatible file',async()=>{
  const textOnly={...peer,name:'返回数据的必需工单',inputJson:'{"brief":"获得数量"}',expect:[{path:'/output/count',operator:'equals' as const,valueJson:'1'}]};
  const buildCase=(directory:string,includePeer:boolean)=>build(p=>p.startsWith('为栖知中台')?{...recordCandidate,cases:includePeer?[textOnly,peer]:[textOnly]}:
    migrationRunner(p,{...conversion,comparisonCase:textOnly.name}),{...opted,packagePath:join(root,directory)});
  const isolated=async({job}:{job:Job}):Promise<Action>=>job.input.brief==='获得数量'&&job.reply?{kind:'finish',output:{count:1}}:run(job);
  const first=await buildCase('with-peer',true);
  expect(await runAssertions({packagePath:join(root,'with-peer'),workspacePath:root,expectedDigest:first.packageDigest,isolated}))
    .toMatchObject([{passed:true,message:expect.stringContaining(peer.name)},{passed:true},{passed:true}]);
  const second=await buildCase('without-peer',false);
  expect(await runAssertions({packagePath:join(root,'without-peer'),workspacePath:root,expectedDigest:second.packageDigest,isolated}))
    .toMatchObject([{passed:false,message:expect.stringContaining('相同规格')},{passed:true}]);
});
it('migrates only individually approved stale checks and model protocol, exercises actual files and retains private trial references',async()=>{
  const {packageDigest}=await build(p=>migrationRunner(p),opted);
  const packagePath=join(root,'candidate'),buildJson=await readFile(join(packagePath,'build.json'),'utf8');
  expect(buildJson).not.toContain(privateBody);
  const audit=JSON.parse(buildJson).generality;
  expect(audit.history).toMatchObject({packageDigest:oldVersion.packageDigest,runId:oldVersion.runId});
  expect(audit.caseMigrations[0]).toMatchObject({original:oldCase,comparisonCase:peer.name,modelProtocolChanged:true,
    previousResult:[{required:true,passed:false,reportSha256:expect.stringMatching(/^[a-f0-9]{64}$/)}],
    mappings:[{index:0,original:oldCase.expect[0],replacement:conversion.assertions[0].replacement}]});
  const cases=JSON.parse(await readFile(join(packagePath,'tests/cases.json'),'utf8'));
  expect(cases[0]).toEqual({...oldCase,replies:conversion.modelReplies,expect:[delivered('商队倒映在盐湖里'),...oldCase.expect.slice(1)]});
  const opts={packagePath,expectedDigest:packageDigest,workspacePath:root};
  expect(await runAssertions({...opts,isolated:async({job})=>run(job)})).toMatchObject([{passed:true,message:expect.stringContaining('实际交付差异')},{passed:true}]);
  const repeated='商队倒映在盐湖里；高架桥上方的起重机';
  expect(await runAssertions({...opts,isolated:async({job})=>{
    const action=run(job);
    return action.kind==='finish'?{...action,artifacts:[{name:'scene.txt',content:repeated}]}:action;
  }})).toMatchObject([{passed:false,message:expect.stringContaining('不同的实际文件内容')},{passed:true}]);
});
it('preserves the complete baseline on ordinary upgrades and rejects downgrades, fabricated tool steps and unmatched old snapshots',async()=>{
  await expect(build(p=>p.startsWith('装配通用性审查')?{...passed,fixtureAdditions:[{caseName:example.name,replyIndex:0,fieldsJson:JSON.stringify({summary:wording}),sourceQuote:'summary:plan.summary',reason:'补入旧用例的措辞。'}]}:generated,
    {regressionCases:JSON.stringify([example])})).rejects.toThrow(/未获准/);
  await expect(build(p=>migrationRunner(p),{...opted,optimizeFromTrial:false})).rejects.toThrow(/明确的试跑优化/);
  await expect(build(p=>migrationRunner(p,{...conversion,assertions:[{...conversion.assertions[0],replacement:[{path:'/kind',operator:'equals',valueJson:'"finish"'}]}]}),opted)).rejects.toThrow(/实际制品/);
  await expect(build(p=>migrationRunner(p,{...conversion,modelReplies:[{kind:'mcp',valueJson:'{"mode":"real","value":"fake"}'}]}),opted)).rejects.toThrow(/原人工、工具/);
  await expect(build(p=>migrationRunner(p),{...opted,previous:{...oldVersion,cases:JSON.stringify([{...oldCase,inputJson:'{"brief":"另一项"}'}])}})).rejects.toThrow(/原包/);
  await expect(build(p=>migrationRunner(p,conversion,{...permit,assertions:[{index:1,kind:'private_field',reason:'试图删除原数值要求'}]}),opted)).rejects.toThrow(/数值/);
  await expect(build(p=>p.startsWith('装配通用性审查')?{...passed,sourceQuote:'plan.description',migrationChecks:[]}:migrationRunner(p),opted)).rejects.toThrow(/逐项核对/);
  const weakened={...conversion,assertions:[{...conversion.assertions[0],replacement:[delivered('在')]}]};
  await expect(build(p=>p.startsWith('装配通用性审查')?{...passed,sourceQuote:'plan.description',verdict:'revise',issueKey:'weakened-check',
    blocker:{kind:'protected_checks',basis:'business_source',objectiveIndex:null},reason:'替换只查单个介词，实际丢失原业务覆盖。',repair:'保存能区分工单内容的文件断言。'}:migrationRunner(p,weakened),opted))
    .rejects.toThrow(/丢失原业务覆盖/);
  await expect(readFile(join(root,'candidate','seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
function grayPng(byte:number,level=6) {
  const chunk=(kind:string,data:Buffer)=>{
    const payload=Buffer.concat([Buffer.from(kind),data]);let crc=0xffffffff;
    for(const b of payload){crc^=b;for(let bit=0;bit<8;bit++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;}
    const len=Buffer.alloc(4),sum=Buffer.alloc(4);len.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);
    return Buffer.concat([len,payload,sum]);
  };
  const header=Buffer.from([0,0,0,2,0,0,0,1,1,0,0,0,0]);
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,byte]),{level})),chunk('IEND',Buffer.alloc(0))]);
}
it('checks decoded pixels and regions in an actual PNG and rejects unchanged headers, wrong geometry and corrupted byte streams',()=>{
  const bytes=grayPng(0x40),check={format:'png',ratio:[2,1],opaque:true,colors:['#000000','#FFFFFF'],regions:[
    {box:[0,0,0.5,1],color:'#000000',minPixels:1,maxPixels:1},{box:[0.5,0,1,1],color:'#000000',minPixels:0,maxPixels:0}]};
  const file=(data:Buffer)=>({name:'rendered.png',encoding:'base64' as const,content:data.toString('base64')});
  expect(verifyArtifact(file(bytes),'/artifacts/0',check)).toMatch(/^[0-9a-f]{64}$/);
  const [left,right]=check.regions;
  const {maxPixels:_max,...lower}=left, {minPixels:_min,...upper}=right;
  expect(verifyArtifact(file(bytes),'/artifacts/0',{...check,regions:[lower,upper]})).toMatch(/^[0-9a-f]{64}$/);
  expect(()=>verifyArtifact(file(grayPng(0x80)),'/artifacts/0',{...check,regions:[lower]})).toThrow(/区域/);
  expect(()=>verifyArtifact(file(bytes),'/artifacts/0',{...check,regions:[{box:left.box,color:left.color}]})).toThrow(/像素/);
  expect(()=>verifyArtifact(file(bytes),'/artifacts/0',{...check,regions:[{...lower,minPixels:0}]})).toThrow(/像素/);
  const otherEncoding=grayPng(0x40,0);
  expect(otherEncoding).not.toEqual(bytes);
  expect(artifactFingerprint(file(otherEncoding))).toEqual(artifactFingerprint(file(bytes)));
  expect(()=>verifyArtifact(file(grayPng(0x80)),'/artifacts/0',check)).toThrow(/区域/);
  expect(()=>verifyArtifact(file(bytes),'/artifacts/0',{...check,ratio:[1,1]})).toThrow(/比例/);
  bytes[bytes.length-1]^=1;
  expect(()=>verifyArtifact(file(bytes),'/artifacts/0',check)).toThrow(/PNG/);
});
