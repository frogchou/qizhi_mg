import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskRpc } from '../src/native-task-rpc.js';
import { probeNativeTask, runNativeTask, type NativeTaskEvent, type NativeTaskTool } from '../src/native-task-session.js';

let root:string, workspacePath:string, mode:string;
vi.mock('../src/native-task-sandbox.js', async original => ({
  ...await original<typeof import('../src/native-task-sandbox.js')>(),
  readTaskAccount:async () => ({accessToken:'fixture-access-token',chatgptAccountId:'fixture-account'}),
  launchTask:async (work:string, home:string, allowed:boolean, search:string, signal?:AbortSignal) => new TaskRpc(spawn(process.execPath,
    [resolve(__dirname,'native-task-fixture.cjs'),work,home,root,mode,allowed?'yes':'no',search],
    {cwd:work,env:{},stdio:['pipe','pipe','ignore'],detached:process.platform !== 'win32',windowsHide:true}),signal),
}));
const history = async () => (await readFile(join(root,'wire.jsonl'),'utf8')).trim().split('\n').map(l => JSON.parse(l));
const tool = (invoke = vi.fn(async (_args:Record<string,unknown>, _id:string) => ({reply:'yes'}))):NativeTaskTool => ({
  name:'lookup',description:'Search the granted archive.',inputSchema:{type:'object',additionalProperties:false,properties:{topic:{type:'string'}},required:['topic']},invoke});
const prompt = '根据资料自行完成本次任务。';
beforeEach(async () => { root=await mkdtemp(join(tmpdir(),'mg-native-task-test-'));workspacePath=join(root,'slot');mode='text'; });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:60}); });

describe('native task session', () => {
  it('probes the actual native command scope, account and skills without a model turn',async () => {
    expect(await probeNativeTask({workspacePath})).toEqual({available:true});
    const methods=(await history()).map(r=>r.method);
    expect(methods).toEqual(expect.arrayContaining(['command/exec','account/login/start','skills/list']));
    expect(methods).not.toContain('thread/start'); expect(methods).not.toContain('turn/start');
  });
  it.each(['insecure','signed-out','inherited-mcp'])('stops before submission for %s, then permits a safe retry',async scenario => {
    mode=scenario;
    expect((await probeNativeTask({workspacePath})).available).toBe(false);
    await expect(runNativeTask({workspacePath,prompt})).rejects.toMatchObject({retrySafe:true});
    mode='text';
    expect((await runNativeTask({workspacePath,prompt})).text).toBe('完成任务。');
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
    expect(log.find(r=>r.method==='turn/start')?.params.input).toEqual([{type:'text',text:prompt,text_elements:[]}]);
    expect(log.find(r=>r.method==='thread/start')?.params).toMatchObject({permissions:'middleground-task',approvalPolicy:'never',dynamicTools:[]});
    expect(events.find(e=>e.stage==='ready')?.message).toMatch(/live/);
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
    expect(result.files.find(f=>f.name==='plot.png')?.nativeImage).toEqual({threadId:'thread-actual',turnId:'turn-actual',itemId:'image-a'});
    expect(await runNativeTask({workspacePath,prompt})).toEqual(result);
    await writeFile(join(workspacePath,'.native-task-output-0'),'damaged');
    await expect(runNativeTask({workspacePath,prompt})).rejects.toMatchObject({retrySafe:false});
    expect((await history()).filter(r=>r.method==='turn/start')).toHaveLength(1);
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
    expect((await readdir(workspacePath)).some(f=>f.startsWith('.native-task-work-'))).toBe(false);
  });
  it('rejects unscoped input paths and non-node web configuration before billing',async () => {
    await expect(runNativeTask({workspacePath,prompt,files:[{path:'../sibling/secret',bytes:Buffer.from('x')}]})).rejects.toMatchObject({retrySafe:true});
    vi.stubEnv('MG_NATIVE_WEB_SEARCH','arbitrary');
    expect((await probeNativeTask({workspacePath})).available).toBe(false);
  });
});
