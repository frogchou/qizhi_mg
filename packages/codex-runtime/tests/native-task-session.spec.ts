import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectNativeHandoff, selectNativeFinish } from '../../assembled-agent/src/native-handoff.js';
import { sha256 } from '../src/native-image-store.js';
import { probeNativeTask, runNativeTask, type NativeTaskEvent, type NativeTaskTool } from '../src/native-task-session.js';

let root:string, workspacePath:string, accountDirectory:string, mode:string;
// Only substitute the provider executable. The real launcher chooses the child's cwd, arguments and environment.
vi.mock('../src/index.js', async original => ({
  ...await original<typeof import('../src/index.js')>(),
  codexCommand:() => ({command:process.execPath,args:[resolve(__dirname,'native-task-fixture.cjs'),root,mode]}),
}));
const history = async () => (await readFile(join(root,'wire.jsonl'),'utf8')).trim().split('\n').map(l => JSON.parse(l));
const tool = (invoke = vi.fn(async (_args:Record<string,unknown>, _id:string) => ({reply:'yes'}))):NativeTaskTool => ({
  name:'lookup',description:'Search the granted archive.',inputSchema:{type:'object',additionalProperties:false,properties:{topic:{type:'string'}},required:['topic']},invoke});
const prompt = '根据资料自行完成本次任务。';
// Keep the real JSON-lines timeout behavior but make its 30-second deadline practical in tests.
function shortenRpcTimeout(){
  const real=globalThis.setTimeout;
  return vi.spyOn(globalThis,'setTimeout').mockImplementation(((callback: (...args:any[])=>void,delay?:number,...args:any[])=>
    real(callback,delay===30_000?500:delay,...args)) as typeof setTimeout);
}
beforeEach(async () => {
  root=await mkdtemp(join(tmpdir(),'mg-native-task-test-'));
  workspacePath=join(root,'slot'); accountDirectory=join(root,'worker home'); mode='text';
  await mkdir(accountDirectory); await mkdir(join(root,'custom codex'));
  vi.stubEnv('HOME',accountDirectory); vi.stubEnv('USERPROFILE',accountDirectory);
  vi.stubEnv('CODEX_HOME',join(root,'custom codex')); vi.stubEnv('TEST_NATIVE_USER_SETTING','user-defined');
  vi.stubEnv('MG_NATIVE_CODEX_VENDOR',undefined); vi.stubEnv('MG_NODE_LOGIN_ENV_OVERRIDES','{}');
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:60}); });

