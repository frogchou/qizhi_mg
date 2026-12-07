import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Read the scheduler's public guide, never include the lease-bearing envelope in model input. */
export async function orderPathInstructions() {
  const envelope = process.env.MG_TASK_ENVELOPE_PATH;
  if (!envelope) return '';
  const guidePath = join(dirname(envelope), 'input', 'work-order-context.json');
  let guide;
  try {
    guide = JSON.parse(await readFile(guidePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  return [
    '中台下发的本单文件清单为 ' + JSON.stringify(guidePath) + '。',
    ...(guide.hostPaths ? ['节点上的实际路径为 ' + JSON.stringify(guide.hostPaths) + '。'] : []),
    ...(guide.hostPaths?.transactionMemory ? [
      '可直接读取 transactionMemory 的历史记录，按任务需要在其中创建、更新自己的记忆文件。同一事务的后续工单可继续读取。transactionIndex 和中台发布的事件文件由中台维护。',
    ] : []),
  ].join('\n');
}
