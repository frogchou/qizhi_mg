import { NativeTaskArchiveError } from '../../packages/codex-runtime/src/native-task-types.js';
import { artifactPath, collectOutputs } from '../../packages/codex-runtime/src/native-task-store.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import { generateCandidate, proposeConfig, runAssertions, runEnvelope, type RunEnvelopeInput } from '../../packages/assembled-agent/src/index.js';
import { validateExamples } from '../../packages/assembled-agent/src/examples.js';
import { hash } from '../../packages/assembled-agent/src/files.js';
import { buildEnvironment, compatibleEnvironment, compile, seal } from '../../packages/assembled-agent/src/package.js';
import { decodePng } from '../../packages/codex-runtime/src/png.js';
import type { AssemblyConfig, AssemblyResources, GeneratedAgency, IsolatedTurn } from '../../packages/assembled-agent/src/types.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwLZgNAAJOAVGmNGpQAAAAAElFTkSuQmCC','base64');
const config:AssemblyConfig={agentId:'research-desk',displayName:'业务研究员',version:'2.0.0',capability:'research.deliver',
  description:'整理客户委托并核对资料',workflow:'阅读资料，按需访问已选资源并交付',criteria:['回答原始问题','可追溯的交付'],
  skills:[],mcpTools:[],datasetIds:[],capabilities:[],useRuntimeNative:true};
const candidate:GeneratedAgency={
  source:`export function run(job) {
    if (job.reply?.kind !== 'native') return {kind:'fail',message:'缺少真实回复'};
    return {kind:'finish',output:{answer:job.reply.text,assemblyVerification:{nativeSession:{threadId:'authored'}}},
      runtimeArtifacts:job.reply.artifacts.map(file=>({ref:file.ref,name:file.name}))};
  }`,
  inputFields:[],resultFields:[{name:'answer',type:'string',description:'业务答案'}],
  cases:[{name:'文字回答',required:true,inputJson:'{"brief":"客户要求是什么？"}',files:[],
    replies:[{kind:'native',valueJson:'{"text":"核对账期"}'}],expect:[{path:'/output/answer',operator:'equals',valueJson:'"核对账期"'}]}],
};
const isolate:IsolatedTurn=async({code,job})=>JSON.parse(JSON.stringify(
  runInNewContext(code.replace('export function run','function run')+'\nrun(job)',{job:structuredClone(job)},{timeout:200})));
