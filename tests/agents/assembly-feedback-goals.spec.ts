import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { generateCandidate,runAssertions,type AssemblyConfig } from '../../packages/assembled-agent/src/index.js';
import { compile } from '../../packages/assembled-agent/src/package.js';
import type { PreviousCandidate } from '../../packages/assembled-agent/src/types.js';

const config:AssemblyConfig={agentId:'meeting-notes',displayName:'会议议题',version:'1.1.0',capability:'meeting.outline',
  description:'从当前会议材料提取议题。',workflow:'读取材料并按议题逐项整理。',criteria:['返回主题列表'],skills:[],mcpTools:[],datasetIds:[],capabilities:[]};
const rule='跳过独占一行的 Markdown 分隔线';
const secret='北渡分部甲客户周三的停电检修安排';
const privateExcerpt='松间闻晚笛，江面起秋潮';
const diagnosticOnly='南楼工单附件中记录的私有仓储点编号';
const protocolTerm='已核验附件的来源顺序';
const code=(logic:string)=>'export function run(job){const lines=job.input.brief.split("\\n");return {kind:"finish",output:{topics:'+logic+'}}}';
const clean='lines.filter(line=>!/^ {0,3}(?:(?:-\\s*){3,}|(?:\\*\\s*){3,}|(?:_\\s*){3,})$/.test(line))';
const fixed={name:'跨行结构中的非议题标记',required:true,inputJson:JSON.stringify({brief:'会前准备\n---\n***\n_ _ _\n复盘---行动'}),files:[],replies:[],
  expect:[{path:'/output/topics',operator:'equals',valueJson:'["会前准备","复盘---行动"]'}]};
const candidate=(logic=clean)=>({source:code(logic),inputFields:[],resultFields:[{name:'topics',type:'strings',description:'会议主题'}],cases:[fixed]});
const previous:PreviousCandidate={source:code('lines'),cases:JSON.stringify([{...fixed,name:'旧议题',inputJson:JSON.stringify({brief:'整理公开例会材料'})}]),assertions:[],
  findings:[diagnosticOnly],feedback:rule+'。收到的附件原文是「'+secret+'」。',inspection:[{label:'附件',input:secret+'。档案里记着'+privateExcerpt+'等原始摘录。上次界面列出'+protocolTerm+'以及记录人。'},
  {label:'该次验收记录',actual:{state:'tested',round:1,decision:'revise',acceptedFeedback:rule+'。收到的附件原文是「'+secret+'」。'}}]};
