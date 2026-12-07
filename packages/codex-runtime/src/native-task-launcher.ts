import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { codexCommand, codexEnvironment, codexUserHome, loginShellEnvironmentArgs } from './index.js';
import { TaskRpc } from './native-task-rpc.js';
import { checkSignal, TaskFault } from './native-task-types.js';

/** Start the installed provider as the node's execution account. Codex owns its login, home and configuration. */
export function launchTask(allowImage: boolean, signal?: AbortSignal) {
  checkSignal(signal);
  const env = codexEnvironment();
  const cwd = codexUserHome(env);
  const vendor = env.MG_NATIVE_CODEX_VENDOR ?? process.env.MG_NATIVE_CODEX_VENDOR;
  if (vendor && !isAbsolute(vendor)) throw new TaskFault('节点 Codex 安装目录需要绝对路径。');
  const installation = vendor
    ? {command: join(vendor, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex'), args: []}
    : codexCommand(env);
  const args = [...installation.args];
  const model = env.MG_NATIVE_CODEX_MODEL ?? process.env.MG_NATIVE_CODEX_MODEL;
  if (model) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(model)) throw new TaskFault('节点设置的 Codex 模型名无效。');
    args.push('-c', 'model='+JSON.stringify(model));
  }
  const search = env.MG_NATIVE_WEB_SEARCH ?? process.env.MG_NATIVE_WEB_SEARCH;
  if (search) {
    if (!['cached','live','disabled'].includes(search)) throw new TaskFault('节点 MG_NATIVE_WEB_SEARCH 需要选择 cached、live 或 disabled。');
    args.push('-c', 'web_search='+JSON.stringify(search));
  }
  if (!allowImage) args.push('-c', 'features.image_generation=false');
  // Standalone command/exec calls for package scripts also need the node's work-order policy.
  args.push(...loginShellEnvironmentArgs,'-c','sandbox_mode="danger-full-access"','-c','approval_policy="never"','app-server');
  const child = spawn(installation.command, args, {cwd, env, stdio:['pipe','pipe','ignore'], windowsHide:true, detached:process.platform !== 'win32'});
  return {rpc:new TaskRpc(child,signal), cwd};
}
