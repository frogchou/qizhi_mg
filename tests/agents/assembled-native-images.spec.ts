import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import { runAssertions, runEnvelope } from '../../packages/assembled-agent/src/index.js';
import { buildEnvironment, compatibleEnvironment, compile, readSnapshot, seal } from '../../packages/assembled-agent/src/package.js';
import { validateExamples } from '../../packages/assembled-agent/src/examples.js';
import { hash } from '../../packages/assembled-agent/src/files.js';
import type { Action, Job } from '../../packages/assembled-agent/src/sdk.js';
import type { AssemblyConfig, Example, GeneratedAgency, IsolatedTurn } from '../../packages/assembled-agent/src/types.js';
import type { runNativeImage } from '../../packages/codex-runtime/src/native-image-session.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwLZgNAAJOAVGmNGpQAAAAAElFTkSuQmCC', 'base64');
const pngDigest = '059423542f5c6b745c0703a3df82dcc67c66eeb9ab318604b675813a7352c75a';
const fixtureDigest = 'b73ed835e585939de0162a36f2a4406a486f048f3d3facd99ac7f3c802158db5';
const skill = 'codex.imagegen' as const;
const config: AssemblyConfig = {
  agentId:'image-studio',displayName:'图像制作',version:'1.0.0',capability:'studio.illustrate',
  description:'为当前委托生成底图。',workflow:'生成底图后按委托导出。',criteria:['返回可下载的 PNG'],
  skills:[],mcpTools:[],datasetIds:[],capabilities:[],nativeSkills:[skill],
};
const example: Example = {
  name:'交付原图',required:true,inputJson:'{"brief":"海滨清晨"}',files:[],
  replies:[{kind:'runtime',valueJson:JSON.stringify({skill})}],expect:[
    {path:'/runtimeArtifacts/0/name',operator:'equals',valueJson:'"底图.png"'},
    {path:'/artifacts/0',operator:'artifact',valueJson:JSON.stringify({format:'sha256',digest:fixtureDigest})},
  ],
};
const generated: GeneratedAgency = {
  source:'export function run(job) { return job.reply ? {kind:"finish",output:{},runtimeArtifacts:[{ref:job.reply.artifacts[0].ref,name:"底图.png"}]} : {kind:"runtime",skill:"codex.imagegen",prompt:job.input.brief}; }',
  inputFields:[],resultFields:[{name:'message',type:'string',description:'交付摘要'}],cases:[example],
};
let root:string, workspacePath:string, packagePath:string;
const provider=()=>vi.fn<typeof runNativeImage>(async input=>{
  await input.onEvent?.({stage:'generating',message:'正在生图',threadId:'thread-one',turnId:'turn-one',itemId:'image-item-one'});
  return {png,threadId:'thread-one',turnId:'turn-one',itemId:'image-item-one'};
});
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'sealed-native-'));
  workspacePath=join(root,'node');
  packagePath=join(root,'candidate');
  await mkdir(workspacePath);
  vi.stubEnv('MG_ASSEMBLY_IMAGE',process.env.MG_ASSEMBLY_IMAGE??'sha256:'+'4'.repeat(64));
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS',JSON.stringify([skill]));
});
afterEach(async()=>{
  vi.unstubAllEnvs();
  await rm(root,{recursive:true,force:true});
});
async function build(settings=config,cases=generated.cases) {
  const {packageDigest}=await seal(packagePath,settings,{skills:[],mcpTools:[]},{...generated,cases},compile(generated.source));
  const runner={run:async()=>({lastMessage:JSON.stringify({items:settings.criteria.map((_,index)=>({id:index+1,status:'met',reason:'测试审稿器已查看成图'}))})})};
  return {packagePath,expectedDigest:packageDigest,trial:true,envelope:envelope(),runner};
}
function envelope():TaskEnvelope {
  return {protocolVersion:'v1',taskId:'test-order',taskNodeId:'image-node',instanceId:'lease-a',attemptNumber:1,
    leaseToken:'a-host-only-lease-token-00001',workspacePath,taskRoot:root,input:{brief:'海滨清晨'},
    callback:{url:'http://127.0.0.1/internal/events'}};
}
function generate(job:Job):Action {
  if (!job.reply) return {kind:'runtime',skill,prompt:String(job.input.brief)};
  if (job.reply.kind!=='runtime') throw new Error('missing runtime reply');
  return {kind:'finish',output:{assemblyVerification:{runtimeArtifacts:['authored']}},runtimeArtifacts:[{ref:job.reply.artifacts[0].ref,name:'底图.png'}]};
}
const business:IsolatedTurn=async({job})=>generate(job);

