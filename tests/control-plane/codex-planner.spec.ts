import { Type } from '@sinclair/typebox';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

  it('keeps an explicit confirmation stage even with a single native worker', async () => {
    const nodes = [
      {id:'preview',type:'agent_call',capability:'presentation.create',input:{brief:'仅制作预览，等待确认。'},workspace:{mode:'isolated'}},
      {id:'confirm',type:'human_interaction',dependsOn:['preview'],interaction:{
        kind:'confirmation', title:'确认预览',prompt:'是否确认？',responseTarget:'task.session.preview',
        responseSchema:{type:'object',required:['decision'],additionalProperties:false,properties:{decision:{type:'string',enum:['confirm','revise']}}},
      }},
      {id:'finish',type:'end',dependsOn:['confirm']},
    ];
    const reply = {...output,nodeReasons:[{nodeId:'preview',reason:'先预览'}],planJson:JSON.stringify({version:'v1',nodes})};
    const run = vi.fn().mockResolvedValue({lastMessage:JSON.stringify(reply)});
    const planned = await new CodexPlannerService({run}).plan({task:{id:'order',goal:'制作后请我确认',acceptanceMode:'human_review'},
      capabilities:[{...capabilities[1],useRuntimeNative:true}],workspacePath:'/tmp/mock'});
    expect(planned.plan.nodes).toEqual(nodes);
  });

import type { ReadyCapability } from '../../packages/agent-protocol/src/index';
import type { CodexRunner } from '../../packages/codex-runtime/src/index';
import { CodexPlannerService } from '../../apps/control-plane/src/planning/codex-planner.service';

