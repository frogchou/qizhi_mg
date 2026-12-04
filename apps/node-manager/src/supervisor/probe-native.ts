import { probeNativeTask } from '../../../../packages/codex-runtime/src/native-task-session.js';
import { probeNativeImageSkill } from '../../../../packages/codex-runtime/src/native-image-session.js';

async function main() {
  const [kind] = process.argv.slice(2);
  if (kind !== 'runtime' && kind !== 'image') throw new Error('未知的节点能力。');
  const probe = kind === 'runtime' ? probeNativeTask : probeNativeImageSkill;
  const result = await probe({workspacePath:process.cwd(),signal:AbortSignal.timeout(12_000)});
  process.stdout.write(JSON.stringify(result)+'\n');
}

void main().catch(() => { process.exitCode = 1; });