it('reviews only rendered PNG bytes before returning the node result and retains the file on incomplete review',async()=>{
  const options=await build(),nativeImage=provider(),events:string[]=[];
  const runner={run:vi.fn(async(input:import('../../packages/codex-runtime/src/index.js').CodexRunInput)=>{
    expect(await readFile(input.imagePaths![0])).toEqual(png);
    expect(input.prompt).toContain('海滨清晨');
    return {lastMessage:'{"items":[]}'};
  })};
  const result=await runEnvelope({...options,nativeImage,runner,isolated:business,onEvent:(_,data)=>{if(data.runtimeStage)events.push(String(data.runtimeStage));}});
  expect(runner.run).toHaveBeenCalledTimes(1);
  expect(events.slice(-2)).toEqual(['reviewing','review_incomplete']);
  expect(result).toMatchObject({status:'succeeded',artifacts:[{sha256:pngDigest}],
    output:{assemblyVerification:{preDeliveryReview:{status:'unavailable',files:[{sha256:pngDigest}]}}}});
  await expect(readFile(runner.run.mock.calls[0][0].imagePaths![0])).rejects.toMatchObject({code:'ENOENT'});
});

it('asks the image reviewer to leave platform download checks to delivery while retaining visible defects',async()=>{
  const settings={...config,criteria:['通过下载入口取得正式归档的文件','所有题字清晰可辨']};
  const options=await build(settings);
  const result=await runEnvelope({...options,nativeImage:provider(),isolated:business,runner:{run:async({prompt,imagePaths})=>{
    expect(await readFile(imagePaths![0])).toEqual(png);
    expect(prompt.slice(0,prompt.lastIndexOf('\n'))).toMatch(/下载入口.{0,90}正式归档.{0,140}outside_image/);
    return {lastMessage:JSON.stringify({items:[{id:1,status:'outside_image',reason:'正式交付后由中台读取文件'},
      {id:2,status:'issue',reason:'成图中文字缺失'}]})};
  }}});
  expect(result).toMatchObject({status:'succeeded',output:{assemblyVerification:{preDeliveryReview:{status:'needs_review',items:[
    {id:1,status:'outside_image'},{id:2,status:'issue'}]}}}});
});

it('delivers verified bytes and matching host provenance on the normal result channel and reuses them on a new lease',async()=>{
  const options=await build(), nativeImage=provider(),events:Record<string,unknown>[]=[];
  const isolated:IsolatedTurn=async({job})=>{
    expect(job.resources.nativeSkills).toEqual([skill]);
    if(job.reply?.kind==='runtime'){
      expect(job.reply.artifacts).toEqual([{name:expect.stringMatching(/\.png$/),ref:expect.any(String),mediaType:'image/png',sha256:pngDigest}]);
      expect(JSON.stringify(job.reply)).not.toContain(workspacePath);
      expect(JSON.stringify(job.reply)).not.toContain(png.toString('base64'));
    }
    return generate(job);
  };
  const result=await runEnvelope({...options,isolated,nativeImage,onEvent:(_,data)=>{events.push(data);}});
  expect(result).toMatchObject({status:'succeeded',artifacts:[{path:'outputs/底图.png',sha256:pngDigest}]});
  if(result.status!=='succeeded') throw new Error('missing delivery');
  const verified=(result.output.assemblyVerification as {runtimeArtifacts: {
    source:{path:string;sha256:string};artifact:{path:string;sha256:string};
  }[]}).runtimeArtifacts;
  expect(verified).toMatchObject([{skill,threadId:'thread-one',turnId:'turn-one',itemId:'image-item-one',
    source:{sha256:pngDigest},artifact:result.artifacts[0]}]);
  expect(await readFile(join(workspacePath,verified[0].source.path))).toEqual(png);
  expect(await readFile(join(workspacePath,result.artifacts[0].path))).toEqual(png);
  expect(events).toContainEqual(expect.objectContaining({stage:'assembly_runtime',itemId:'image-item-one'}));
  const again=await runEnvelope({...options,envelope:{...options.envelope,instanceId:'lease-b',attemptNumber:2},isolated,nativeImage});
  expect(again).toMatchObject({status:'succeeded',output:{assemblyVerification:{runtimeArtifacts:verified}}});
  expect(nativeImage).toHaveBeenCalledTimes(1);
});

