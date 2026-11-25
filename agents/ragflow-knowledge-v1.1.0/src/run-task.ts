import type { AgentTerminalResult, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { createEvent, type AgentReporter } from '../../../packages/agent-runtime/src/index.js';
import { toEvidence, validDatasetId, type RagflowClient } from '../../../packages/ragflow-client/src/index.js';
import { assembleResult, boundQuotation, quotationBudget } from './bounded-result.js';

export async function runTask(
  envelope: TaskEnvelope,
  reporter: AgentReporter,
  client: Pick<RagflowClient, 'retrieveFromDataset'>,
  allowedIds: readonly string[],
): Promise<AgentTerminalResult> {
  await reporter.report(createEvent(envelope, 1, 'started', { capability: 'knowledge.retrieve' }));
  const { query, datasetIds: selection } = envelope.input;
  if (Object.keys(envelope.input).some(key => key !== 'query' && key !== 'datasetIds') || typeof query !== 'string' || !query.trim()) {
    throw new Error('knowledge.retrieve 需要非空的 query，仅接受可选的 datasetIds。');
  }
  const granted = new Set(allowedIds);
  if (!granted.size) throw new Error('本工单没有已授权的 RAGFlow 数据集。');
  if (selection !== undefined && (!Array.isArray(selection) || !selection.length ||
      !selection.every(id => validDatasetId(id) && granted.has(id)) || new Set(selection).size !== selection.length)) {
    throw new Error('datasetIds 必须是本工单已授权、无重复的数据集 ID 的非空数组。');
  }
  const datasetIds: string[] = selection ?? [...granted];
  const context = { envelope, query, datasetIds };
  const budget = quotationBudget(context);
  await reporter.report(createEvent(envelope, 2, 'progress', { stage: 'retrieving_knowledge', datasetCount: datasetIds.length }));
  const groups: ReturnType<typeof boundQuotation>[][] = [];
  for (const id of datasetIds) {
    // Separate requests also support authorized datasets using different embedding models.
    try { groups.push(toEvidence(await client.retrieveFromDataset(query, id)).map(boundQuotation)); }
    catch { throw new Error('RAGFlow 检索失败，请检查服务连接、响应和所选数据集的读取权限。'); }
  }
  const result = assembleResult(context, groups, budget);
  const { evidenceCount, matchedCount, omittedCount, gap } = result.output;
  await reporter.report(createEvent(envelope, 3, 'checkpoint', { evidenceCount, matchedCount, omittedCount, gap }));
  await reporter.report(createEvent(envelope, 4, 'completed', { status: result.status, evidenceCount, gap }));
  return result;
}
