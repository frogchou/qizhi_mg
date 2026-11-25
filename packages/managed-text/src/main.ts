import { createEvent, loadAgentExecution } from '../../agent-runtime/src/index.js';
import { CodexCliRunner } from '../../codex-runtime/src/index.js';
import { readManagedProfile } from './profile.js';
import { runManagedWriter } from './run-task.js';

async function main() {
  const run = await loadAgentExecution();
  try {
    const { profile, packageRoot } = await readManagedProfile(process.argv[2], process.argv[3]);
    const { envelope, reporter } = run;
    let sequence = 1;
    await reporter.report(createEvent(envelope, sequence++, 'started', { runtime: 'codex', stage: '文本制作' }));
    const result = await runManagedWriter(envelope, profile, packageRoot, new CodexCliRunner(), async status =>
      reporter.report(createEvent(envelope, sequence++, 'heartbeat', { runtime: 'codex', ...status })));
    await run.complete(result);
  } catch (error) { await run.fail(error); }
}
void main();