it('preserves the opaque reference across clarification and rechecks source bytes before exporting',async()=>{
  const options=await build(),nativeImage=provider();
  const isolated:IsolatedTurn=async({job})=>{
    if(job.reply?.kind==='runtime')return {kind:'user',question:'请确认交付',state:{chosen:job.reply.artifacts[0].ref}};
    if(job.reply?.kind==='user')return {kind:'finish',output:{},runtimeArtifacts:[{ref:(job.state as {chosen:string}).chosen,name:'确认.png'}]};
    return generate(job);
  };
  const waiting=await runEnvelope({...options,nativeImage,isolated});
  if(waiting.status!=='needs_user_input') throw new Error('did not wait for clarification');
  const resumed={...options,envelope:{...options.envelope,instanceId:'lease-b',resume:{checkpoint:waiting.checkpoint,fromInteractionId:'ok',
    answers:[{interactionId:'ok',response:{answer:'确认'}}]}},nativeImage,isolated};
  const result=await runEnvelope(resumed);
  if(result.status!=='succeeded') throw new Error('did not export restored source');
  expect(result.artifacts).toEqual([{path:'outputs/确认.png',sha256:pngDigest}]);
  const meta=result.output.assemblyVerification as {runtimeArtifacts:{source:{path:string}}[]};
  await writeFile(join(workspacePath,meta.runtimeArtifacts[0].source.path),Buffer.alloc(png.length));
  await expect(runEnvelope(resumed)).rejects.toThrow(/摘要|校验|完整/);
  expect(nativeImage).toHaveBeenCalledTimes(1);
});

it('requires a host-issued image reference even when the module claims success and supplies a plausible PNG',async()=>{
  const options=await build(),nativeImage=provider();
  const result=await runEnvelope({...options,nativeImage,isolated:async()=>({kind:'finish',output:{message:'生图完成',
    assemblyVerification:{runtimeArtifacts:[{skill,threadId:'pretend'}]}},artifacts:[{name:'example.png',content:png.toString('base64'),encoding:'base64'}]})});
  expect(result).toMatchObject({status:'failed',artifacts:[],output:{message:expect.stringMatching(/原生|生图/)}});
  expect(nativeImage).not.toHaveBeenCalled();
});

it('refuses images from another node or an authored filename in place of a reference',async()=>{
  const options=await build(),nativeImage=provider();
  let issued='';
  const first=await runEnvelope({...options,nativeImage,isolated:async({job})=>{
    if(job.reply?.kind==='runtime')issued=job.reply.artifacts[0].ref;
    return generate(job);
  }});
  expect(first.status).toBe('succeeded');
  for(const ref of [issued,'outputs/底图.png']){
    const request={...options,envelope:{...options.envelope,taskNodeId:'different-node'},nativeImage,
      isolated:async()=>({kind:'finish',output:{},runtimeArtifacts:[{ref,name:'未授权.png'}]})};
    await expect(runEnvelope(request)).rejects.toThrow(/引用|ref/);
  }
  expect(nativeImage).toHaveBeenCalledTimes(1);
});

