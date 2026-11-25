import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { codexCommand, validateCodexResources } from '../../codex-runtime/src/index.js';
import { readManagedProfile } from './profile.js';
// Invoked only after administrator approval.
async function check() {
  const {command, args} = codexCommand();
  const help = execFileSync(command, [...args, 'exec', '--help'], { timeout: 10_000, encoding: 'utf8' });
  if (!help.includes('--ignore-user-config')) throw new Error('Codex CLI 缺少写作资源隔离选项。');
  const { profile, packageRoot } = await readManagedProfile(join(process.cwd(), 'profile.json'), process.argv[2]);
  await validateCodexResources({ packageRoot, ...profile.resources, locks: profile.locks });
}
void check().catch(() => { process.stderr.write('写作模板或已选资源自检失败。\n'); process.exitCode = 1; });
