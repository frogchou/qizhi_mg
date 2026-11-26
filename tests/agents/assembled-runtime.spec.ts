import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import type { CodexRunner, CodexRunInput } from '../../packages/codex-runtime/src/index.js';
import { skillBundleDigest } from '../../packages/codex-runtime/src/assembly-resources-skill.js';
import { dockerTurn, pinnedImage } from '../../packages/assembled-agent/src/isolation.js';
import {
  compatibleEnvironment, generateCandidate, proposeConfig, runAssertions, runEnvelope, sourceFiles, verifyCandidate,
  type AssemblyConfig, type AssemblyResources, type IsolatedTurn,
} from '../../packages/assembled-agent/src/index.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const image = process.env.MG_ASSEMBLY_IMAGE;
const config: AssemblyConfig = {
  agentId: 'inventory-check', displayName: '库存差异核对', version: '1.0.0',
  capability: 'enterprise.inventory.reconcile', description: '核对两份库存数据并交付相差数量。',
  workflow: '读取两份清单，求第二份与第一份的差额并生成文本。', criteria: ['准确报告差额'],
  skills: [], mcpTools: [], datasetIds: [], capabilities: [],
};
const source = [
  'import type { Job, Action } from "./sdk";',
  'export function run(job: Job): Action {',
  '  if (job.files.length !== 2) return {kind:"user",question:"请补充缺少的数量",state:{pending:true}};',
  '  const delta = Number(job.files[1].content) - Number(job.files[0].content);',
  '  return {kind:"finish",output:{delta},artifacts:[{name:"delta.txt",content:String(delta)}]};',
  '}',
].join('\n');
const fixture = {
  source, inputFields: [], resultFields: [{name:'delta',type:'number',description:'第二份与第一份的库存差额'}],
  cases: [
    {name:'有库存差异',required:true,inputJson:'{"brief":"比较"}',files:[{name:'previous.txt',content:'19'},{name:'current.txt',content:'17'}],
      replies:[],expect:[{path:'/artifacts/0/content',operator:'equals',valueJson:'"-2"'}]},
    {name:'反向规则诊断',required:false,inputJson:'{"brief":"比较"}',files:[{name:'previous.txt',content:'17'},{name:'current.txt',content:'19'}],
      replies:[],expect:[{path:'/output/delta',operator:'equals',valueJson:'-2'}]},
  ],
};
// Runtime tests control the author and reviewer separately. The generated program still goes through both roles.
function reviewed(author:CodexRunner):CodexRunner {
  let latestSource='';
  return {async run(input) {
    if (input.prompt.startsWith('装配通用性审查')) {
      const sourceQuote=latestSource.split('\n').sort((a,b)=>b.length-a.length)[0].trim();
      return {lastMessage:JSON.stringify({verdict:'pass',sourceQuote,reason:'本协议用例通过独立审查回执。',
        counterexample:'替换本次工单与资料后将进入相应业务分支。',repair:'',fixtureAdditions:[]})};
    }
    const result=await author.run(input);
    latestSource=JSON.parse(result.lastMessage)?.source??'';
    return result;
  }};
}
const inertRunner = (answer: unknown) => reviewed({
  async run(input: CodexRunInput) {
    expect(input.researchMode).toBe('synthesis');
    expect(input.resources?.skills ?? []).toEqual([]);
    expect(input.resources?.mcpTools ?? []).toEqual([]);
    expect(input.resources?.packageRoot).toBeTruthy();
    expect(input.outputSchemaPath).toBeTruthy();
    return {lastMessage:JSON.stringify(answer)};
  },
});
let root: string;
let packagePath: string;
let workspacePath: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'assembly-spec-'));
  workspacePath = join(root, 'job'); packagePath = join(root, 'candidate');
  await mkdir(workspacePath);
  vi.stubEnv('MG_ASSEMBLY_IMAGE', image ?? 'sha256:' + 'a'.repeat(64));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, {recursive:true,force:true});
});
function build(draft = config, answer:unknown = fixture, resources:AssemblyResources = {skills:[],mcpTools:[]}) {
  return generateCandidate({config:draft,resources,packagePath,workspacePath,runner:inertRunner(answer)});
}
function envelope(extra: Partial<TaskEnvelope> = {}): TaskEnvelope {
  return {
    protocolVersion:'v1',taskId:'job-one',taskNodeId:'node-one',instanceId:'lease-one',attemptNumber:1,
    leaseToken:'secret-lease-token-123456789',workspacePath,taskRoot:root,nodeWorkspacePath:workspacePath,
    callback:{url:'http://127.0.0.1/internal/v1/instances/lease-one/events'},input:{brief:'比较库存'},...extra,
  };
}