const nativeResult=(text:string)=>({text,threadId:'thread-a',turnId:'turn-a',files:[]});
let root:string,workspacePath:string,packagePath:string;
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'native-assembly-task-'));workspacePath=join(root,'node');packagePath=join(root,'candidate');
  await mkdir(workspacePath);vi.stubEnv('MG_ASSEMBLY_IMAGE','sha256:'+'4'.repeat(64));
  vi.stubEnv('MG_ASSEMBLY_RUNTIME_NATIVE','1');vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS','[]');
});
afterEach(async()=>{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
async function build(settings=config,generated=candidate,resources:AssemblyResources={skills:[],mcpTools:[]}) {
  const {packageDigest}=await seal(packagePath,settings,resources,generated,compile(generated.source));
  const envelope:TaskEnvelope={protocolVersion:'v1',taskId:'order',taskNodeId:'node',instanceId:'lease-one',attemptNumber:1,
    workspacePath,taskRoot:root,leaseToken:'very-secret-host-only-lease-123',input:{brief:'请按原文核对这份资料'},
    callback:{url:'http://127.0.0.1/internal/v1/instances/lease-one/events'}};
  return {packagePath,expectedDigest:packageDigest,trial:true,envelope,isolated:isolate};
}

it('starts with the complete original commission and only the granted bytes, returns text evidence and reuses a completed turn across leases',async()=>{
  const opts=await build(),blob=Buffer.from([1,0,29]);
  opts.envelope.knowledgeTools=true;
  opts.envelope.originalGoal='请为客户编写月度汇总，保留各项明细';
  await mkdir(join(workspacePath,'input'));await writeFile(join(workspacePath,'input','items.bin'),blob);
  await writeFile(join(workspacePath,'input','private.txt'),'ungranted document');
  opts.envelope.taskInputs=[{id:'file-1',displayName:'附件.bin',sourceType:'upload',mediaType:'application/octet-stream',
    sizeBytes:blob.length,path:'input/items.bin',sha256:hash(blob)}];
  const nativeTask=vi.fn<NonNullable<RunEnvelopeInput['nativeTask']>>(async request=>{
    expect(request.tools?.map(t=>t.name)).toEqual(expect.arrayContaining(['knowledge_search','knowledge_document_read']));
    expect(request.prompt).toContain(opts.envelope.originalGoal);expect(request.prompt).toContain(opts.envelope.input.brief);expect(request.prompt).toContain(config.workflow);
    expect(request.prompt).toContain(config.criteria[1]);expect(request.prompt).toContain('附件.bin');
    expect(request.prompt).toContain('outputs/final/');
    expect(request.prompt).not.toMatch(/最终文件放入 outputs\/。|受保护标准输入|凭据引用解析接口/);
    expect(request.prompt).not.toContain('list_transaction_memory');
    expect(request.prompt).not.toContain(opts.envelope.leaseToken);expect(request.prompt).not.toContain(workspacePath);
    expect(request.files?.map(f=>f.bytes)).toEqual([blob]);expect(request.allowImage).toBe(false);
    return nativeResult('资料已核对');
  });
  const events:Record<string,unknown>[]=[];
  const result=await runEnvelope({...opts,nativeTask,onEvent:(_type,payload)=>{events.push(payload);}});
  expect(result).toMatchObject({status:'succeeded',artifacts:[],output:{answer:'资料已核对',assemblyVerification:{nativeSession:{
    threadId:'thread-a',turnId:'turn-a',textSha256:hash('资料已核对'),files:[]}}}});
  expect(events).toContainEqual(expect.objectContaining({stage:'assembly_runtime',runtime:'codex',mode:'native_session',runtimeStage:'verified',
    stageLabel:expect.any(String),threadId:'thread-a',turnId:'turn-a'}));
  const replay=await runEnvelope({...opts,envelope:{...opts.envelope,instanceId:'lease-two',attemptNumber:2},nativeTask});
  expect(replay).toMatchObject({status:'succeeded',output:{answer:'资料已核对'}});expect(nativeTask).toHaveBeenCalledTimes(1);
});

it.each([
  {label:'final directory',text:'交付已完成。',files:['final/汇总.csv','final/附件/测量.raw','scratch/临时草稿.txt'],expected:['汇总.csv','测量.raw']},
  {label:'source configuration',text:'交付已完成。',files:['final/.github/workflows/windows.yml','final/.gitignore'],expected:['windows.yml','.gitignore']},
  {label:'legacy link',text:'[下载清单](/work/outputs/汇总.csv)',files:['汇总.csv','临时草稿.txt'],expected:['汇总.csv']},
])('publishes verified files for a text-only package using the $label',async({text,files,expected})=>{
  const opts=await build(config,{...candidate,source:`export function run(job){
    return {kind:'finish',output:{answer:job.native.text},delivery:{version:1,items:[{kind:'text',body:job.native.text,format:'markdown'}]}};
  }`});
  const bytes=Buffer.from([0,9,255,1]);
  const nativeTask=vi.fn(async()=>({...nativeResult(text),files:files.map(name=>({name,mediaType:'application/octet-stream',bytes}))}));
  const result=await runEnvelope({...opts,nativeTask});
  if(result.status!=='succeeded')throw new Error(JSON.stringify(result));
  const paths=expected.map(name=>'outputs/'+name);
  expect(result.artifacts.map(file=>file.path)).toEqual(paths);
  expect(result.delivery?.items.filter(item=>item.kind==='file').map(item=>item.path)).toEqual(paths);
  for(const path of paths)expect(await readFile(join(workspacePath,path))).toEqual(bytes);
  expect(await runEnvelope({...opts,nativeTask})).toMatchObject({status:'succeeded',artifacts:result.artifacts});
  expect(nativeTask).toHaveBeenCalledTimes(1);
});

it('keeps scratch files out of final delivery even when a package echoes every native file reference',async()=>{
  const opts=await build(),bytes=Buffer.from('example');
  const nativeTask=async()=>({...nativeResult('已交付'),files:['final/报告.data','scratch/中间结果.txt'].map(name=>({name,mediaType:'application/octet-stream',bytes}))});
  expect(await runEnvelope({...opts,nativeTask})).toMatchObject({status:'succeeded',artifacts:[{path:'outputs/报告.data'}]});
});

it('exports ordinary files and a proven PNG by opaque reference and retains exact session and image provenance',async()=>{
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS','["codex.imagegen"]');
  const opts=await build(),csv=Buffer.from('账龄,笔数\n30,2');
  const nativeTask:NonNullable<RunEnvelopeInput['nativeTask']>=async request=>{
    expect(request.allowImage).toBe(true);
    return {...nativeResult('附表与底图'),files:[{name:'记录.csv',mediaType:'text/csv',bytes:csv},
      {name:'底图.png',mediaType:'image/png',bytes:png,nativeImage:{threadId:'thread-a',turnId:'turn-a',itemId:'image-item'}}]};
  };
  const runner={run:async()=>({lastMessage:JSON.stringify({items:config.criteria.map((_,i)=>({id:i+1,status:'met',reason:'核验成图'}))})})};
  const result=await runEnvelope({...opts,nativeTask,runner,isolated:async request=>{
    expect(JSON.stringify(request.job.reply)).not.toContain(png.toString('base64'));
    expect(JSON.stringify(request.job.reply)).not.toContain('checkpoints/');return isolate(request);
  }});
  if(result.status!=='succeeded') throw new Error(JSON.stringify(result));
  expect(result.artifacts).toEqual([{path:'outputs/记录.csv',sha256:hash(csv)},{path:'outputs/底图.png',sha256:hash(png)}]);
  expect(await readFile(join(workspacePath,result.artifacts[0].path))).toEqual(csv);
  expect(result.output.assemblyVerification).toMatchObject({nativeSession:{files:[
    {name:'记录.csv',mediaType:'text/csv',source:{sha256:hash(csv)},artifact:result.artifacts[0]},
    {name:'底图.png',itemId:'image-item',artifact:result.artifacts[1]}]},
    runtimeArtifacts:[{skill:'codex.imagegen',threadId:'thread-a',turnId:'turn-a',itemId:'image-item',source:{sha256:hash(png)},artifact:result.artifacts[1]}]});
  const proof=result.output.assemblyVerification as {nativeSession:{files:{source:{path:string}}[]}};
  await writeFile(join(workspacePath,proof.nativeSession.files[0].source.path),'changed');
  await expect(runEnvelope({...opts,nativeTask,runner})).resolves.toMatchObject({status:'failed',artifacts:[]});
});

it('renders the approved native image with the current job’s exact Kai caption while an ordinary PNG keeps its own provenance',async()=>{
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS','["codex.imagegen"]');
  const source=`export function run(job){
    const image=job.native.artifacts.find(f=>f.nativeImage),other=job.native.artifacts.find(f=>!f.nativeImage);
    return {kind:'finish',output:{answer:job.native.text},runtimeArtifacts:[
      {ref:image.ref,name:'题字.png',render:{width:640,height:360,caption:{text:job.input.brief,font:'kai',position:'left'}}},
      {ref:other.ref,name:'原始图表.png'}]};
  }`;
  const opts=await build(config,{...candidate,source});
  const result=await runEnvelope({...opts,nativeTask:async()=>({...nativeResult('图表和题字成品'),files:[
    {name:'subdir/chart.png',mediaType:'image/png',bytes:png},
    {name:'background.png',mediaType:'image/png',bytes:png,nativeImage:{threadId:'thread-a',turnId:'turn-a',itemId:'draw-1'}},
  ]}),runner:{run:async()=>({lastMessage:JSON.stringify({items:config.criteria.map((_,i)=>({id:i+1,status:'met',reason:'已查看'}))})})}});
  if(result.status!=='succeeded')throw new Error(JSON.stringify(result));
  const bytes=await readFile(join(workspacePath,result.artifacts[0].path)),{w,h}=decodePng(bytes);
  expect([w,h]).toEqual([640,360]);expect(bytes).not.toEqual(png);
  expect(result.output.assemblyVerification).toMatchObject({runtimeArtifacts:[{itemId:'draw-1',source:{sha256:hash(png)},artifact:{sha256:hash(bytes)},
    render:{caption:{text:opts.envelope.input.brief,font:'kai'}}}],nativeSession:{files:[{itemId:'draw-1'},{name:'原始图表.png'}]}});
});

it('keeps empty ordinary files and materializes long authorized filenames under safe virtual paths',async()=>{
  const opts=await build(),label='客户月度账单'.repeat(34)+'.txt',stored='明'.repeat(72)+'.txt';
  await mkdir(join(workspacePath,'input'));await writeFile(join(workspacePath,'input',stored),'明细');
  opts.envelope.taskInputs=[{id:'large-label',displayName:label,sourceType:'upload',mediaType:'text/plain',
    sizeBytes:6,path:'input/'+stored,sha256:hash('明细')}];
  const result=await runEnvelope({...opts,nativeTask:async req=>{
    expect(req.prompt).toContain(label);expect(Buffer.byteLength(req.files![0].path)).toBeLessThan(200);
    return {...nativeResult('未找到任何待办'),files:[{name:'空清单.txt',mediaType:'text/plain',bytes:Buffer.alloc(0)}]};
  }});
  expect(result).toMatchObject({status:'succeeded',artifacts:[{path:'outputs/空清单.txt',sha256:hash('')}]});
});

it('refuses a changed commission in a completed retry slot and never issues an ungranted image proof',async()=>{
  const opts=await build(),nativeTask=vi.fn(async()=>nativeResult('第一次的回复'));
  expect((await runEnvelope({...opts,nativeTask})).status).toBe('succeeded');
  expect(await runEnvelope({...opts,envelope:{...opts.envelope,input:{brief:'另一份委托'}},nativeTask})).toMatchObject({status:'failed',artifacts:[]});
  expect(nativeTask).toHaveBeenCalledTimes(1);
  const result=await runEnvelope({...opts,envelope:{...opts.envelope,taskNodeId:'another-node'},nativeTask:async()=>({...nativeResult('图'),
    files:[{name:'a.png',bytes:png,mediaType:'image/png',nativeImage:{threadId:'thread-a',turnId:'turn-a',itemId:'item'}}]})});
  expect(result).toMatchObject({status:'failed',artifacts:[]});
});

it('rejects a missing native grant before executing a provider or an authored shortcut',async()=>{
  const opts=await build();vi.stubEnv('MG_ASSEMBLY_RUNTIME_NATIVE','0');
  const never=async()=>{throw new Error('should not enter');};
  await expect(runEnvelope({...opts,nativeTask:never,isolated:never})).resolves.toMatchObject({
    status:'failed',output:{message:expect.stringMatching(/原生.*授权|授权.*原生/)}});
});

it('uses conventional model and program steps when explicitly turned off',async()=>{
  const source=`export function run(job) {return job.reply ? {kind:'finish',output:{answer:job.reply.text}} : {kind:'model',prompt:job.input.brief};}`;
  const opts=await build({...config,useRuntimeNative:false},{...candidate,source});
  const result=await runEnvelope({...opts,nativeTask:async()=>{throw new Error('unexpected native entry');},
    runner:{run:async()=>({lastMessage:'ordinary answer'})}});
  expect(result).toMatchObject({status:'succeeded',output:{answer:'ordinary answer'}});
  if(result.status==='succeeded') expect(result.output).not.toHaveProperty('assemblyVerification');
});

it('makes only selected MCP tools available with real broker receipts and stable write identities across retry',async()=>{
  const pin={id:'post-order',version:'2',effect:'external_write' as const,digest:hash('tool'),toolId:'provider.post',
    description:'保存当前订单',inputSchema:{type:'object',properties:{count:{type:'integer'}},required:['count']}};
  const opts=await build({...config,mcpTools:['post-order@2']},candidate,{skills:[],mcpTools:[pin]});
  const broker={check:async()=>{},invoke:vi.fn(async({token,input}:{token:string;input:Record<string,unknown>})=>{
    expect(input).toEqual({count:5});return {resource:token,effect:'external_write' as const,mode:'simulated' as const,result:{count:5}};
  })};
  const nativeTask:NonNullable<RunEnvelopeInput['nativeTask']>=async({tools=[],prompt})=>{
    expect(prompt).toContain('"resourcePreferences":{"skills":[],"mcpTools":[{"id":"post-order","version":"2"}]}');
    const tool=tools.find(t=>t.description.includes('保存当前订单'))!;expect(tool.inputSchema).toEqual(pin.inputSchema);
    const receipt=await tool.invoke({count:5},'call-one');expect(receipt).toMatchObject({mode:'simulated'});
    return nativeResult('已模拟保存');
  };
  const result=await runEnvelope({...opts,broker,nativeTask});
  expect(result).toMatchObject({status:'succeeded',output:{answer:'已模拟保存',assemblyVerification:{receipts:[
    {resource:'post-order@2',mode:'simulated',effect:'external_write'}]}}});
  const replay=await runEnvelope({...opts,broker,nativeTask});
  expect(replay).toMatchObject({status:'succeeded',output:result.status==='succeeded'?result.output:{}});
  expect(broker.invoke).toHaveBeenCalledTimes(1);
});

it('checkpoints native clarification and capability requests and passes their actual replies into the continuation',async()=>{
  const capability='stock.lookup';
  const opts=await build({...config,capabilities:[capability]});
  opts.envelope.delegation={capabilities:[capability],remainingCalls:2,catalog:[{capability,description:'库存查询',inputSchema:{type:'object',additionalProperties:true}}]};
  let calls=0;
  const nativeTask:NonNullable<RunEnvelopeInput['nativeTask']>=async request=>{
    const tools=request.tools??[];
    if(++calls===1){
      const ask=tools.find(t=>t.name==='ask_user')!;
      expect(await ask.invoke({question:'认证被拒绝。请通过中台绑定本单可读的受控密码文件或等效凭据，并提供其授权路径或使用方式。无需在回复中粘贴密码。'},'ask-binding')).toMatchObject({status:'unavailable',message:expect.stringContaining('普通答复')});
      expect(await ask.invoke({question:'哪家仓库？[核对清单](sandbox:/tmp/materials-ABC/outputs/final/清单.txt)'},'ask-1')).toMatchObject({status:'waiting'});
      return {...nativeResult('等待确认仓库'),files:[
        {name:'final/清单.txt',mediaType:'text/plain',bytes:Buffer.from('本轮可见')},
        {name:'cache/private.txt',mediaType:'text/plain',bytes:Buffer.from('草稿')},
      ]};
    }
    if(calls===2){
      expect(request.prompt).toContain('东库');
      const lookup=tools.find(t=>t.description.includes(capability))!;
      expect(await lookup.invoke({reason:'核对可用数',input:{warehouse:'东库'}},'lookup-1')).toMatchObject({status:'waiting'});
      return {...nativeResult('等待盘点'),turnId:'turn-b'};
    }
    expect(request.prompt).toContain('东库');expect(request.prompt).toContain('availableCount');expect(request.prompt).toContain('17');
    return {...nativeResult('库存17件'),turnId:'turn-c'};
  };
  const waiting=await runEnvelope({...opts,nativeTask});if(waiting.status!=='needs_user_input')throw new Error(JSON.stringify(waiting));
  expect(waiting.interaction.prompt).toContain('交付成果');
  expect(waiting.interaction.prompt).not.toContain('sandbox:');
  expect(waiting).toMatchObject({artifacts:[{path:'outputs/review-1/清单.txt',sha256:hash('本轮可见')}]});
  const replay=await runEnvelope({...opts,nativeTask});
  expect(replay).toMatchObject({status:'needs_user_input',checkpoint:waiting.checkpoint});expect(calls).toBe(1);
  const answered={...opts.envelope,instanceId:'lease-two',resume:{checkpoint:waiting.checkpoint,fromInteractionId:'reply-1',
    answers:[{interactionId:'reply-1',response:{answer:'东库'}}]}};
  const delegated=await runEnvelope({...opts,envelope:answered,nativeTask});
  if(delegated.status!=='needs_capability')throw new Error(JSON.stringify(delegated));
  expect(delegated.request).toMatchObject({capability,input:{warehouse:'东库'}});
  const completed={...opts.envelope,instanceId:'lease-three',capabilityResume:{checkpoint:delegated.checkpoint,capability,
    requestKey:delegated.request.requestKey,result:{status:'succeeded' as const,output:{availableCount:17},artifacts:[],evidence:[],risks:[]}}};
  const result=await runEnvelope({...opts,envelope:completed,nativeTask});
  expect(result).toMatchObject({status:'succeeded',output:{answer:'库存17件',assemblyVerification:{nativeSession:{turnId:'turn-c'}}}});
  await runEnvelope({...opts,envelope:completed,nativeTask});expect(calls).toBe(3);
});

it('restores a native file for a program-authored wait and fails a forged reference without delivering a file',async()=>{
  const source=`export function run(job){
    if (job.reply?.kind==='native') return {kind:'user',question:'是否交付文件？'};
    const ref=job.reply.value.answer==='是'?job.native.artifacts[0].ref:'not-issued';
    return {kind:'finish',output:{answer:job.native.text},runtimeArtifacts:[{name:'核对.txt',ref}]};
  }`;
  const opts=await build(config,{...candidate,source}),nativeTask=vi.fn(async()=>({...nativeResult('核对'),files:[
    {name:'清单.txt',mediaType:'text/plain',bytes:Buffer.from('核对完成')},
  ]}));
  const waiting=await runEnvelope({...opts,nativeTask});if(waiting.status!=='needs_user_input')throw new Error(JSON.stringify(waiting));
  const resume=(answer:string)=>({...opts,envelope:{...opts.envelope,resume:{checkpoint:waiting.checkpoint,fromInteractionId:'q',
    answers:[{interactionId:'q',response:{answer}}]}},nativeTask});
  expect(await runEnvelope(resume('是'))).toMatchObject({status:'succeeded',artifacts:[{path:'outputs/核对.txt',sha256:hash('核对完成')}]});
  await expect(runEnvelope(resume('否'))).rejects.toThrow(/引用/);expect(nativeTask).toHaveBeenCalledTimes(1);
});

it('runs required offline native-reply cases with text or verified files and rejects a case that ignores the completed work',async()=>{
  const fileCase={...candidate.cases[0],name:'交付表格',replies:[{kind:'native',valueJson:JSON.stringify({
    text:'附明细',files:[{name:'明细.csv',mediaType:'text/csv',content:'单位,数量\n包,2'}]})}],
    expect:[{path:'/artifacts/0',operator:'artifact' as const,valueJson:JSON.stringify({format:'text',contains:['包,2']})}]};
  const opts=await build(config,{...candidate,cases:[...candidate.cases,fileCase]});
  const reports=await runAssertions({...opts,workspacePath});
  expect(reports).toMatchObject([{passed:true},{passed:true}]);
  expect(()=>validateExamples({...candidate,cases:[{...candidate.cases[0],replies:[]}]},undefined,true)).toThrow(/原生/);
  expect((await runAssertions({...opts,workspacePath,isolated:async()=>({kind:'finish',output:{answer:'错误'}})})).some(x=>!x.passed)).toBe(true);
});

it('never accepts an authored verification receipt as an offline delivery assertion',async()=>{
  const test={...candidate.cases[0],expect:[{path:'/output/assemblyVerification/nativeSession/threadId',operator:'equals' as const,valueJson:'"authored"'}]};
  const opts=await build(config,{...candidate,resultFields:[{name:'assemblyVerification',type:'object',description:'自报'}],cases:[test]});
  expect((await runAssertions({...opts,workspacePath}))[0].passed).toBe(false);
});

it('requires an actual business result or deliverable before reporting a successful autonomous session',async()=>{
  const opts=await build();
  const result=await runEnvelope({...opts,nativeTask:async()=>nativeResult('实际的答复'),isolated:async()=>({
    kind:'finish',output:{assemblyVerification:{nativeSession:{text:'伪造的交付'}}}})});
  expect(result).toMatchObject({status:'failed',artifacts:[],output:{message:expect.stringMatching(/业务交付|业务结果/)}});
});

it('preserves an upgraded package’s protected work order and assertions while adapting an initial old model reply',async()=>{
  const oldCase={...candidate.cases[0],name:'旧版现金业务',inputJson:'{"brief":"冻结条目"}',replies:[{kind:'model',valueJson:'"冻结额度"'}],
    expect:[{path:'/output/answer',operator:'equals' as const,valueJson:'"冻结额度"'}]};
  const result=await generateCandidate({packagePath,workspacePath,config,regressionCases:JSON.stringify([oldCase]),
    resources:{skills:[],mcpTools:[]},isolated:isolate,runner:{run:async({prompt})=>({lastMessage:JSON.stringify(prompt.startsWith('装配通用性审查')?
      {verdict:'pass',sourceQuote:"if (job.reply?.kind !== 'native') return {kind:'fail',message:'缺少真实回复'};",
        reason:'依照实际交接内容返回文字',counterexample:'不同委托仍可原样获得本次正文',repair:'',fixtureAdditions:[]}:
      {...candidate,nativeInstructions:'依照当前输入给出完整正文。'})})}});
  expect(JSON.parse(await readFile(join(packagePath,'tests/cases.json'),'utf8'))[0]).toEqual(oldCase);
  expect(await runAssertions({packagePath,workspacePath,expectedDigest:result.packageDigest,isolated:isolate})).toMatchObject([{passed:true},{passed:true}]);
});

it('keeps the previously shipped native-image SDK environments executable',()=>{
  const env=buildEnvironment();
  for(const old of ['1be7f03d3db2f5fd722cd87cf218a10b0594f170cb0b9644b7023e2dc4f28e5c','81fcf16410d89e262bf3c0873cc4ac7be46c05a86506f7dd1a0030b2de033f70',
    'ed3e1c918ae6b32b1adee98a2c1c8791b4c1f7759aa03cf2420158700acbdf48','676dce6db180387e5f8e588800e673a90f9228b527c73ea2ae12775bf95d8e1d']){
    expect(compatibleEnvironment(env.id.replace(/^assembly-sdk@1\.[^/]+/,'assembly-sdk@1.'+old.slice(0,20)))).toBe(true);
  }
});

it('preserves the selected session mode when the drafting model suggests a different tool choice',async()=>{
  const suggestion={...config,useRuntimeNative:true,nativeSkills:['codex.imagegen']};
  const result=await proposeConfig({description:'核对',config:{...config,useRuntimeNative:false},workspacePath,
    runner:{run:async()=>({lastMessage:JSON.stringify({kind:'draft',config:suggestion,question:null})})}});
  expect(result).toMatchObject({kind:'draft',config:{useRuntimeNative:false}});
  if(result.kind==='draft')expect(result.config).not.toHaveProperty('nativeSkills');
});

it('seals the privately reviewed handoff and actually runs the generated text delivery before publishing the candidate',async()=>{
  const handoff='最终文字写完整的公开答复，若需附件则单独保存。';
  const author={...candidate,nativeInstructions:handoff};
  const result=await generateCandidate({packagePath,workspacePath,config,resources:{skills:[],mcpTools:[]},isolated:isolate,
    runner:{run:async({prompt})=>{
      if(prompt.startsWith('装配通用性审查')){
        expect(prompt).toContain(handoff);
        return {lastMessage:JSON.stringify({verdict:'pass',sourceQuote:"if (job.reply?.kind !== 'native') return {kind:'fail',message:'缺少真实回复'};",
          reason:'从当前回复交付实际内容',counterexample:'能处理另一份不同委托',repair:'',fixtureAdditions:[]})};
      }
      return {lastMessage:JSON.stringify(author)};
    }}});
  expect(JSON.parse(await readFile(join(packagePath,'build.json'),'utf8')).nativeInstructions).toBe(handoff);
  const env:TaskEnvelope={protocolVersion:'v1',taskId:'case',taskNodeId:'node',instanceId:'instance',attemptNumber:1,workspacePath,
    leaseToken:'host-only-secret-token',callback:{url:'http://example.invalid'},input:{brief:'办公室需求'}};
  const outcome=await runEnvelope({packagePath,expectedDigest:result.packageDigest,envelope:env,trial:true,isolated:isolate,nativeTask:async req=>{
    expect(req.prompt).toContain(handoff);return nativeResult('预约会议室');
  }});
  expect(outcome).toMatchObject({status:'succeeded',output:{answer:'预约会议室'}});
});

it('privately diagnoses an old native handoff and accepts a reviewed change to the handoff with the same delivery code',async()=>{
  const old='历史交接约定：给每份答复附一句固定的流水账。',
    revised='按照当前业务风险说明结论及所依据的材料。',objective='依照本次风险写出结论的依据';
  const test={...candidate.cases[0],name:'附上证据的风险说明',replies:[{kind:'native',valueJson:'{"text":"风险依据来自本期账龄"}'}],
    expect:[{path:'/output/answer',operator:'contains' as const,valueJson:'"本期账龄"'}]};
  const opts={packagePath,workspacePath,config,resources:{skills:[],mcpTools:[]},isolated:isolate,optimizeFromTrial:true,
    previous:{source:candidate.source,nativeInstructions:old,cases:JSON.stringify(candidate.cases),assertions:[],findings:[],feedback:objective}};
  const sealed=await generateCandidate({...opts,runner:{run:async({prompt})=>{
    if(prompt.startsWith('装配历史诊断')){
      expect(prompt).toContain(old);
      return {lastMessage:JSON.stringify({reuseSource:true,guidance:'交付应给出本次依据。',objectives:[objective]})};
    }
    expect(prompt).not.toContain(old);
    if(prompt.startsWith('装配通用性审查')){
      expect(prompt).toContain(revised);
      const quote='return {kind:\'finish\',output:{answer:job.reply.text,assemblyVerification:{nativeSession:{threadId:\'authored\'}}},';
      return {lastMessage:JSON.stringify({verdict:'pass',sourceQuote:quote,reason:'由会话按新交接说明获取依据，交回本次真实正文。',
        counterexample:'另一工单将收到其本身的风险信息。',repair:'',fixtureAdditions:[],
        objectiveChecks:[{index:0,sourceQuote:quote,caseName:test.name,assertionIndex:0,reason:'原交接说明没有要求随风险结论交付依据。'}]})};
    }
    return {lastMessage:JSON.stringify({...candidate,nativeInstructions:revised,cases:[test]})};
  }}});
  expect(sealed.packageDigest).toMatch(/^[a-f0-9]{64}$/);
});
it('collects source configurations and reports the exact invalid output path',async()=>{
  const outputs=join(workspacePath,'outputs');
  await mkdir(join(outputs,'.github','workflows'),{recursive:true});
  await writeFile(join(outputs,'.github','workflows','windows.yml'),'name: Windows');
  expect((await collectOutputs(workspacePath,root,'thread','turn',[],0)).outputNames).toEqual(['.github/workflows/windows.yml']);
  await mkdir(join(outputs,'.git'));
  await expect(collectOutputs(workspacePath,root,'thread','turn',[],0)).rejects.toThrow('outputs/.git');
  for (const path of ['../outside','bad//path','a/CON','a/.native-task-receipt.json']) expect(()=>artifactPath(path)).toThrow();
});

it('preserves the completed business reply on output collection failure',async()=>{
  const opts=await build();
  const result=await runEnvelope({...opts,nativeTask:async()=>{throw new NativeTaskArchiveError('outputs/.git 无效。','发布回执 https://example.org/release');}});
  expect(result).toMatchObject({status:'failed',artifacts:[],output:{failureStage:'artifact_archive',message:expect.stringContaining('outputs/.git'),completedText:'发布回执 https://example.org/release'}});
});
