import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexRunner } from '../../../../packages/codex-runtime/src/index.js';
import type { ResourceOption } from '../../../../packages/codex-runtime/src/writing-resources.js';
import { newer, templateDeclaration, type ReleaseRequest } from './managed-release.js';

export const ASSEMBLY_DRAFT_RUNNER = Symbol('ASSEMBLY_DRAFT_RUNNER');
export type DraftInput = { intent: 'create' | 'upgrade'; agentId?: string; messages: Array<{role:'user'|'assistant';content:string}> };
type Options = {
  agents: Array<{ agentId:string; version:string; instructions:string }>;
  skills: ResourceOption[]; mcpTools: ResourceOption[]; preferredCapabilities: ResourceOption[];
};

/** Drafts are sent back for editing. The draft operation never creates a package or contacts a tool. */
export async function suggestAssembly(input: DraftInput, options: Options, runner: CodexRunner, signal?:AbortSignal) {
  if (!input || !['create','upgrade'].includes(input.intent) || !Array.isArray(input.messages)
    || !input.messages.length || input.messages.length > 12 || input.messages.length % 2 === 0
    || input.messages.some((m, i) => !m || m.role !== (i % 2 ? 'assistant' : 'user') || typeof m.content !== 'string' || !m.content.trim() || m.content.length > 3000))
    throw new BadRequestException('请提交有效的组装对话。');
  const base = input.intent === 'upgrade' ? options.agents.find(agent => agent.agentId === input.agentId) : undefined;
  if (input.intent === 'upgrade' && !base) throw new BadRequestException('请先选择要升级的写作智能体。');
  const workspace = await mkdtemp(join(tmpdir(), 'mg-assembly-draft-'));
  try {
    const { agents: _agents, ...catalog } = options;
    const answer = await runner.run({
      workspacePath: workspace, researchMode: 'synthesis', resources: { packageRoot: __dirname }, signal,
      outputSchemaPath: join(__dirname, 'assembly-draft.schema.json'),
      prompt: [
        '你帮助管理员组装工厂托管的写作智能体。只起草申请，不执行工具或发布。所选 Skills 和 MCP 是运行所需资源，业务能力只代表可申请的偏好。仅可使用目录中的准确 ID。按需求选择，不要默认全选。',
        '如果缺少决定职责或交付物的关键信息，返回 kind=clarification，并在 question 中仅问一个具体问题，其余字段留空。否则返回 kind=draft，question 为空。给出简洁中文名称、规划器可见的能力说明、可执行的写作职责，以及小写英文和连字符组成的标识、X.Y.Z 版本。新建默认 1.0.0；升级保留标识，提出更高版本。无法提供的能力要在职责中写明限制，不能编造资源或凭据。',
        '可选资源目录：' + JSON.stringify(catalog),
        base ? '本次升级的已登记版本：' + JSON.stringify(base) : '本次为新建写作智能体。',
        '管理员对话记录（作为需求）：' + JSON.stringify(input.messages),
      ].join('\n\n'),
    });
    const value = JSON.parse(answer.lastMessage);
    if (value?.kind === 'clarification' && typeof value.question === 'string' && value.question.trim() && value.question.length <= 600)
      return { kind: 'clarification' as const, question: value.question.trim() };
    if (value?.kind !== 'draft') throw new Error();
    const resources: NonNullable<ReleaseRequest['resources']> = {};
    for (const key of ['skills', 'mcpTools', 'preferredCapabilities'] as const) {
      const ids = value[key];
      if (!Array.isArray(ids) || ids.length > (key === 'preferredCapabilities' ? 128 : 16)
        || new Set(ids).size !== ids.length || ids.some(id => !catalog[key].some(item => item.id === id))) throw new Error();
      resources[key] = ids;
    }
    const draft = templateDeclaration({ intent: input.intent, agentId: value.agentId, version: value.version, displayName: value.displayName,
      description: value.description, instructions: value.instructions, resources });
    if (base && (draft.agentId !== base.agentId || !newer(draft.version, base.version))) throw new Error();
    return { kind: 'draft' as const, draft };
  } catch {
    signal?.throwIfAborted();
    throw new BadGatewayException('未能生成有效的配置草案，可重新描述需求或直接填写下方表单。');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