describe('native task session', () => {
  it('reports a classified account rejection without exposing the provider message or submitting work',async()=>{
    mode='account-http-401';
    const result=await probeNativeTask({workspacePath});
    expect(result.available).toBe(false);
    expect(result.reason).toContain('HTTP 401');
    expect(result.reason).not.toContain('fixture-private-detail');
    const methods=(await history()).map(row=>row.method);
    expect(methods.filter(m=>m==='account/read')).toHaveLength(1);
    expect(methods).not.toContain('turn/start');
  });

  it('recovers from a timeout explicitly returned by the account provider before business submission',async()=>{
    mode='account-server-timeout-once';
    expect((await probeNativeTask({workspacePath})).available).toBe(true);
    const methods=(await history()).map(row=>row.method);
    expect(methods.filter(m=>m==='account/read')).toHaveLength(2);
    expect(methods).not.toContain('turn/start');
  });
  it.each(['temporary-input','correct-input'])('hands a validated path to a script exactly once: %s',async scenario=>{
    mode=scenario;
    const content='print("fixture")\n';
    const script={path:'scripts/report.py',content,sha256:sha256(content)};
    const events:NativeTaskEvent[]=[];
    const result=await runNativeTask({workspacePath,prompt,packageScripts:[script],onEvent:e=>{events.push(e);}});
    expect(result.text).toBe('临时输入已交给脚本。');
    const log=await history();
    const tools=log.find(r=>r.method==='thread/start').params.dynamicTools[0].tools;
    expect(tools.map((t:{name:string})=>t.name)).toEqual(expect.arrayContaining(['create_temporary_input_file','run_package_script']));
    const start=log.find(r=>r.method==='thread/start').params;
    expect(start.ephemeral).toBe(true);
    expect(start.developerInstructions).toContain('脚本支持的命令行参数');
    expect(start.developerInstructions).toContain('交付');
    expect(start.developerInstructions).toContain('逐项核对 originalGoal');
    expect(start.developerInstructions).toContain('不代替其他节点');
    expect(JSON.stringify(tools)).not.toContain('不要把敏感内容写入命令参数');
    expect(start.developerInstructions).toContain('JSON.parse');
    expect(start.developerInstructions).toContain('invalid_arguments');
    expect(tools.find((t:{name:string})=>t.name==='create_temporary_input_file').description).toContain('path');
    expect(log.filter(r=>r.method==='command/exec')).toHaveLength(1);
    if(mode==='correct-input'){
      expect(log.some(r=>r.response===202&&!r.success)).toBe(true);
      expect(events.some(e=>e.message.includes('/args/1')&&e.message.includes('字符串'))).toBe(true);
    }
    expect(log.some(r=>r.response===201&&r.success)).toBe(true);
    expect(JSON.stringify(events)).not.toContain('fixture-only-secret');
    expect(await readdir(workspacePath)).not.toContainEqual(expect.stringMatching(/^materials-/));
  });
  it('restarts an unsubmitted session after an account-read timeout and executes the request once',async()=>{
    const timers=shortenRpcTimeout(); mode='account-timeout-once';
    try{
      const events:NativeTaskEvent[]=[];
      const result=await runNativeTask({workspacePath,prompt,onEvent:e=>{events.push(e);}})
        .then(value=>({kind:'success',value}),error=>({kind:'error',message:error.message}));
      expect(result.kind).toBe('success');
      const methods=(await history()).map(r=>r.method);
      expect(methods.filter(m=>m==='account/read')).toHaveLength(2);
      expect(methods.filter(m=>m==='turn/start')).toHaveLength(1);
      expect(events.some(e=>e.stage==='initialization_retry')).toBe(true);
    }finally{timers.mockRestore();}
  },10_000);
  it('retries transient account-read timeouts in the readiness probe without starting a turn',async()=>{
    const timers=shortenRpcTimeout(); mode='account-timeout-once';
    try{
      expect(await probeNativeTask({workspacePath})).toEqual({available:true});
      const methods=(await history()).map(r=>r.method);
      expect(methods.filter(m=>m==='account/read')).toHaveLength(2);
      expect(methods).not.toContain('turn/start');
    }finally{timers.mockRestore();}
  },10_000);
  it('stops after three startup timeouts without submitting any business turn',async()=>{
    const timers=shortenRpcTimeout(); mode='account-timeout-always';
    try{
      const error=await runNativeTask({workspacePath,prompt}).catch(e=>e);
      expect(error).toMatchObject({retrySafe:true,message:expect.stringContaining('已自动重试')});
      const methods=(await history()).map(r=>r.method);
      expect(methods.filter(m=>m==='account/read')).toHaveLength(3);
      expect(methods).not.toContain('turn/start');
    }finally{timers.mockRestore();}
  },10_000);
  it('never replays a turn after its submission acknowledgement times out',async()=>{
    const timers=shortenRpcTimeout(); mode='turn-timeout';
    try{
      const events:NativeTaskEvent[]=[];
      await expect(runNativeTask({workspacePath,prompt,onEvent:e=>{events.push(e);}})).rejects.toMatchObject({retrySafe:false});
      expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
      expect(events.some(e=>e.stage==='initialization_retry')).toBe(false);
    }finally{timers.mockRestore();}
  },10_000);
  it('stops initialization retries when the operator cancels',async()=>{
    const timers=shortenRpcTimeout(),cancel=new AbortController(); mode='account-timeout-always';
    try{
      await expect(runNativeTask({workspacePath,prompt,signal:cancel.signal,onEvent:e=>{
        if(e.stage==='initialization_retry')cancel.abort();
      }})).rejects.toBeDefined();
      expect(cancel.signal.aborted).toBe(true);
      const methods=(await history()).map(r=>r.method);
      expect(methods.filter(m=>m==='account/read')).toHaveLength(1);
      expect(methods).not.toContain('turn/start');
    }finally{timers.mockRestore();}
  },10_000);
  it('probes the existing account from its login environment without starting a turn',async () => {
    expect(await probeNativeTask({workspacePath})).toEqual({available:true});
    const log=await history();
    const methods=log.map(r=>r.method);
    expect(methods).toContain('account/read');
    expect(methods).not.toContain('account/login/start'); expect(methods).not.toContain('command/exec');
    expect(methods).not.toContain('thread/start'); expect(methods).not.toContain('turn/start');
    expect(log.find(r=>r.launch)?.launch).toMatchObject({cwd:accountDirectory,home:accountDirectory,
      codexHome:join(root,'custom codex'),setting:'user-defined'});
  });
  it.each(['api-key','custom-provider'])('honors %s configuration and user skills with legacy isolation selectors still installed',async scenario => {
    vi.stubEnv('MG_NATIVE_TASK_LAUNCHER','systemd'); vi.stubEnv('MG_NATIVE_BWRAP','system');
    vi.stubEnv('MG_NATIVE_NETWORK_MODE','proxy');
    mode=scenario;
    expect((await runNativeTask({workspacePath,prompt})).text).toBe('完成任务。');
    const log=await history(), thread=log.find(r=>r.method==='thread/start').params;
    expect(thread.cwd).toBe(thread.runtimeWorkspaceRoots[0]);
    expect(thread).toMatchObject({approvalPolicy:'never',sandbox:'danger-full-access'});
    expect(log.find(r=>r.launch)?.launch.args).not.toContain('default_permissions="middleground-task"');
    expect(log.map(r=>r.method)).not.toContain('account/login/start');
  });
  it('reports a missing required login before submission and accepts a retry after sign-in',async () => {
    mode='signed-out';
    await expect(runNativeTask({workspacePath,prompt})).rejects.toMatchObject({retrySafe:true});
    mode='text'; expect((await runNativeTask({workspacePath,prompt})).text).toBe('完成任务。');
    expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
  });
  it.each(['text','early'])('returns the final text, including %s events, with automatic skill selection',async scenario => {
    mode=scenario;
    vi.stubEnv('MG_NATIVE_WEB_SEARCH','live');
    const events:NativeTaskEvent[]=[];
    const input={workspacePath,prompt,allowImage:false,skills:[{id:'editorial',version:'1.0',content:'# 编辑\n按原文核对资料。'}],
      files:[{path:'附件/资料.txt',bytes:Buffer.from('本次材料')}],onEvent:(e:NativeTaskEvent)=>{events.push(e);}};
    const first=await runNativeTask(input);
    expect(first).toEqual({text:'完成任务。',files:[],threadId:'thread-actual',turnId:'turn-actual'});
    const log=await history();
    const thread=log.find(r=>r.method==='thread/start')?.params;
    const work=thread.runtimeWorkspaceRoots.find((p:string)=>p!==accountDirectory);
    expect(thread).toMatchObject({cwd:work,dynamicTools:[]});
    expect(thread.developerInstructions).toContain(JSON.stringify(work));
    expect(thread.developerInstructions).toContain('outputs/final/');
    expect(log.find(r=>r.method==='turn/start')?.params.input).toEqual([{type:'text',text:prompt,text_elements:[]}]);
    expect(log.find(r=>r.method==='skills/extraRoots/set').params.extraRoots).toEqual([join(work,'.agents','skills')]);
    expect(events.find(e=>e.stage==='ready')).toBeDefined();
    expect(JSON.stringify(events)).not.toMatch(/fixture-access-token|本次材料|其他轮次/);
    mode='signed-out';
    expect(await runNativeTask(input)).toEqual(first);
    expect((await history()).length).toBe(log.length);
    await expect(runNativeTask({...input,files:[{path:'附件/资料.txt',bytes:Buffer.from('不同材料')}]})).rejects.toMatchObject({retrySafe:false});
  });
  it('returns ordinary artifacts and records arbitrary native item types without an image receipt',async () => {
    mode='files';
    const events:NativeTaskEvent[]=[];
    const result=await runNativeTask({workspacePath,prompt,onEvent:e=>{events.push(e);}});
    expect(result.files.map(f=>[f.name,f.mediaType,!!f.nativeImage])).toEqual([['plot.png','image/png',false],['result.md','text/markdown',false]]);
    expect(result.files[1].bytes.toString()).toBe('# 文件\n');
    expect(events).toContainEqual(expect.objectContaining({stage:'item_started',tool:'commandExecution',itemId:'shell-id',threadId:'thread-actual',turnId:'turn-actual'}));
    expect(events.filter(e=>e.stage==='item_completed').map(e=>e.tool)).toEqual(expect.arrayContaining(['webSearch','fileChange','futureNativeTool','commandExecution']));
    expect(JSON.stringify(events)).not.toMatch(/private-search|private-command|private-terminal-output/);
    expect(await runNativeTask({workspacePath,prompt})).toEqual(result);
  });
  it('verifies multiple actual provider PNGs and preserves their individual typed receipts',async () => {
    mode='images';
    const result=await runNativeTask({workspacePath,prompt});
    expect(result.files.filter(f=>f.nativeImage).map(f=>f.nativeImage?.itemId)).toEqual(['image-a','image-b']);
    expect(result.files.find(f=>f.name==='plot.png')?.nativeImage).toEqual({threadId:'thread-actual',turnId:'turn-actual',itemId:'image-a',
      sourcePathSha256:sha256(join(root,'custom codex','generated_images','thread-actual','image-a.png'))});
    expect(await runNativeTask({workspacePath,prompt})).toEqual(result);
    await writeFile(join(workspacePath,'.native-task-output-0'),'damaged');
    await expect(runNativeTask({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
  });
  it.each(['absolute-links','absolute-declarations'])('archives only verified output paths from %s',async scenario => {
    mode=scenario;
    const result=await runNativeTask({workspacePath,prompt});
    const work=(await history()).find(r=>r.method==='thread/start').params.cwd;
    const path=join(work,'outputs','报告 (1).csv'), missing=join(work,'outputs','missing.csv');
    const links='[下载](outputs/'+encodeURIComponent('报告')+'%20%281%29.csv) [其他]('+missing+')';
    expect(result.files.find(f=>f.name==='报告 (1).csv')?.bytes.toString()).toBe('data');
    const artifacts=result.files.map((f,i)=>({ref:'ref-'+i,name:f.name.split('/').at(-1)!,sourceName:f.name,sha256:sha256(f.bytes),mediaType:f.mediaType}));
    if (scenario==='absolute-links') {
      expect(result.text).toBe(links+'\n原文 '+path);
      const finish=selectNativeFinish({kind:'finish',output:{}},undefined,true,{kind:'native',text:result.text,artifacts});
      expect(finish.runtimeArtifacts?.map(f=>f.name)).toEqual(['报告 (1).csv']);
    } else {
      expect(JSON.parse(result.text)).toEqual({deliverables:[{name:'outputs/报告 (1).csv',inspection:'outputs/checks/meta.json'}],
        review:links,fields:{quote:path,unrelated:join(work,'inputs','报告 (1).csv')}});
      const handoff=await inspectNativeHandoff(result.text,artifacts,artifacts,async f=>result.files.find(file=>file.name===f.sourceName)!.bytes);
      expect(handoff?.issue).toBeUndefined();
      expect(handoff?.files.map(f=>[f.name,f.inspection?.name])).toEqual([['报告 (1).csv','meta.json']]);
    }
    expect(await runNativeTask({workspacePath,prompt})).toEqual(result);
  });
  it('isolates image receipts by thread for simultaneous orders in one real account home',async () => {
    mode='parallel-images';
    const [a,b]=await Promise.all([workspacePath,join(root,'second order')].map(slot=>runNativeTask({workspacePath:slot,prompt})));
    expect(a.threadId).not.toBe(b.threadId);
    for (const order of [a,b]) {
      const images=order.files.flatMap(f=>f.nativeImage?[f.nativeImage]:[]);
      expect(images).toHaveLength(2);
      expect(images.every(img=>img.threadId===order.threadId)).toBe(true);
      expect(await readdir(join(root,'custom codex','generated_images',order.threadId))).toEqual(['image-a.png','image-b.png']);
    }
  });
  it.each(['tool','duplicate'])('sends only the selected tool and runs a stable callback once for %s',async scenario => {
    mode=scenario;
    const invoke=vi.fn(async (_args:Record<string,unknown>, _id:string) => ({reply:'yes'}));
    const input={workspacePath,prompt,tools:[tool(invoke)]};
    const result=await runNativeTask(input);
    expect(result.text).toBe('{"reply":"yes"}');
    expect(invoke.mock.calls).toEqual([[{topic:'authorized'},'business-call-1']]);
    expect(await runNativeTask(input)).toEqual(result);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('hands native questions to the authorized job callback without inventing a user reply',async () => {
    mode='ask';
    const invoke=vi.fn(async (_args:Record<string,unknown>,_id:string)=>({status:'waiting'}));
    const ask={name:'ask_user',description:'登记问题',inputSchema:{type:'object',properties:{question:{type:'string'},title:{type:'string'}}},invoke};
    const result=await runNativeTask({workspacePath,prompt,tools:[ask]});
    expect(result.text).toContain('等待用户');
    expect(invoke).toHaveBeenCalledWith({title:'报告篇幅',question:'需要多长的报告？\n可选项为 一页、三页。'},expect.stringMatching(/^ask-[a-f0-9]{64}$/));
  });
  it.each(['wrong-scope','undeclared','bad-arguments','tool-failure','approval','forbidden-image','lost','links','bad-image'])('fences uncertain or unauthorized work for %s',async scenario => {
    mode=scenario;
    const invoke=vi.fn(async () => { throw new Error('private-fixture-secret'); });
    const input={workspacePath,prompt,allowImage:scenario!=='forbidden-image',tools:[tool(invoke)]};
    const err=await runNativeTask(input).catch(e=>e);
    expect(err).toMatchObject({retrySafe:false});expect(err.message).not.toContain('private-fixture-secret');
    expect(invoke).toHaveBeenCalledTimes(scenario==='tool-failure'?1:0);
    if(scenario==='bad-arguments')expect(err.message).toContain('/topic');
    if(scenario==='approval') expect((await history()).find(r=>r.response===40)?.denied).toEqual({});
    mode='text';
    await expect(runNativeTask(input)).rejects.toMatchObject({retrySafe:false});
    expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
  });
  it('interrupts a quiet running turn on operator cancellation without duplicating it',async () => {
    mode='hang';
    const cancel=new AbortController(), input={workspacePath,prompt,signal:cancel.signal,onEvent:(e:NativeTaskEvent)=>{if(e.stage==='turn_started') cancel.abort();}};
    await expect(runNativeTask(input)).rejects.toMatchObject({retrySafe:false});
    expect((await history()).map(r=>r.method)).toContain('turn/interrupt');
    await expect(runNativeTask({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
  });
  it('allows operator cancellation to finish even with a stalled activity sink',async () => {
    mode='hang';
    const cancel=new AbortController();
    const result=runNativeTask({workspacePath,prompt,signal:cancel.signal,onEvent:e=>{
      if(e.stage==='turn_started') {
        setTimeout(()=>cancel.abort(),10);
        return new Promise<void>(()=>{});
      }
    }});
    await expect(result).rejects.toMatchObject({retrySafe:false});
    expect((await history()).map(r=>r.method)).toContain('turn/interrupt');
  });
  it('concurrent leases submit a single turn and keep receipts outside disposable files',async () => {
    const input={workspacePath,prompt};
    await Promise.allSettled([runNativeTask(input),runNativeTask(input)]);
    expect((await runNativeTask(input)).text).toBe('完成任务。');
    expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
    expect(await readdir(workspacePath)).not.toContainEqual(expect.stringMatching(/^materials-/));
  });
  it('rejects unscoped input paths and non-node web configuration before billing',async () => {
    await expect(runNativeTask({workspacePath,prompt,files:[{path:'../sibling/secret',bytes:Buffer.from('x')}]})).rejects.toMatchObject({retrySafe:true});
    vi.stubEnv('MG_NATIVE_WEB_SEARCH','arbitrary');
    expect((await probeNativeTask({workspacePath})).available).toBe(false);
  });
});