it('keeps a consequential ambiguity as a question and accepts a distinct non-writing brief', async () => {
  const request = {description:'核对库存',config:{},messages:[],options:{},workspacePath};
  await expect(proposeConfig({...request,runner:inertRunner({kind:'clarification',question:'以哪天的库存为准？',config:null})}))
    .resolves.toEqual({kind:'clarification',question:'以哪天的库存为准？'});
  await expect(proposeConfig({...request,runner:inertRunner({kind:'draft',question:null,config})}))
    .resolves.toEqual({kind:'draft',config});
});
it('answers a consultation without producing a draft and explains concrete changes in a follow-up',async()=>{
  const request={description:'核对库存',workspacePath};
  await expect(proposeConfig({...request,runner:inertRunner({kind:'answer',reply:'目前按仓库编号汇总，还可以改用 SKU。',question:null,config:null})}))
    .resolves.toEqual({kind:'answer',reply:'目前按仓库编号汇总，还可以改用 SKU。'});
  await expect(proposeConfig({...request,runner:inertRunner({kind:'draft',reply:'已按 SKU 汇总，交付表增加库存数量。',question:null,config})}))
    .resolves.toEqual({kind:'draft',reply:'已按 SKU 汇总，交付表增加库存数量。',config});
});
it('corrects a display label returned in the capability field before accepting a real-language draft',async()=>{
  const responses=[{...config,capability:'库存核对'},config];
  const runner={async run(input:CodexRunInput) {
    const next=responses.shift();
    if (!next) throw new Error('unexpected model call');
    if (next===config) expect(input.prompt).toContain('/capability');
    return {lastMessage:JSON.stringify({kind:'draft',question:null,config:next})};
  }};
  expect(await proposeConfig({description:'核对库存',workspacePath,options:{},runner})).toEqual({kind:'draft',config});
});
it('reports upstream throttling and reconnection while proposing a draft',async()=>{
  const updates:string[]=[];
  const runner={async run(input:CodexRunInput) {
    for (const upstreamStatus of ['rate_limited','reconnecting'] as const) {
      await input.onStatus?.({state:'running',elapsedMs:41_000,outputReceived:true,upstreamStatus});
    }
    return {lastMessage:JSON.stringify({kind:'draft',question:null,config})};
  }};
  await proposeConfig({description:'核对',workspacePath,runner,onProgress:message=>{updates.push(message);}});
  expect(updates).toHaveLength(2);
  expect(updates[0]).toMatch(/限流/);
  expect(updates[1]).toMatch(/重连/);
});
it('seals original code, runnable JavaScript, resource inputs, cases, schemas and paths against the external digest', async () => {
  const {packageDigest,buildEnvironment} = await build();
  expect(packageDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(buildEnvironment).toContain(process.env.MG_ASSEMBLY_IMAGE);
  await expect(verifyCandidate(packagePath,packageDigest)).resolves.toBeUndefined();
  expect(await sourceFiles(packagePath)).toContainEqual({path:'src/business.ts',content:source});
  expect(await readFile(join(packagePath,'dist/business.mjs'),'utf8')).toContain('function run(job)');
  await writeFile(join(packagePath,'unexpected.txt'),'extra');
  await expect(verifyCandidate(packagePath,packageDigest)).rejects.toThrow();
  await rm(join(packagePath,'unexpected.txt'));
  await writeFile(join(packagePath,'src/business.ts'),source + '\n');
  await writeFile(join(packagePath,'seal.json'),JSON.stringify({packageDigest}));
  await expect(verifyCandidate(packagePath,packageDigest)).rejects.toThrow();
  await expect(build()).rejects.toThrow();
});
it('requires a meaningful predeclared required assertion before creating a package', async () => {
  await expect(build(config,{...fixture,cases:fixture.cases.map(test=>({...test,required:false}))})).rejects.toThrow();
  await expect(readFile(join(packagePath,'seal.json'))).rejects.toThrow();
});
it('rejects an object declaration contradicted by a protected array expectation before sealing',async()=>{
  const baseline={...fixture.cases[0],name:'坐标范围',expect:[{path:'/output/bounds',operator:'equals',valueJson:'[[0.6,0,1,1]]'}]};
  const answer={...fixture,resultFields:[{name:'bounds',type:'object',description:'归一化坐标范围'}]};
  await expect(generateCandidate({config,packagePath,workspacePath,resources:{skills:[],mcpTools:[]},
    runner:inertRunner(answer),regressionCases:JSON.stringify([baseline])}))
    .rejects.toThrow(/坐标范围.*\/output\/bounds.*对象.*数组/);
  await expect(readFile(join(packagePath,'seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it('rejects a fixed input that cannot enter the program under its declared schema',async()=>{
  const answer={...fixture,inputFields:[{name:'batches',type:'object',description:'批次'}],
    cases:[{...fixture.cases[0],inputJson:'{"brief":"比较","batches":[{}]}'}]};
  await expect(build(config,answer)).rejects.toThrow(/有库存差异.*\/batches.*对象.*数组/);
  await expect(readFile(join(packagePath,'seal.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it('seals nested item and object declarations and checks the same bounds in assertions, trials and ordinary tasks',async()=>{
  const box={type:'array',minItems:4,maxItems:4,items:{type:'number',minimum:0,maximum:1}};
  const row={type:'object',properties:{'box/范围~':box},required:['box/范围~'],additionalProperties:false};
  const rows={type:'array',items:row};
  const rowsField={name:'rows',description:'各批次的归一化范围',schemaJson:JSON.stringify(rows)};
  const given=[{'box/范围~':[0.6,0,1,1]}];
  const input={brief:'复制范围',rows:given};
  const fixed={name:'保留坐标精度',required:true,inputJson:JSON.stringify(input),files:[],replies:[],expect:[
    {path:'/output/rows',operator:'equals',valueJson:JSON.stringify(given)},
    {path:'/output/rows',operator:'contains',valueJson:JSON.stringify(given[0])},
    {path:'/output/rows/0/box~1范围~0/0',operator:'equals',valueJson:'0.6'},
    {path:'/output/rows/0/box~1范围~0/length',operator:'equals',valueJson:'4'},
  ]};
  const answer={source:'export function run(job){return {kind:"finish",output:{rows:job.input.rows}}}',
    inputFields:[rowsField],resultFields:[rowsField],cases:[fixed]};
  const responses=[{...answer,resultFields:[{name:'rows',type:'object',description:'待修正的声明'}]},answer];
  const {packageDigest}=await generateCandidate({config,packagePath,workspacePath,resources:{skills:[],mcpTools:[]},runner:reviewed({async run(input){
    if (responses.length===1) expect(input.prompt).toMatch(/保留坐标精度.*\/output\/rows.*对象.*数组/);
    return {lastMessage:JSON.stringify(responses.shift())};
  }})});
  expect(responses).toHaveLength(0);
  for (const name of ['input','result']) {
    const schema=JSON.parse(await readFile(join(packagePath,'schemas',name+'.schema.json'),'utf8'));
    expect(schema.properties.rows).toEqual({...rows,description:rowsField.description});
  }
  const opts={packagePath,expectedDigest:packageDigest,workspacePath,envelope:envelope({input})};
  const correct:IsolatedTurn=async({job})=>({kind:'finish',output:{rows:job.input.rows}});
  const engine=process.env.MG_ASSEMBLY_TEST_DOCKER==='1'?{}:{isolated:correct};
  await expect(runAssertions({...opts,...engine})).resolves.toMatchObject([{passed:true}]);
  await expect(runEnvelope({...opts,...engine,trial:false})).resolves.toMatchObject({status:'succeeded',output:{rows:given}});
  for (const [invalid,path] of [
    [[{'box/范围~':[0,0,1.5,1]}],'/rows/0/box~1范围~0/2'],
    [[{'box/范围~':[0,1]}],'/rows/0/box~1范围~0'],
    [[{'box/范围~':[0,0,1,1,1]}],'/rows/0/box~1范围~0'],
    [[{}],'/rows/0/box~1范围~0'],
    [[{...given[0],extra:1}],'/rows/0/extra'],
  ] as const) {
    const isolated:IsolatedTurn=async()=>({kind:'finish',output:{rows:invalid}});
    const [report]=await runAssertions({...opts,isolated});
    expect(report.passed).toBe(false);
    expect(report.message).toContain(path);
    expect(report.message).toMatch(/预期.*实际/);
    for (const trial of [false,true]) await expect(runEnvelope({...opts,trial,isolated})).rejects.toThrow(report.message);
  }
});
it.each([
  ['数组元素断言',{path:'/output/items',operator:'contains',valueJson:'12'},/\/output\/items.*字符串.*数/],
  ['数组下标断言',{path:'/output/items/first',operator:'equals',valueJson:'"x"'},/\/output\/items\/first.*下标/],
  ['标量子字段断言',{path:'/output/items/0/id',operator:'equals',valueJson:'"x"'},/\/output\/items\/0\/id.*字符串/],
] as const)('rejects an impossible %s at generation',async(name,check,reason)=>{
  const answer={...fixture,resultFields:[{name:'items',type:'strings',description:'标签列表'}],
    cases:[{...fixture.cases[0],name,expect:[check]}]};
  await expect(build(config,answer)).rejects.toThrow(reason);
});
it('requires a declaration for a named output checked by a new fixed case',async()=>{
  const fixed={...fixture.cases[0],expect:[{path:'/output/items/0',operator:'equals',valueJson:'"货号"'}]};
  await expect(build(config,{...fixture,resultFields:[],cases:[fixed]})).rejects.toThrow(/\/output\/items\/0.*resultFields/);
});
it('checks values inside explicitly open objects at execution and accepts substrings shorter than the whole field',async()=>{
  const fixed={...fixture.cases[0],expect:[
    {path:'/output/库存~1项/batch',operator:'equals',valueJson:'12'},
    {path:'/output/库存~1项/title',operator:'contains',valueJson:'"HQ"'},
  ]};
  const field={name:'库存/项',description:'含可选批次数据的记录',schemaJson:JSON.stringify({
    type:'object',properties:{title:{type:'string',minLength:6}},required:['title'],additionalProperties:true,
  })};
  const sealed=await build(config,{...fixture,resultFields:[field],cases:[fixed]});
  const opts={packagePath,expectedDigest:sealed.packageDigest,workspacePath};
  const report=(batch:number)=>runAssertions({...opts,isolated:async()=>({kind:'finish',output:{'库存/项':{title:'Stock-HQ',batch}}})});
  await expect(report(12)).resolves.toMatchObject([{passed:true}]);
  await expect(report(13)).resolves.toMatchObject([{passed:false,message:expect.stringContaining('/output/库存~1项/batch')}]);
});
it.each([
  [{type:'array',items:{type:'number',multipleOf:2}},/multipleOf/],
  [{type:'object',properties:{},required:['missing']},/missing/],
  [{type:'array',minItems:4,maxItems:3,items:{type:'number'}},/minItems|maxItems/],
] as const)('reports unsupported or inconsistent field declarations instead of dropping constraints',async(schema,reason)=>{
  const answer={...fixture,inputFields:[{name:'values',description:'数值集合',schemaJson:JSON.stringify(schema)}]};
  await expect(build(config,answer)).rejects.toThrow(reason);
});
it('suggests only resources in the supplied factory catalog and returns exact resource versions', async () => {
  const proposed={...config,skills:['stock-rules','invented'],datasetIds:['d1','other'],capabilities:['stock.lookup','unknown']};
  const result=await proposeConfig({description:'核对',workspacePath,config:{},messages:[],
    options:{skills:[{id:'stock-rules',version:'1.2.3',token:'stock-rules@1.2.3'}],mcpTools:[],datasets:[{id:'d1'}],capabilities:[{capability:'stock.lookup'}]},
    runner:inertRunner({kind:'draft',question:null,config:proposed})});
  expect(result).toMatchObject({kind:'draft',config:{skills:['stock-rules@1.2.3'],datasetIds:['d1'],capabilities:['stock.lookup']}});
});
it('rejects mismatched Skill contents and non-immutable runtime image references before sealing', async () => {
  const draft={...config,skills:['inventory-guidance@2']};
  await expect(build(draft,fixture,{skills:[{id:'inventory-guidance',version:'2',digest:hash('verified'),content:'replaced'}],mcpTools:[]})).rejects.toThrow();
  vi.stubEnv('MG_ASSEMBLY_IMAGE','node:latest');
  await expect(build()).rejects.toThrow();
});
it('diagnoses bounded historical evidence separately and passes reusable code and field shapes to the author',async()=>{
  const oldSource='export function previousRule(){}';
  const oldCases='[{"name":"盘点日边界","required":true}]';
  const inputSchema=JSON.stringify({type:'object',properties:{historicalUpload:{type:'array',items:{type:'string'}}}});
  const resultSchema=JSON.stringify({type:'object',properties:{historicalBounds:{type:'object',additionalProperties:true}}});
  let diagnosis='',authorPrompt='';
  const runner=reviewed({async run(input:CodexRunInput) {
    if(input.prompt.startsWith('装配历史诊断')){
      diagnosis=input.prompt;
      return {lastMessage:JSON.stringify({reuseSource:true,guidance:'比较两个日期的月份后合算实际库存记录。'})};
    }
    authorPrompt=input.prompt;
    return {lastMessage:JSON.stringify(fixture)};
  }});
  await generateCandidate({config,workspacePath,packagePath,resources:{skills:[],mcpTools:[]},runner,
    previous:{source:oldSource,cases:oldCases,inputSchema,resultSchema,assertions:[{name:'少算一件',passed:false}],findings:[{id:'日期跨天',status:'missing'}],
      feedback:'保留跨月场景'+'X'.repeat(200_000)+'unbounded-tail'}});
  for (const text of [oldSource,'盘点日边界','historicalUpload','historicalBounds','少算一件','日期跨天','保留跨月场景']) expect(diagnosis).toContain(text);
  expect(diagnosis).not.toContain('unbounded-tail');
  for(const text of [oldSource,'historicalUpload','historicalBounds','比较两个日期的月份']) expect(authorPrompt).toContain(text);
  for(const text of ['盘点日边界','少算一件','日期跨天','保留跨月场景']) expect(authorPrompt).not.toContain(text);
});
it('inherits passed required cases by name, preserves exact input bytes and expectations, and admits complementary checks',async()=>{
  const check=(path:string,value:string)=>({path,operator:'equals',valueJson:value});
  const original={...fixture.cases[0],name:'转义数据',files:[{name:'材料.csv',content:'\uFEFF名称,值\r\n"跨\n行",8\r\n'}]};
  const sameInput={...fixture.cases[0],name:'库存量',expect:[check('/output/delta','-2')]};
  const omitted={...fixture.cases[0],name:'原有必需案例'};
  const supplemental=check('/artifacts/0/name','"delta.txt"');
  const changed={...fixture,cases:[
    {...original,required:false,files:[{name:'材料.csv',content:'\0'}],expect:[check('/output/delta','999')]},
    {...sameInput,required:false,expect:[check('/output/delta','999'),supplemental]},
    {...fixture.cases[1],name:'新加案例'},
  ]};
  await generateCandidate({config,workspacePath,packagePath,resources:{skills:[],mcpTools:[]},
    regressionCases:JSON.stringify([original,sameInput,omitted]),runner:inertRunner(changed)});
  const saved=JSON.parse(await readFile(join(packagePath,'tests/cases.json'),'utf8'));
  expect(saved).toEqual([original,{...sameInput,expect:[...sameInput.expect,supplemental]},omitted,changed.cases[2]]);
});
it('reports the 32-case limit without dropping required regression cases',async()=>{
  const baseline=Array.from({length:32},(_,i)=>({...fixture.cases[0],name:'历史必需 '+i}));
  await expect(generateCandidate({config,workspacePath,packagePath,resources:{skills:[],mcpTools:[]},
    regressionCases:JSON.stringify(baseline),runner:inertRunner(fixture)})).rejects.toThrow(/32/);
  await expect(readFile(join(packagePath,'seal.json'))).rejects.toThrow();
});
it('gives code generation the pinned public MCP parameter and result definitions',async()=>{
  const tool={id:'inventory',version:'1.0.0',digest:hash('provider'),toolId:'installed.inventory',effect:'read' as const,
    description:'核对仓库信息',destination:'内部库存服务',
    inputSchema:{type:'object',properties:{warehouseCode:{type:'string'}},required:['warehouseCode']},
    outputSchema:{type:'object',properties:{availableUnits:{type:'integer'}}}};
  const resources={skills:[],mcpTools:[tool]};
  let context='';
  const sealed=await generateCandidate({config:{...config,mcpTools:['inventory@1.0.0']},workspacePath,packagePath,resources,
    runner:reviewed({async run(input){context=input.prompt;return {lastMessage:JSON.stringify(fixture)};}})});
  expect(context).toContain('warehouseCode');
  expect(context).toContain('availableUnits');
  const review=await sourceFiles(packagePath,sealed.packageDigest);
  expect(JSON.parse(review.find(f=>f.path==='resources.lock.json')!.content)).toEqual(resources);
});
it('provides selected business capability schemas and limits the synthesis catalog to confirmed grants',async()=>{
  const definitions=[
    {capability:'inventory.verify',description:'验证编号',effect:'read',inputSchema:{type:'object',properties:{stockReference:{type:'string'}}},resultSchema:{type:'object',properties:{verifiedUnits:{type:'number'}}}},
    {capability:'private.unselected',description:'unselected-internal-operation',inputSchema:{},resultSchema:{}},
  ];
  let context='';
  await generateCandidate({config:{...config,capabilities:['inventory.verify']},workspacePath,packagePath,resources:{skills:[],mcpTools:[]},
    capabilityCatalog:definitions,runner:reviewed({async run(input){context=input.prompt;return {lastMessage:JSON.stringify(fixture)};}})});
  expect(context).toContain('stockReference');
  expect(context).toContain('verifiedUnits');
  expect(context).not.toContain('unselected-internal-operation');
});
it('exercises the sealed live capability contract in fixed cases, including materialized file parameters',async()=>{
  const capability='inventory.verify';
  const contract={capability,description:'按文件核验库存',effect:'read',
    inputSchema:{type:'object',additionalProperties:false,required:['label','documents'],properties:{
      label:{type:'string',minLength:1},documents:{type:'array',minItems:1,items:{type:'string'}},
    }},resultSchema:{type:'object',properties:{checked:{type:'boolean'}}}};
  const definitions=[{...contract,registryPrivate:'do not seal'}, {capability:'private.unselected',description:'private'}];
  const makeCase=(name:string,required:boolean)=>({name,required,inputJson:JSON.stringify({brief:name}),files:[],replies:[],
    expect:[{path:'/capability',operator:'equals',valueJson:JSON.stringify(capability)}]});
  const program=[
    'export function run(job){',
    ' const def=job.resources.catalog.find(c=>c.capability==="inventory.verify");',
    ' if (!def?.inputSchema?.properties?.documents || !def.resultSchema?.properties?.checked || def.effect!=="read") return {kind:"fail",message:"missing capability contract"};',
    ' const params=job.input.brief==="缺少标题"?{documents:[]}:{label:"库存",documents:[]};',
    ' return {kind:"capability",capability:def.capability,reason:"核验",input:params,files:job.input.brief==="缺少绑定"?undefined:[{target:"documents",name:"stock.csv",content:"12"}]};',
    '}',
  ].join('\n');
  const answer={...fixture,source:program,cases:[makeCase('有文件绑定',true),makeCase('缺少标题',false),makeCase('缺少绑定',false)]};
  const sealed=await generateCandidate({config:{...config,capabilities:[capability]},workspacePath,packagePath,resources:{skills:[],mcpTools:[]},
    capabilityCatalog:definitions,runner:inertRunner(answer)});
  const checked=JSON.parse(await readFile(join(packagePath,'build.json'),'utf8'));
  expect(checked.capabilityCatalog).toEqual([contract]);
  const isolated:IsolatedTurn=async({job})=>{
    if (JSON.stringify(job.resources.catalog)!==JSON.stringify([contract])) return {kind:'fail',message:'missing contract'};
    const input=job.input.brief==='缺少标题'?{documents:[]}:{label:'库存',documents:[]};
    return {kind:'capability',capability,reason:'核验',input,...(job.input.brief==='缺少绑定'?{}:{files:[{target:'documents',name:'stock.csv',content:'12'}]})};
  };
  const reports=await runAssertions({packagePath,expectedDigest:sealed.packageDigest,workspacePath,...(process.env.MG_ASSEMBLY_TEST_DOCKER==='1'?{}:{isolated})});
  expect(reports).toMatchObject([{passed:true},{passed:false},{passed:false}]);
  expect(reports[1].message).toContain('/label');
  expect(reports[2].message).toContain('/documents');
});
it('limits Skill generation context to public paths and text excerpts, while granting the exact bundled bytes to the business step',async()=>{
  const contents='库存行模板 stockTemplateRow', binary=Buffer.from([0,255,0,253,234,198,180,127,221]);
  const files=[{path:'templates/stock.txt',sha256:hash(contents),contentBase64:Buffer.from(contents).toString('base64')},
    {path:'media/template.bin',sha256:createHash('sha256').update(binary).digest('hex'),contentBase64:binary.toString('base64')}];
  const content='按当前版本库存行模板输出。';
  const resources={skills:[{id:'guide',version:'1.0.0',content,digest:skillBundleDigest(content,files),files}],mcpTools:[]};
  let context='';
  const sealed=await generateCandidate({config:{...config,skills:['guide@1.0.0']},workspacePath,packagePath,resources,
    runner:reviewed({async run(input){context=input.prompt;return {lastMessage:JSON.stringify(fixture)};}})});
  expect(context).toContain('templates/stock.txt');
  expect(context).toContain('stockTemplateRow');
  expect(context).toContain(files[1].sha256);
  expect(context).not.toContain(files[1].contentBase64);
  const result=await runEnvelope({packagePath,expectedDigest:sealed.packageDigest,envelope:envelope(),trial:true,
    broker:{async check(){},async invoke(){throw new Error('unexpected MCP');}},isolated:async({job})=>{
      expect(job.resources.skills[0].files).toEqual(files);
      return {kind:'finish',output:{delta:0}};
    }});
  expect(result.status).toBe('succeeded');
});
it('accepts the recorded original SDK only with its exact compiler, image and worker',()=>{
  const id='assembly-sdk@1.e024dce6509deddcd8b5/typescript@5.9.3/node-image@'+pinnedImage()+
    '/worker@52dd42bb1fb40cc2d86e89613e80ac72fa11112e661720cd5e485d62b92d27fb';
  expect(compatibleEnvironment(id)).toBe(true);
  for (const text of ['e024dce6509deddcd8b5','5.9.3',pinnedImage(),'52dd42bb1fb40cc2d86e89613e80ac72fa11112e661720cd5e485d62b92d27fb'])
    expect(compatibleEnvironment(id.replace(text,'unknown'))).toBe(false);
});
it('reads only granted bytes, verifies the upload digest, and delivers artifacts derived from a validated action', async () => {
  const {packageDigest} = await build();
  await mkdir(join(workspacePath,'input'));
  await writeFile(join(workspacePath,'input','count.txt'),'19');
  await writeFile(join(workspacePath,'private.txt'),'other node data');
  const grant = {id:'upload-1',displayName:'库存.txt',sourceType:'file',mediaType:'text/plain',sizeBytes:2,
    sha256:hash('19'),path:'input/count.txt'};
  const task = envelope({taskInputs:[grant],input:{brief:'核对',referenceMaterials:['private.txt']}});
  const isolated: IsolatedTurn = async ({job}) => {
    expect(job.files.map(f=>[f.name,f.content])).toEqual([['库存.txt','19']]);
    expect(JSON.stringify(job)).not.toContain('secret-lease-token');
    expect(JSON.stringify(job)).not.toContain('other node data');
    expect(JSON.stringify(job)).not.toContain(workspacePath);
    return {kind:'finish',output:{delta:0},artifacts:[{name:'差异.txt',content:'无差异'}]};
  };
  const options = {packagePath,expectedDigest:packageDigest,envelope:task,trial:true,isolated};
  const result = await runEnvelope(options);
  expect(result).toMatchObject({status:'succeeded',artifacts:[{path:'outputs/差异.txt',sha256:hash('无差异')}]});
  expect(await readFile(join(workspacePath,'outputs','差异.txt'),'utf8')).toBe('无差异');
  await writeFile(join(workspacePath,'input','count.txt'),'20');
  await expect(runEnvelope(options)).rejects.toThrow();
});
it('preserves state across user and capability turns, and binds a resume to its node and sealed candidate', async () => {
  const capability = 'inventory.lookup';
  const {packageDigest} = await build({...config,capabilities:[capability]});
  const start = envelope({delegation:{capabilities:[capability],remainingCalls:2}});
  const isolated: IsolatedTurn = async ({job}) => {
    if (!job.reply) return {kind:'user',question:'哪一批？',state:{rows:[12]}};
    if (job.reply.kind === 'user') {
      expect(job.state).toEqual({rows:[12]});
      expect(job.reply.value).toEqual({answer:'第三批'});
      return {kind:'capability',capability,reason:'查询批次单位',input:{batch:3},state:{sum:12}};
    }
    expect(job.state).toEqual({sum:12});
    return {kind:'finish',output:{delta:12}};
  };
  const opts = {packagePath,expectedDigest:packageDigest,trial:true,isolated};
  const first = await runEnvelope({...opts,envelope:start});
  if (first.status !== 'needs_user_input') throw new Error('did not ask');
  const resumed = envelope({...start,instanceId:'lease-two',resume:{fromInteractionId:'i',checkpoint:first.checkpoint,
    answers:[{interactionId:'i',response:{answer:'第三批'}}]}});
  const second = await runEnvelope({...opts,envelope:resumed});
  if (second.status !== 'needs_capability') throw new Error('did not delegate');
  expect(second.request).toMatchObject({capability,input:{batch:3}});
  const returned = envelope({...start,instanceId:'lease-three',capabilityResume:{requestKey:second.request.requestKey,
    capability,checkpoint:second.checkpoint,result:{status:'succeeded',output:{unit:'箱'},evidence:[],artifacts:[],risks:[]}}});
  expect(await runEnvelope({...opts,envelope:returned})).toMatchObject({status:'succeeded',output:{delta:12}});
  await expect(runEnvelope({...opts,envelope:{...returned,taskNodeId:'other'}})).rejects.toThrow();
});
it('enforces selected resources and the task capability grant before issuing requests', async () => {
  const {packageDigest} = await build({...config,capabilities:['inventory.lookup']});
  const opts = {packagePath,expectedDigest:packageDigest,trial:true,envelope:envelope()};
  await expect(runEnvelope({...opts,isolated:async()=>({kind:'capability',capability:'inventory.lookup',reason:'required',input:{}})})).rejects.toThrow();
  await expect(runEnvelope({...opts,isolated:async()=>({kind:'mcp',id:'unselected',input:{}})})).rejects.toThrow();
  await expect(runEnvelope({...opts,isolated:async()=>({kind:'finish',output:{},artifacts:[{name:'../escape',content:'no'}]})})).rejects.toThrow();
});
it('enforces the published input and output field types in the normal runtime',async()=>{
  const {packageDigest}=await build();
  const opts={packagePath,expectedDigest:packageDigest,trial:false,isolated:async()=>({kind:'finish',output:{delta:'two'}})};
  await expect(runEnvelope({...opts,envelope:envelope({input:{brief:3}})})).rejects.toThrow(/\/brief.*字符串.*数/);
  await expect(runEnvelope({...opts,envelope:envelope()})).rejects.toThrow(/\/delta.*数.*字符串/);
});
it('identifies an invalid finish output at the SDK boundary in a fixed case and an ordinary task',async()=>{
  const {packageDigest}=await build();
  const options={packagePath,expectedDigest:packageDigest,workspacePath,isolated:async()=>({kind:'finish',output:[]})};
  const [report]=await runAssertions(options);
  expect(report).toMatchObject({passed:false,message:expect.stringMatching(/\/output.*对象.*数组/)});
  await expect(runEnvelope({...options,envelope:envelope(),trial:false})).rejects.toThrow(report.message);
});
it('retains verified child artifacts across a subsequent human clarification',async()=>{
  const cap='inventory.lookup';
  const {packageDigest}=await build({...config,capabilities:[cap]});
  const start=envelope({delegation:{capabilities:[cap],remainingCalls:2}});
  const opts={packagePath,expectedDigest:packageDigest,trial:true};
  const first=await runEnvelope({...opts,envelope:start,isolated:async()=>({kind:'capability',capability:cap,reason:'查库存',input:{}})});
  if (first.status!=='needs_capability') throw new Error('missing child call');
  await mkdir(join(workspacePath,'input','capabilities'),{recursive:true});
  await writeFile(join(workspacePath,'input','capabilities','stock.csv'),'stock,12');
  const child=envelope({...start,capabilityResume:{requestKey:first.request.requestKey,capability:cap,checkpoint:first.checkpoint,
    result:{status:'succeeded',output:{},evidence:[],risks:[],artifacts:[{path:'input/capabilities/stock.csv',sha256:hash('stock,12')}]}}});
  const paused=await runEnvelope({...opts,envelope:child,isolated:async()=>({kind:'user',question:'要按箱计算吗？'})});
  if (paused.status!=='needs_user_input') throw new Error('missing human clarification');
  const human=envelope({...start,resume:{checkpoint:paused.checkpoint,fromInteractionId:'i',answers:[{interactionId:'i',response:{answer:'是'}}]}});
  const completed=await runEnvelope({...opts,envelope:human,isolated:async({job})=>({kind:'finish',output:{delta:12,source:job.files.map(f=>f.content)}})});
  expect(completed).toMatchObject({status:'succeeded',output:{source:['stock,12']}});
});
it('clamps knowledge retrieval to both grants and rejects an explicit unselected dataset', async () => {
  const knowledge='knowledge.retrieve';
  const {packageDigest}=await build({...config,datasetIds:['east','west'],capabilities:[knowledge]});
  vi.stubEnv('MG_ASSEMBLY_DATASET_IDS','["east","outside"]');
  const opts={packagePath,expectedDigest:packageDigest,trial:true,envelope:envelope({delegation:{capabilities:[knowledge],remainingCalls:2}})};
  expect(await runEnvelope({...opts,isolated:async({job})=>{
    expect(job.resources.datasetIds).toEqual(['east']);
    return {kind:'capability',capability:knowledge,reason:'查数据',input:{query:'现库存'}};
  }})).toMatchObject({status:'needs_capability',request:{input:{query:'现库存',datasetIds:['east']}}});
  await expect(runEnvelope({...opts,isolated:async()=>({kind:'capability',capability:knowledge,reason:'查数据',input:{query:'现库存',datasetIds:['west']}})})).rejects.toThrow();
});
it('checks a selected MCP version at startup, emits the host-observed simulation receipt and never invents verification', async () => {
  const {packageDigest}=await build({...config,mcpTools:['publish@1']},fixture,
    {skills:[],mcpTools:[{id:'publish',version:'1',digest:hash('tool'),toolId:'installed.publisher',effect:'external_write',simulationToolId:'sim'}]});
  const events:unknown[]=[];
  let checked=false;
  const broker={
    async check(){checked=true;},
    async invoke(request:{token:string;requestKey:string;input:Record<string,unknown>}) {
      if (!checked || request.token!=='publish@1' || request.input.title!=='差异表') throw new Error('wrong broker routing');
      return {resource:request.token,provider:'sim',mode:'simulated' as const,effect:'external_write' as const,result:{receipt:'SIM-1'}};
    },
  };
  const isolated:IsolatedTurn=async({job})=>{
    if (!job.reply) return {kind:'mcp',id:'publish',input:{title:'差异表'},state:{reviewed:true}};
    expect(job.reply).toMatchObject({kind:'mcp',mode:'simulated',value:{receipt:'SIM-1'}});
    return {kind:'finish',output:{delta:2,assemblyVerification:{receipts:[{mode:'real'}]}}};
  };
  const opts={packagePath,expectedDigest:packageDigest,trial:true,broker,isolated,envelope:envelope()};
  expect(await runEnvelope({...opts,onEvent:(type,data)=>{events.push({type,...data});}}))
    .toMatchObject({status:'succeeded',output:{delta:2,assemblyVerification:{receipts:[{resource:'publish@1',mode:'simulated'}]}}});
  expect(events).toContainEqual(expect.objectContaining({type:'progress',stage:'assembly_tool',mode:'simulated'}));
  await expect(runEnvelope({...opts,broker:{...broker,async check(){throw new Error('revoked');}}})).rejects.toThrow('revoked');
});
it('identifies a mismatch in a specific sealed expectation and propagates cancellation', async () => {
  const {packageDigest}=await build();
  const opts={packagePath,expectedDigest:packageDigest,workspacePath,isolated:async({job}:Parameters<IsolatedTurn>[0])=>{
    const delta=Number(job.files[1].content)-Number(job.files[0].content);
    return {kind:'finish',output:{delta},artifacts:[{name:'delta.txt',content:String(delta)}]};
  }};
  const reports=await runAssertions(opts);
  expect(reports).toMatchObject([{required:true,passed:true},{required:false,passed:false}]);
  expect(reports[1].message).toContain('/output/delta');
  await expect(runAssertions({...opts,signal:AbortSignal.abort()})).rejects.toThrow();
});
it('reports why the business step returned no expected artifact',async()=>{
  const {packageDigest}=await build();
  const options={packagePath,expectedDigest:packageDigest,workspacePath};
  for (const [action,detail] of [
    [{kind:'fail',message:'第二行有未闭合的引号'},'第二行有未闭合的引号'],
    [{kind:'user',question:'两条记录使用哪个单位？'},'两条记录使用哪个单位？'],
    [{kind:'capability',capability:'reference.validate',reason:'核实记录',input:{}},'reference.validate'],
  ] as const) {
    const [report]=await runAssertions({...options,isolated:async()=>action});
    expect(report).toMatchObject({passed:false,required:true});
    expect(report.message).toContain(action.kind);
    expect(report.message).toContain(detail);
  }
});

describe.runIf(process.env.MG_ASSEMBLY_TEST_DOCKER === '1')('offline Docker execution', () => {
  it('executes generated files against sealed examples and reports the specific failing field', async () => {
    const {packageDigest} = await build();
    const reports = await runAssertions({packagePath,expectedDigest:packageDigest,workspacePath});
    expect(reports).toMatchObject([{name:'有库存差异',required:true,passed:true},{name:'反向规则诊断',required:false,passed:false}]);
    expect(reports[1].message).toContain('/output/delta');
    expect(reports[1].message).toContain('-2');
    const result = await runEnvelope({packagePath,expectedDigest:packageDigest,envelope:envelope(),trial:true});
    expect(result.status).toBe('needs_user_input');
  },60_000);
  it('runs as a non-root process with no external network, host workspace or task credentials',async()=>{
    const diagnostic=join(workspacePath,'host-only.txt');
    await writeFile(diagnostic,'host-only');
    const job={input:{diagnostic},files:[],state:null,reply:null,trial:true,resources:{skills:[],mcpTools:[],datasetIds:[],capabilities:[],catalog:[]}};
    const code=[
      'export function run(job){',
      ' const fs=process.getBuiltinModule("node:fs"), os=process.getBuiltinModule("node:os");',
      ' return {uid:process.getuid(),links:Object.keys(os.networkInterfaces()),hostFile:fs.existsSync(job.input.diagnostic),',
      ' dockerSocket:fs.existsSync("/var/run/docker.sock"),taskCredentials:!!process.env.MG_TASK_ENVELOPE_PATH,',
      ' unprivileged:/^NoNewPrivs:\\s+1$/m.test(fs.readFileSync("/proc/self/status","utf8"))};',
      '}',
    ].join('\n');
    expect(await dockerTurn({code,job,image:pinnedImage()}))
      .toEqual({uid:65534,links:['lo'],hostFile:false,dockerSocket:false,taskCredentials:false,unprivileged:true});
  },45_000);
  it('stops an isolated incomplete step when the operation is cancelled',async()=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),600);
    try {
      const job={input:{},files:[],state:null,reply:null,trial:true,resources:{skills:[],mcpTools:[],datasetIds:[],capabilities:[],catalog:[]}};
      await expect(dockerTurn({image:pinnedImage(),code:'export async function run(){await new Promise(r=>setTimeout(r,12000)); return {}}',job,signal:controller.signal})).rejects.toThrow();
    } finally {clearTimeout(timer);}
  },45_000);
  it('self-checks the exact snapshot and submits real trial and approved CLI results through the native lease callbacks',async()=>{
    const {packageDigest}=await build();
    const cli=[require.resolve('tsx/cli'),resolve(__dirname,'../../packages/assembled-agent/src/main.ts'),'--package',packagePath,'--digest',packageDigest];
    const run=promisify(execFile);
    const checked=await run(process.execPath,[...cli,'--self-check']);
    expect(JSON.parse(checked.stdout)).toMatchObject({ok:true,packageDigest});
    const messages:{path:string;data:Record<string,any>}[]=[];
    const server=createServer(async(req,res)=>{
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      messages.push({path:req.url??'',data:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      res.writeHead(204).end();
    });
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
    try {
      await mkdir(join(workspacePath,'input'));
      await writeFile(join(workspacePath,'input','older.txt'),'19');
      await writeFile(join(workspacePath,'input','newer.txt'),'17');
      const base='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/internal/v1/instances/lease-one/';
      const grants=[['older.txt','19'],['newer.txt','17']].map(([name,content])=>({
        id:name,displayName:name,sourceType:'upload',mediaType:'text/plain',sizeBytes:2,sha256:hash(content),path:'input/'+name,
      }));
      const task=envelope({taskInputs:grants,callback:{url:base+'events'},resultCallback:{url:base+'result'}});
      const taskPath=join(workspacePath,'native-envelope.json');
      await writeFile(taskPath,JSON.stringify(task));
      for (const trial of [true,false]) {
        messages.length=0;
        await run(process.execPath,trial?[...cli,'--trial']:cli,{env:{...process.env,MG_TASK_ENVELOPE_PATH:taskPath},timeout:60_000});
        expect(messages.find(m=>m.data.type==='started')?.data.payload).toMatchObject({trial,packageDigest});
        const delivered=messages.find(m=>m.path.endsWith('/result'))?.data;
        expect(delivered).toMatchObject({leaseToken:task.leaseToken,result:{status:'succeeded',output:{delta:-2},artifacts:[{path:'outputs/delta.txt',sha256:hash('-2')}]}});
        expect(JSON.parse(await readFile(join(workspacePath,'result.json'),'utf8'))).toEqual(delivered?.result);
      }
    } finally { await new Promise<void>((done,reject)=>server.close(err=>err?reject(err):done())); }
  },90_000);
});
