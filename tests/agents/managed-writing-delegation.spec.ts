import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { AgentResultSchema, type TaskEnvelope } from '../../packages/agent-protocol/src/index.js';
import { runManagedWriter } from '../../packages/managed-text/src/run-task.js';
import { digest } from '../../packages/codex-runtime/src/writing-resources.js';

const capability='knowledge.retrieve';
const profile={instructions:'整理客户简报。',resources:{preferredCapabilities:[capability]}};
const request={action:'request',capability,reason:'需要核对档案',inputJson:'{"query":"交付"}',text:''};
let workspace:string;
let envelope:TaskEnvelope;
beforeEach(async()=>{
  workspace=await mkdtemp(join(tmpdir(),'managed-writer-task-'));
  envelope={protocolVersion:'v1',taskId:'task',taskNodeId:'writer',instanceId:'first',attemptNumber:1,leaseToken:'private-lease-token-never-prompt',
    workspacePath:workspace,callback:{url:'http://localhost'},input:{brief:'写报告'},
    delegation:{capabilities:[capability,'unselected'],remainingCalls:1,catalog:[{capability,inputSchema:{required:['query']}}]}};
});
afterEach(async()=>{await rm(workspace,{recursive:true,force:true});});
describe('managed writer task-scoped delegation',()=>{
  it('requests an allowed business capability, resumes from a sealed checkpoint, and consumes returned text and evidence',async()=>{
    const run=vi.fn().mockResolvedValueOnce({lastMessage:JSON.stringify(request)}).mockResolvedValueOnce({lastMessage:'交付报告引用 A-17。'});
    const first=await runManagedWriter(envelope,profile,workspace,{run});
    expect(Value.Check(AgentResultSchema,first)).toBe(true);
    expect(first).toMatchObject({status:'needs_capability',request:{capability,reason:request.reason,input:{query:'交付'}}});
    if(first.status!=='needs_capability') throw Error();
    const input=run.mock.calls[0][0];
    expect(input.prompt).toContain('"required":["query"]');
    expect(input.prompt).not.toMatch(/unselected|private-lease-token/);
    const sealed='checkpoints/call-first.checkpoint';
    await copyFile(join(workspace,first.checkpoint.workspaceRelativePath),join(workspace,sealed));
    await mkdir(join(workspace,'input/capabilities/call'),{recursive:true});
    const artifact='input/capabilities/call/source.md', contents='精确事实 A-17';
    await writeFile(join(workspace,artifact),contents);
    const evidence=[{source:'dataset',excerpt:'A-17'}];
    const resumed:TaskEnvelope={...envelope,instanceId:'second',attemptNumber:2,delegation:{capabilities:[],remainingCalls:0},
      capabilityResume:{capability,requestKey:first.request.requestKey,checkpoint:{...first.checkpoint,workspaceRelativePath:sealed},result:{
        status:'succeeded',output:{matches:1},evidence,risks:[],artifacts:[{path:artifact,sha256:digest(contents)}],
      }}};
    const last=await runManagedWriter(resumed,profile,workspace,{run});
    expect(run.mock.calls[1][0].prompt).toContain(contents);
    expect(last).toMatchObject({status:'succeeded',output:{text:'交付报告引用 A-17。'},evidence});
    expect(await readFile(join(workspace,'report.md'),'utf8')).toBe('交付报告引用 A-17。');
    await writeFile(join(workspace,sealed),'伪造');
    await expect(runManagedWriter(resumed,profile,workspace,{run})).rejects.toThrow('摘要');
  });
  it('finishes from a denied receipt with a risk and never requests unselected or ungranted capabilities',async()=>{
    const run=vi.fn().mockResolvedValueOnce({lastMessage:JSON.stringify(request)}).mockResolvedValueOnce({lastMessage:'只能使用简报。'});
    const first=await runManagedWriter(envelope,profile,workspace,{run});
    if(first.status!=='needs_capability') throw Error();
    expect(await runManagedWriter({...envelope,delegation:{capabilities:[],remainingCalls:0},capabilityResume:{
      capability,requestKey:first.request.requestKey,checkpoint:first.checkpoint,result:{status:'denied',output:{},artifacts:[],evidence:[],risks:['超出工单权限']},
    }},profile,workspace,{run})).toMatchObject({status:'succeeded',risks:expect.arrayContaining(['超出工单权限'])});
    expect(run.mock.calls[1][0].outputSchemaPath).toBeUndefined();
    run.mockResolvedValueOnce({lastMessage:JSON.stringify({...request,capability:'unselected'})});
    await expect(runManagedWriter(envelope,profile,workspace,{run})).rejects.toThrow('未获准');
    run.mockResolvedValueOnce({lastMessage:'无工具的旧版写作'});
    expect(await runManagedWriter(envelope,{instructions:'旧版职责'},workspace,{run})).toMatchObject({status:'succeeded'});
    expect(run.mock.calls.at(-1)?.[0].outputSchemaPath).toBeUndefined();
  });
});
