import { Value } from '@sinclair/typebox/value';
import { expect, it } from 'vitest';
import { AgentResultSchema, AgentManifestSchema } from '../../packages/agent-protocol/src';

it('represents a resumable capability request without selecting a service or passing credentials', () => {
  const result = {protocolVersion:'v1',taskId:'task',taskNodeId:'writer',instanceId:'instance',status:'needs_capability',
    request:{requestKey:'chapter-1',capability:'knowledge.retrieve',reason:'核实产品定位',input:{query:'产品定位'}},
    checkpoint:{schemaVersion:1,resumeKey:'chapter-1',workspaceRelativePath:'chapter.json',sha256:'f'.repeat(64)}};
  expect(Value.Check(AgentResultSchema,result)).toBe(true);
  expect(Value.Check(AgentResultSchema,{...result, request:{...result.request,command:'custom command'}})).toBe(false);
  expect(Value.Check(AgentResultSchema,{...result, checkpoint:undefined})).toBe(false);
});
it('lets an approved package declare its working methods, tools and preferred business capabilities', () => {
  expect(Value.Check(AgentManifestSchema,{protocolVersion:'v1',agentId:'writer',version:'1.0.0',displayName:'撰稿',
    capabilities:[{name:'document.write',effect:'compose'}],resources:{skills:['editorial'],preferredCapabilities:['knowledge.retrieve']}})).toBe(true);
});