it('exports a rendered PNG from a fresh ordinary execution with a verifiable link to its own source',async()=>{
  const options=await build(),nativeImage=provider();
  const trial=await runEnvelope({...options,isolated:business,nativeImage});
  if (trial.status!=='succeeded') throw new Error('missing trial source');
  const render={width:320,height:180};
  const result=await runEnvelope({...options,trial:false,nativeImage,isolated:async({job})=>{
    if (job.reply?.kind!=='runtime') return generate(job);
    return {kind:'finish',output:{},runtimeArtifacts:[{ref:job.reply.artifacts[0].ref,name:'宽屏.png',render}]};
  }});
  if (result.status!=='succeeded') throw new Error('missing ordinary delivery');
  const receipt=(result.output.assemblyVerification as {runtimeArtifacts:{ref:string;source:{path:string}}[]}).runtimeArtifacts[0];
  const trialRef=(trial.output.assemblyVerification as {runtimeArtifacts:{ref:string}[]}).runtimeArtifacts[0].ref;
  expect(receipt.ref).not.toBe(trialRef);
  expect(receipt).toMatchObject({source:{sha256:pngDigest},artifact:result.artifacts[0],render});
  expect(await readFile(join(workspacePath,receipt.source.path))).toEqual(png);
  const delivered=await readFile(join(workspacePath,result.artifacts[0].path));
  expect([delivered.readUInt32BE(16),delivered.readUInt32BE(20)]).toEqual([320,180]);
  expect(hash(delivered)).toBe(result.artifacts[0].sha256);
  expect(hash(delivered)).not.toBe(pngDigest);
  expect(nativeImage).toHaveBeenCalledTimes(2);
});

it.each([['sealed version',false,true],['node lease',true,false]] as const)('requires %s authority before sending a prompt',async(_,sealed,leased)=>{
  const options=await build({...config,nativeSkills:sealed?[skill]:[]}),nativeImage=provider();
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS',JSON.stringify(leased?[skill]:[]));
  const result=await runEnvelope({...options,nativeImage,isolated:business});
  expect(result).toMatchObject({status:'failed',output:{message:expect.stringMatching(/授权|选用/)}});
  expect(nativeImage).not.toHaveBeenCalled();
});

it('does not report provider unavailability as a delivered image',async()=>{
  const options=await build();
  const result=await runEnvelope({...options,isolated:business,nativeImage:async()=>{throw new Error('额度暂尽');}});
  expect(result).toMatchObject({status:'failed',output:{message:expect.stringContaining('额度暂尽')},artifacts:[]});
});

it('resumes after denied authority, deduplicates repeated requests and rejects a changed prompt in the same retry slot',async()=>{
  const options=await build(),nativeImage=provider();
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS','[]');
  expect((await runEnvelope({...options,nativeImage,isolated:business})).status).toBe('failed');
  vi.stubEnv('MG_ASSEMBLY_NATIVE_SKILLS',JSON.stringify([skill]));
  const twice:IsolatedTurn=async({job})=>{
    if (!job.reply || !job.state) return {kind:'runtime',skill,prompt:String(job.input.brief),state:job.reply?'complete':null};
    return generate(job);
  };
  expect((await runEnvelope({...options,nativeImage,isolated:twice})).status).toBe('succeeded');
  const changed=await runEnvelope({...options,nativeImage,isolated:async()=>({kind:'runtime',skill,prompt:'换一个方向'})});
  expect(changed).toMatchObject({status:'failed',output:{message:expect.stringMatching(/不同|核对/)}});
  expect(nativeImage).toHaveBeenCalledTimes(1);
});

it('requires one mandatory fixed case to check its own exported native file',async()=>{
  const authoredFile={...example,name:'只检查自带文件',expect:[{path:'/artifacts/0/name',operator:'equals' as const,valueJson:'"说明.txt"'}]};
  const skipped={...example,name:'只检查提问',replies:[],expect:[{path:'/question',operator:'equals' as const,valueJson:'"请补充说明"'}]};
  expect(()=>validateExamples({...generated,cases:[skipped]},[skill])).toThrow(/原生|生图/);
  const options=await build(config,[authoredFile,skipped]);
  const reports=await runAssertions({...options,workspacePath,isolated:async({job})=>{
    const action=generate(job);
    return action.kind==='finish'?{...action,artifacts:[{name:'说明.txt',content:'说明'}]}:action;
  }});
  expect(reports[0].passed).toBe(true);
  expect(reports).toContainEqual(expect.objectContaining({required:true,passed:false,message:expect.stringMatching(/原生.*(断言|校验|核验)/)}));
});

