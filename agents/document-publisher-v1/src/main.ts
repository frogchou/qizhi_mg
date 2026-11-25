import { loadAgentExecution } from '../../../packages/agent-runtime/src/index.js';
import { runTask } from './run-task.js';

export async function main(): Promise<void> {
  const execution = await loadAgentExecution();
  try {
    await execution.complete(await runTask(execution.envelope, execution.reporter));
  } catch (error) {
    await execution.fail(error);
  }
}

if (require.main === module) void main();
