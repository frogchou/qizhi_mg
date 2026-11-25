import type { AgentTerminalResult, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';
import { createEvent, type AgentReporter } from '../../../packages/agent-runtime/src/index.js';
import type { RagflowClient, RagflowDataset } from '../../../packages/ragflow-client/src/index.js';

export async function runTask(
  envelope: TaskEnvelope,
  reporter: AgentReporter,
  client: Pick<RagflowClient, 'getDataset'>,
  allowedIds: readonly string[],
): Promise<AgentTerminalResult> {
  await reporter.report(createEvent(envelope, 1, 'started', { capability: 'knowledge.datasets.list' }));
  if (Object.keys(envelope.input).length) throw new Error('knowledge.datasets.list 仅接受空对象，数据集权限由工单提供。');
  const ids = [...new Set(allowedIds)];
  await reporter.report(createEvent(envelope, 2, 'progress', { stage: 'reading_authorized_catalog', authorizedCount: ids.length }));
  const datasets: RagflowDataset[] = [];
  for (const id of ids) {
    let dataset: RagflowDataset | undefined;
    try { dataset = await client.getDataset(id); }
    catch { throw new Error('RAGFlow 授权目录读取失败，请检查服务连接、响应和数据集读取权限。'); }
    if (dataset?.id === id) datasets.push(dataset);
  }
  const missingCount = ids.length - datasets.length;
  await reporter.report(createEvent(envelope, 3, 'checkpoint', { datasetCount: datasets.length, missingCount }));
  const summary = `本工单授权 ${ids.length} 个数据集，目录中可读取 ${datasets.length} 个。`;
  const answer = [
    '# 授权知识库', summary,
    ...datasets.map(item => `- ${item.name}（${item.id}）${item.description ? '　' + item.description : ''}`),
    ...(missingCount ? [`有 ${missingCount} 个已配置的数据集未出现在服务返回的目录中。`] : []),
  ].join('\n\n');
  const result: AgentTerminalResult = {
    protocolVersion: 'v1', taskId: envelope.taskId, taskNodeId: envelope.taskNodeId, instanceId: envelope.instanceId,
    status: 'succeeded', output: { datasets, answer, summary }, evidence: [],
    risks: missingCount ? ['authorized_dataset_unavailable'] : [], artifacts: [],
  };
  await reporter.report(createEvent(envelope, 4, 'completed', { status: result.status, datasetCount: datasets.length }));
  return result;
}