it('exercises the sealed fixture, requires its real reference, and reports its simulated provenance independently of the live adapter',async()=>{
  const cases=[example,{...example,name:'缺少原生交付',expect:[{path:'/output/message',operator:'equals' as const,valueJson:'"完成"'}]}];
  const options=await build(config,cases);
  expect(()=>validateExamples({...generated,cases:[example]})).not.toThrow();
  const [ok]=await runAssertions({...options,workspacePath,isolated:business});
  expect(ok).toMatchObject({passed:true,message:expect.stringMatching(/预设|模拟/)});
  const [bad,missing]=await runAssertions({...options,workspacePath,isolated:async({job})=>job.reply
    ? {kind:'finish',output:{message:'完成'}} : generate(job)});
  expect(bad.passed).toBe(false);
  expect(missing).toMatchObject({passed:false,message:expect.stringMatching(/原生|生图/)});
});

it('recognizes the complete pre-native SDK seal on matching compiler, worker and image',()=>{
  const env=buildEnvironment();
  const previous=['28656e8ac895697001c2e9496f42a8f99ce497c5d7b21cd4e424488763667e24','36ab5340ca8081d3a737ecb1366920aed2f12e2bfa98a12f41895071240f303c'];
  for(const digest of previous){
    const id=env.id.replace(/^assembly-sdk@1\.[^/]+/,'assembly-sdk@1.'+digest.slice(0,20));
    expect(compatibleEnvironment(id)).toBe(true);
    expect(compatibleEnvironment(id.replace(env.image,'sha256:'+hash('another image')))).toBe(false);
  }
});

it('executes a package sealed with the previous Linux SDK, compiler and worker through the standard snapshot loader',async()=>{
  const previousConfig={...config};delete previousConfig.nativeSkills;
  const source='export function run(job) { return {kind:"finish",output:{message:job.input.brief}}; }';
  const oldCase={...example,replies:[],expect:[{path:'/output/message',operator:'equals' as const,valueJson:'"海滨清晨"'}]};
  const {packageDigest}=await seal(packagePath,previousConfig,{skills:[],mcpTools:[]},{...generated,source,cases:[oldCase]},compile(source));
  const files=await readSnapshot(packagePath,packageDigest);
  const oldSdk=Buffer.from((await readFile(join(__dirname,'fixtures','assembled-sdk-before-native.txt'),'utf8')).replace(/\r\n/g,'\n'));
  const digest='28656e8ac895697001c2e9496f42a8f99ce497c5d7b21cd4e424488763667e24';
  expect(hash(oldSdk)).toBe(digest);
  const info=JSON.parse(files.get('build.json')!.toString('utf8'));
  info.sdk='1.'+digest.slice(0,20);
  info.worker='52dd42bb1fb40cc2d86e89613e80ac72fa11112e661720cd5e485d62b92d27fb';
  info.locks.sdkSha256=digest;
  info.id=['assembly-sdk@'+info.sdk,'typescript@5.9.3','node-image@'+info.image,'worker@'+info.worker,
    'compiler@3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675'].join('/');
  files.set('sdk.d.ts',oldSdk);
  files.set('build.json',Buffer.from(JSON.stringify(info,null,2)+'\n'));
  const sealHash=createHash('sha256');
  for(const [path,bytes] of [...files].sort(([left],[right])=>left<right?-1:1)){
    sealHash.update(JSON.stringify([path,bytes.length])+'\0').update(bytes);
    if (path==='sdk.d.ts'||path==='build.json') await writeFile(join(packagePath,path),bytes);
  }
  const expectedDigest=sealHash.digest('hex');
  await writeFile(join(packagePath,'seal.json'),JSON.stringify({packageDigest:expectedDigest}));
  const isolated:IsolatedTurn=async({job})=>{
    expect(job.resources.nativeSkills).toBeUndefined();
    return {kind:'finish',output:{message:job.input.brief}};
  };
  const result=await runEnvelope({packagePath,expectedDigest,trial:false,envelope:envelope(),
    ...(process.env.MG_ASSEMBLY_TEST_DOCKER==='1'?{}:{isolated})});
  expect(result).toMatchObject({status:'succeeded',output:{message:'海滨清晨'},artifacts:[]});
},60_000);