const passed={verdict:'pass',sourceQuote:clean,reason:'逐行过滤结构字符后返回议题。',counterexample:'换成另一组主题和水平线仍能提取两条议题。',repair:'',fixtureAdditions:[],
  objectiveChecks:[{index:0,sourceQuote:clean,caseName:fixed.name,assertionIndex:0,reason:'旧实现会把中间的线当作第三个议题。'}]};
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'assembly-feedback-'));vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'a'.repeat(64));});
afterEach(async()=>{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
const build=(respond:(prompt:string)=>unknown,extras:Partial<Parameters<typeof generateCandidate>[0]>={})=>generateCandidate({
  config,resources:{skills:[],mcpTools:[]},workspacePath:join(root,'model'),packagePath:join(root,'package'),
  runner:{async run(i){return {lastMessage:JSON.stringify(respond(i.prompt))};}},...extras});
it('passes the operator change to author and final review, preserves safe clauses and excludes actual client material and retry diagnostics',async()=>{
  const rawHint='内部代码诊断 zx-internal-888：追加资料会漏掉最后一行';
  let reviewed=false;
  const sealed=await build(p=>{
    if(p.startsWith('装配历史诊断')){
      expect(p).toContain(rawHint); expect(p).toContain(secret);
      return {reuseSource:true,guidance:'保留逐条提取。该次原句是「'+secret+'」。应沿用'+privateExcerpt+'来举例。旧报告为'+diagnosticOnly+'。内部编号 zx-internal-888。保留'+protocolTerm+'。保留可验证的输出格式。',objectives:[rule]};
    }
    expect(p).not.toContain(secret);expect(p).not.toContain('松间闻晚笛');expect(p).not.toContain('江面起秋潮');expect(p).not.toContain('zx-internal-888');expect(p).not.toContain(diagnosticOnly);
    expect(p).toContain(rule);
    if(p.startsWith('装配通用性审查')){reviewed=true;return passed;}
    expect(p).toContain('保留逐条提取');expect(p).toContain('保留可验证的输出格式');expect(p).toContain('保留'+protocolTerm);
    return candidate();
  },{previous:{...previous,repairHint:rawHint},optimizeFromTrial:true});
  expect(reviewed).toBe(true);
  const audit=JSON.parse(await readFile(join(root,'package','build.json'),'utf8')).generality.reviews.at(-1);
  expect(audit.objectiveChecks).toMatchObject([{index:0,caseName:fixed.name,assertionIndex:0,line:1}]);
  const opts={packagePath:join(root,'package'),expectedDigest:sealed.packageDigest,workspacePath:root};
  const execute=(program:string,brief:unknown)=>JSON.parse(JSON.stringify(runInNewContext(program.replace('export function run','function run')+'\nrun({input:{brief}})',{brief},{timeout:100})));
  expect(await runAssertions({...opts,isolated:async({job,code:program})=>{
    expect(program).toBe(compile(code(clean)));return execute(program,job.input.brief);
  }})).toMatchObject([{passed:true}]);
  expect(await runAssertions({...opts,isolated:async({job})=>execute(compile(code('lines')),job.input.brief)})).toMatchObject([{passed:false}]);
});
it('extracts a safe transferable goal again when the first diagnosis only repeats a private fixture',async()=>{
  let extracted=0;
  await build(p=>{
    if(p.startsWith('装配历史诊断'))return {reuseSource:false,guidance:secret,objectives:[secret]};
    if(p.startsWith('装配优化目标提炼')){extracted++;expect(p).toContain(secret);return {objectives:[rule]};}
    expect(p).toContain(rule);expect(p).not.toContain(secret);
    return p.startsWith('装配通用性审查')?passed:candidate();
  },{previous,optimizeFromTrial:true});
  expect(extracted).toBe(1);
});
it('rejects an optimization with no distinguishing required assertion even when a reviewer calls it a pass',async()=>{
  const old={...fixed,inputJson:'{"brief":"会前准备"}',expect:[{path:'/output/topics',operator:'equals',valueJson:'["会前准备"]'}]};
  await expect(build(p=>{
    if(p.startsWith('装配历史诊断'))return {reuseSource:true,guidance:rule,objectives:[rule]};
    if(p.startsWith('装配通用性审查'))return {...passed,sourceQuote:'topics:lines',objectiveChecks:[]};
    return {...candidate('lines'),cases:[old]};
  },{previous:{...previous,cases:JSON.stringify([old])},regressionCases:JSON.stringify([old]),optimizeFromTrial:true})).rejects.toThrow(/修正目标.*用例|区分.*用例/);
});
it('keeps independently grounded evidence from two required cases for one user objective',async()=>{
  const second={...fixed,name:'单独星号分隔行',inputJson:JSON.stringify({brief:'安排\n***\n总结'}),
    expect:[{path:'/output/topics',operator:'equals',valueJson:'["安排","总结"]'}]};
  await build(prompt=>{
    if(prompt.startsWith('装配历史诊断'))return {reuseSource:true,guidance:rule,objectives:[rule]};
    if(prompt.startsWith('装配通用性审查'))return {...passed,objectiveChecks:[...passed.objectiveChecks,
      {...passed.objectiveChecks[0],caseName:second.name,reason:'未修正时，第二种分隔行也会错误进入交付。'}]};
    return {...candidate(),cases:[fixed,second]};
  },{previous,optimizeFromTrial:true});
  const audit=JSON.parse(await readFile(join(root,'package','build.json'),'utf8')).generality;
  expect(audit.reviews.at(-1).objectiveChecks.map((c:{caseName:string})=>c.caseName)).toEqual([fixed.name,second.name]);
});
it('keeps reusable code and declarations for different local semantic repairs and stops on a repeated cause',async()=>{
  const variants=['lines.slice(0)','lines.map(line=>line.trim())',clean];let author=0,review=0;
  const history={reuseSource:true,guidance:rule,objectives:[rule]};
  const reject=(index:number,key:string)=>({...passed,verdict:'revise',blocker:{kind:'unmet_change',basis:'business_source',objectiveIndex:0},
    sourceQuote:variants[index],repairType:'local',issueKey:key,reason:'输入来源选择有待修正。',repair:'保留已有代码，补全当前输入的处理。',objectiveChecks:[]});
  await build(p=>{
    if(p.startsWith('装配历史诊断'))return history;
    if(p.startsWith('装配通用性审查')){const n=review++;return n<2?reject(n,['answer-source','attachment-source'][n]):passed;}
    if(author){expect(p).toContain(variants[author-1]);expect(p).toContain('resultFields');expect(p).not.toContain(fixed.name);}
    return candidate(variants[author++]);
  },{previous,optimizeFromTrial:true});
  expect([author,review]).toEqual([3,3]);
  let n=0;
  await expect(build(p=>p.startsWith('装配历史诊断')?history:p.startsWith('装配通用性审查')?reject(n-1,'same-source-problem'):candidate(variants[n++]),
    {previous,optimizeFromTrial:true,packagePath:join(root,'repeat')})).rejects.toThrow(/重复|再次/);
  expect(n).toBe(2);
});
it('records a host-only display concern while requiring evidence of the requested SDK output, and leaves acceptance to the trial',async()=>{
  let authors=0;
  const result=await build(p=>{
    if(p.startsWith('装配历史诊断'))return {reuseSource:true,guidance:rule,objectives:[rule]};
    if(p.startsWith('装配通用性审查'))return {...passed,verdict:'revise',sourceQuote:null,
      blocker:{kind:'unmet_change',basis:'external_or_hypothetical',objectiveIndex:0},reason:'桌面实际显示需要核对。',counterexample:'在桌面打开同一工单。',
      trialConcerns:[{sourceQuote:null,reason:secret+'。桌面实际显示需要核对。',verification:'从真实工单逐行核对桌面展示。'}]};
    authors++;return candidate();
  },{previous,optimizeFromTrial:true});
  expect(authors).toBe(1);
  const audit=JSON.parse(await readFile(join(root,'package','build.json'),'utf8')).generality;
  expect(audit.trialConcerns).toContainEqual({line:1,reason:'桌面实际显示需要核对。',verification:'从真实工单逐行核对桌面展示。'});
  expect(JSON.stringify(audit.trialConcerns)).not.toContain(secret);
  expect(audit.reviews.at(-1)).toMatchObject({verdict:'pass',objectiveChecks:[{index:0,caseName:fixed.name}]});
  expect(await runAssertions({packagePath:join(root,'package'),workspacePath:root,expectedDigest:result.packageDigest,
    isolated:async()=>({kind:'finish',output:{topics:['无关议题']}})})).toMatchObject([{passed:false}]);
});
it('treats a hypothetical model mistake outside any requested change as a trial concern',async()=>{
  let authors=0;
  await build(p=>{
    if(p.startsWith('装配通用性审查'))return {...passed,sourceQuote:clean,verdict:'revise',objectiveChecks:[],
      blocker:{kind:'unmet_change',basis:'business_source',objectiveIndex:0},reason:'假如后续模型答错，可能遗漏最新请求。',counterexample:'更换输入后在真实工单观察后续答复。'};
    authors++;return candidate();
  });
  expect(authors).toBe(1);
  const audit=JSON.parse(await readFile(join(root,'package','build.json'),'utf8')).generality;
  expect(audit.trialConcerns).toEqual([{line:1,reason:'假如后续模型答错，可能遗漏最新请求。',verification:'更换输入后在真实工单观察后续答复。'}]);
});
it('keeps a retry note about an external runtime from becoming a mandatory new change, and bounds advisory text',async()=>{
  let extracted=false;
  await build(p=>{
    if(p.startsWith('装配历史诊断'))return {reuseSource:true,guidance:'在真实宿主核对输出的实际表现。',objectives:[]};
    if(p.startsWith('装配优化目标提炼')){extracted=true;return {objectives:[],trialOnly:true};}
    if(p.startsWith('装配通用性审查'))return {...passed,objectiveChecks:[],blocker:null,trialConcerns:Array.from({length:14},(_,i)=>({
      sourceQuote:null,reason:'工单工况 '+i+' 的展示需要测试。',verification:'独立工单'.repeat(160)}))};
    return candidate();
  },{previous:{...previous,feedback:'',repairHint:'上次推测客户端会以另一套布局输出。'}});
  expect(extracted).toBe(true);
  const audit=JSON.parse(await readFile(join(root,'package','build.json'),'utf8')).generality;
  expect(audit.trialConcerns).toHaveLength(12);
  expect(audit.trialConcerns[0].verification).toHaveLength(500);
});