const capabilities: ReadyCapability[] = [
  {
    agentId: 'ragflow-knowledge', version: '1.0.0', displayName: '知识库查询', runtime: 'native', capability: 'knowledge.retrieve',
    inputSchema: Type.Object({ query: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    resultSchema: Type.Object({ evidence: Type.Array(Type.Object({ source: Type.String() })) }),
  },
  {
    agentId: 'ppt-maker', version: '1.0.1', displayName: 'PPT 制作', runtime: 'codex', capability: 'presentation.create',
    inputSchema: Type.Object({ brief: Type.String({ minLength: 1 }), title: Type.String(), referenceMaterials: Type.Array(Type.String()) }, { additionalProperties: false }),
    resultSchema: Type.Object({ artifacts: Type.Array(Type.Object({ path: Type.String() })) }),
  },
];

const output = {
  intent: '基于企业知识库制作 438c 项目介绍 PPT',
  summary: '先并行检索项目背景与时间里程碑，再制作演示文稿。',
  deliverables: ['438c项目介绍.pptx'],
  assumptions: ['以知识库证据为准'],
  risks: ['资料不足时需要人工补充'],
  nodeReasons: [
    { nodeId: 'retrieve-project', reason: '获取项目基本信息' },
    { nodeId: 'retrieve-milestones', reason: '获取可靠的时间节点' },
    { nodeId: 'create-presentation', reason: '将已核实资料转成 PPT' },
  ],
  planJson: JSON.stringify({
    version: 'v1',
    nodes: [
      { id: 'retrieve-project', type: 'agent_call', capability: 'knowledge.retrieve', input: { query: '438c 项目名称、背景、目标' }, workspace: { mode: 'isolated' } },
      { id: 'retrieve-milestones', type: 'agent_call', capability: 'knowledge.retrieve', input: { query: '438c 项目时间、里程碑、进展' }, workspace: { mode: 'isolated' } },
      {
        id: 'create-presentation', type: 'agent_call', capability: 'presentation.create', dependsOn: ['retrieve-project', 'retrieve-milestones'],
        input: { brief: '基于知识库中已证实的 438c 项目资料制作介绍 PPT。', title: '438c 项目介绍', referenceMaterials: [] },
        inputBindings: [
          { target: 'referenceMaterials', fromNode: 'retrieve-project', source: 'evidence', format: 'evidence_markdown' },
          { target: 'referenceMaterials', fromNode: 'retrieve-milestones', source: 'evidence', format: 'evidence_markdown' },
        ],
        workspace: { mode: 'isolated' },
      },
      { id: 'finish', type: 'end', dependsOn: ['create-presentation'] },
    ],
  }),
};

describe('CodexPlannerService', () => {
  it.each([
    ['登录后生成并保存密钥，再用密钥登录成功后查询服务版本及运行实例。第 1 次人工补充需求：使用口令 DEMO_ONLY', '仅验证初次登录，不生成密钥。'],
    ['整理数据，绘制图表并校对，确认前不要发送。', '只检查数据是否可读。'],
  ])('keeps the complete assignment for one native worker: %s', async (goal, brief) => {
    const worker = { ...capabilities[1], useRuntimeNative:true, inputSchema:Type.Object({brief:Type.String(),referenceMaterials:Type.Array(Type.String())}) };
    const node = {id:'work',type:'agent_call',capability:worker.capability,input:{brief,referenceMaterials:[]},
      workspace:{mode:'isolated'},taskInputBindings:[{target:'referenceMaterials',inputId:'doc',format:'task_input_paths'}]};
    const reply = {...output,summary:brief,nodeReasons:[{nodeId:'work',reason:brief}],
      planJson:JSON.stringify({version:'v1',nodes:[node,{id:'finish',type:'end',dependsOn:['work']}]})};
    const run = vi.fn().mockResolvedValue({lastMessage:JSON.stringify(reply)});
    const plan = (capability:ReadyCapability) => new CodexPlannerService({run}).plan({
      task:{id:'order',goal,acceptanceMode:'human_review',revisionNumber:1}, capabilities:[capability], workspacePath:'/tmp/mock',
    });
    const planned = await plan(worker);
    expect(planned.plan.nodes[0]).toMatchObject({...node,input:{brief:expect.stringContaining('originalGoal'),referenceMaterials:[]}});
    expect(JSON.stringify(planned)).not.toContain(brief);
    expect(JSON.stringify(planned)).not.toContain('DEMO_ONLY');
    expect(run.mock.calls[0][0].prompt).toContain(goal);
    expect(run.mock.calls[0][0].prompt).toContain('逐项覆盖');
    expect((await plan(capabilities[1])).plan.nodes[0]).toEqual(node);
  });

  it('retains separate assignments when multiple workers share a goal', async () => {
    const run = vi.fn().mockResolvedValue({lastMessage:JSON.stringify(output)});
    const planned = await new CodexPlannerService({run}).plan({task:{id:'order',goal:'先查再制作',acceptanceMode:'human_review'},
      capabilities:capabilities.map(c=>({...c,useRuntimeNative:true})),workspacePath:'/tmp/mock'});
    expect(planned.plan).toEqual(JSON.parse(output.planJson));
  });

  it('passes only the ready capability catalog to Codex and returns a constrained Chinese planning summary', async () => {
    const runner: CodexRunner = { run: vi.fn().mockResolvedValue({ lastMessage: JSON.stringify(output) }) };
    const planner = new CodexPlannerService(runner);

    const planned = await planner.plan({
      task: { id: 'task-438c', goal: '制作一个关于438c项目介绍的PPT', acceptanceMode: 'platform_auto' },
      capabilities,
      workspacePath: '/tmp/task-438c',
    });

    expect(planned).toMatchObject({ intent: expect.stringContaining('438c'), summary: expect.stringContaining('检索') });
    expect(planned.nodeReasons).toMatchObject({ 'retrieve-project': '获取项目基本信息' });
    expect(planned.plan.nodes).toHaveLength(4);
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      workspacePath: join('/tmp/task-438c', 'plans'),
      outputSchemaPath: expect.stringContaining('planner-output.schema.json'),
      prompt: expect.stringContaining('knowledge.retrieve'),
    }));
    const prompt = (runner.run as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt;
    const invocation = (runner.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect('timeoutMs' in invocation).toBe(false);
    expect(prompt).not.toContain('document.write');
    expect(prompt).toContain('绑定目标必须同时出现在 input 中并以 [] 初始化');
    expect(prompt).toContain('省略 artifactPath 表示传递该上游节点交付的全部文件');
    expect(prompt).toContain('由它在写作中按需多轮检索');
    expect(prompt).toContain('taskInputBindings');
    expect(prompt).toContain('节点分工中的前提须有来源');
    expect(prompt).toContain('未经核实的假设仅列入 assumptions 或 risks');
    expect(prompt).toContain('可直接用脚本参数传入');
    expect(prompt).toContain('进度和日志不记录密码');
  });

  it('shows a metadata-only list of frozen task materials to the planner', async () => {
    const runner: CodexRunner = { run: vi.fn().mockResolvedValue({ lastMessage: JSON.stringify(output) }) };
    const planner = new CodexPlannerService(runner);
    await planner.plan({
      task: { id: 'task-1', goal: '依据附件制作介绍', acceptanceMode: 'platform_auto', inputs: [{ id: 'input-brief', displayName: '栖知资料.txt', sourceType: 'uploaded_file', mediaType: 'text/plain', sizeBytes: 42, sha256: 'a'.repeat(64) }] },
      capabilities,
      workspacePath: '/tmp/task-1',
    });
    const prompt = (runner.run as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt;
    expect(prompt).toContain('栖知资料.txt');
    expect(prompt).toContain('input-brief');
    expect(prompt).not.toContain('附件正文');
  });

  it('requires substantive delivery using the supplied catalog rather than substituting a quality conclusion', async () => {
    const capability = 'available.file_summary';
    const catalog: ReadyCapability[] = [{
      agentId: 'file-reader', version: '1.0.0', capability,
      description: '读取授权文件并交付内容总结与用途说明', runtime: 'codex',
      inputSchema: Type.Object({ requirements: Type.String(), referenceMaterials: Type.Array(Type.String()) }),
      resultSchema: Type.Object({ answer: Type.String() }),
    }];
    const response = { ...output, nodeReasons: [{ nodeId: 'analyze', reason: '读取授权文件并提供完整分析正文' }], planJson: JSON.stringify({ version: 'v1', nodes: [
      { id: 'analyze', type: 'agent_call', capability, input: { requirements: '总结内容并解释用途', referenceMaterials: [] }, taskInputBindings: [{ target: 'referenceMaterials', inputId: 'file-1', format: 'task_input_paths' }], workspace: { mode: 'isolated' } },
      { id: 'finish', type: 'end', dependsOn: ['analyze'] },
    ] }) };
    const runner: CodexRunner = { run: vi.fn().mockResolvedValue({ lastMessage: JSON.stringify(response) }) };
    const planned = await new CodexPlannerService(runner).plan({
      task: { id: 'task-summary', goal: '总结文件并说明它的用途', acceptanceMode: 'platform_auto', inputs: [{ id: 'file-1', displayName: '说明.md', sourceType: 'uploaded_file', mediaType: 'text/markdown', sizeBytes: 45, sha256: 'a'.repeat(64) }] },
      capabilities: catalog, workspacePath: '/tmp/task-summary',
    });
    const prompt = vi.mocked(runner.run).mock.calls[0][0].prompt;
    expect(prompt).toContain(capability);
    expect(prompt).not.toContain('document.analyze');
    expect(prompt).toContain('完整答复或交付文件');
    expect(prompt).toContain('质量验收结论不能代替用户要求的正文');
    expect(prompt).toContain('先生产实际交付物');
    expect(prompt).toContain('普通文件总结无需强制追加质量节点');
    expect(planned.plan.nodes[0]).toMatchObject({ capability, taskInputBindings: [{ inputId: 'file-1' }] });
  });

  it('confines the email order planner to its private planning directory', async () => {
    const runner: CodexRunner = {run:vi.fn().mockResolvedValue({lastMessage:JSON.stringify(output)})};
    const workspacePath = join('orders','private');
    await new CodexPlannerService(runner).plan({
      task:{id:'private',sourceSystem:'email',goal:'整理来件',acceptanceMode:'human_review'},
      capabilities,workspacePath,
    });
    expect(vi.mocked(runner.run).mock.calls[0][0].resources?.packageRoot).toBe(join(workspacePath,'plans'));
  });

  it('supplies decisions separately from shared history without leaking notes or raw archive paths',async()=>{
    const workspacePath=await mkdtemp(join(tmpdir(),'transaction-planning-'));
    const run=vi.fn().mockResolvedValue({lastMessage:JSON.stringify(output)});
    const event={id:'m',kind:'task_accepted',summary:'历史交付',transactionStatus:'active' as const,
      taskId:'previous',createdAt:'2026-10-02',results:[],notes:[{id:'n',text:'个人笔记原文',createdAt:'2026-10-01',revision:0,nodeKey:'a'}]};
    const decision={...event,id:'d',kind:'decision',summary:'正式选用数据库 A'};
    const decisions=[decision,...Array.from({length:10},(_,i)=>({...decision,id:'earlier-'+i,summary:'要求'.repeat(1999)+'终稿'}))];
    try {
      await new CodexPlannerService({run}).plan({workspacePath,capabilities,
        task:{id:'new',goal:'按已确认的方案开发',acceptanceMode:'human_review',transaction:{
          id:'project',name:'研发',description:'项目',status:'active',createdAt:'2026-10-01',updatedAt:'2026-10-02',
          scope:'personal',everShared:true,root:'/never/expose',directories:[],memory:[event,decision],decisions,
          files:[{path:'results/accepted.txt',title:'设计文稿',sizeBytes:20,mediaType:'text/plain',sha256:'a'.repeat(64)}],
        }}});
      const input=run.mock.calls[0][0];
      expect(input.resources).toEqual({packageRoot:join(workspacePath,'plans')});
      expect(input.prompt).toContain('正式选用数据库 A');
      expect(input.prompt).toContain('list_transaction_memory');
      expect(input.prompt).toContain('设计文稿');
      expect(input.prompt).not.toMatch(/个人笔记原文|never\/expose/);
      const raw=await readFile(join(workspacePath,'plans','transaction-context.json'),'utf8');
      expect(raw).not.toMatch(/个人笔记原文|never\/expose/);
      const snapshot=JSON.parse(raw);
      expect(snapshot).toMatchObject({memory:[{id:'m'}]});
      expect(snapshot.additionalDecisions).toBeGreaterThan(0);
      expect(snapshot.decisions.length+snapshot.additionalDecisions).toBe(decisions.length);
      expect(snapshot.decisions).toEqual(decisions.slice(0,snapshot.decisions.length).map(({id,summary,taskId,createdAt})=>({id,summary,taskId,createdAt})));
    } finally {await rm(workspacePath,{recursive:true,force:true});}
  });

  it('rejects malformed planner output rather than treating free text as a plan', async () => {
    const runner: CodexRunner = { run: vi.fn().mockResolvedValue({ lastMessage: '我建议先查资料。' }) };
    const planner = new CodexPlannerService(runner);

    await expect(planner.plan({ task: { id: 'task-1', goal: '制作PPT', acceptanceMode: 'platform_auto' }, capabilities, workspacePath: '/tmp/task-1' }))
      .rejects.toThrow(/JSON|规划/i);
  });

  it('forwards live Codex process status while generating the execution graph', async () => {
    const statuses: Array<Record<string, unknown>> = [];
    const runner: CodexRunner = { run: vi.fn(async (input) => {
      await input.onStatus?.({ state: 'running', elapsedMs: 62_000, lastOutputAgeMs: 3_000, outputReceived: true });
      return { lastMessage: JSON.stringify(output) };
    }) };
    const planner = new CodexPlannerService(runner);

    await planner.plan({
      task: { id: 'task-438c', goal: '制作一个关于438c项目介绍的PPT', acceptanceMode: 'platform_auto' },
      capabilities,
      workspacePath: '/tmp/task-438c',
      onStatus: (status) => { statuses.push(status); },
    });

    expect(statuses).toEqual([expect.objectContaining({ state: 'running', elapsedMs: 62_000, lastOutputAgeMs: 3_000 })]);
  });

  it('uses a Codex-compatible strict response schema without dynamic object keys', async () => {
    const schema = JSON.parse(await readFile(resolve(process.cwd(), 'apps/control-plane/src/planning/planner-output.schema.json'), 'utf8'));

    expect(schema.properties.nodeReasons).toMatchObject({
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['nodeId', 'reason'] },
    });
    expect(schema.properties.planJson).toMatchObject({ type: 'string', minLength: 2 });
  });
});

export { capabilities, output };
