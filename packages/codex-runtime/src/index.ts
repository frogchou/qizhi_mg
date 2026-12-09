import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { resolveCodexResources, type CodexResources } from './writing-resources.js';
import { exposedToolName } from './writing-mcp.js';
import { orderPathInstructions } from './order-paths.js';

export type { CodexResources } from './writing-resources.js';

export const loginShellEnvironmentArgs = [
  '-c', 'shell_environment_policy.inherit="all"',
  '-c', 'shell_environment_policy.ignore_default_excludes=true',
] as const;

/** npm's Windows command shim needs a shell. Invoke its installed JS entry directly instead. */
export function codexCommand(env = codexEnvironment()) {
  if (process.platform === 'win32') {
    for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(dir => isAbsolute(dir))) {
      const binary = join(directory, 'codex.exe');
      if (existsSync(binary)) return { command: binary, args: [] as string[] };
      const entry = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(entry)) return { command: process.execPath, args: [entry] };
    }
  }
  return { command: 'codex', args: [] as string[] };
}

function gatewayArguments(bindings: Array<{id:string;sha256:string}>): string[] {
  return [require.resolve('tsx/cli'), join(__dirname, 'writing-mcp.ts'), JSON.stringify(bindings)];
}
export async function validateCodexResources(resources: CodexResources): Promise<void> {
  const { bindings } = await resolveCodexResources(resources);
  if (!bindings.length) return;
  // Empty stdin exits immediately after the real provider handshake and approved-name lookup.
  await new Promise<void>((done, fail) => {
    const env = codexEnvironment();
    if (process.env.MG_WRITING_RESOURCE_CATALOG) env.MG_WRITING_RESOURCE_CATALOG = process.env.MG_WRITING_RESOURCE_CATALOG;
    const child = spawn(process.execPath, gatewayArguments(bindings), { env, stdio: 'ignore', windowsHide: true, timeout: 30_000 });
    const unavailable = () => fail(new Error('所选 MCP 工具未通过可用性检查。'));
    child.once('error', unavailable);
    child.once('close', code => code === 0 ? done() : unavailable());
  });
}

/** Narrow, injectable boundary around the locally authenticated Codex CLI. */
export type CodexRuntimeStatus = {
  state: 'started' | 'running';
  elapsedMs: number;
  lastOutputAgeMs?: number;
  outputReceived: boolean;
  upstreamStatus?: 'rate_limited' | 'reconnecting';
};

export type CodexRunInput = {
  workspacePath: string;
  prompt: string;
  outputSchemaPath?: string;
  /** Host-created copies of digest-verified visual acceptance inputs in this invocation's directory. */
  imagePaths?: readonly string[];
  researchMode?: 'discovery' | 'synthesis';
  onSearch?: (query: string) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** A writing package's reviewed selection. Supplying an empty selection also isolates the invocation. */
  resources?: CodexResources;
  onOutput?: (entry: { stream: 'stdout' | 'stderr'; chunk: string }) => void | Promise<void>;
  onStatus?: (status: CodexRuntimeStatus) => void | Promise<void>;
};

export interface CodexRunner {
  run(input: CodexRunInput): Promise<{ lastMessage: string }>;
}

/**
 * Records one Codex invocation in its task workspace. A time limit exists only when the
 * caller deliberately configures one; content-generating agents are observed
 * by liveness reports rather than cut off by an arbitrary global deadline.
 */
export class CodexCliRunner implements CodexRunner {
  public constructor(private readonly options: { command?: string; commandArgs?: string[]; defaultTimeoutMs?: number; statusIntervalMs?: number } = {}) {}

  public async run(input: CodexRunInput): Promise<{ lastMessage: string }> {
    const workspace = resolve(input.workspacePath);
    await mkdir(workspace, { recursive: true });
    const env = codexEnvironment();
    const worker = process.env.MG_NODE_LOGIN_ENV_OVERRIDES !== undefined || !!process.env.MG_TASK_ENVELOPE_PATH;
    const executable = this.options.command ? {command: this.options.command, args: [] as string[]} : codexCommand(env);
    const command = executable.command;
    const prefix = [...executable.args, ...(this.options.commandArgs ?? [])];
    const scoped = input.resources ? await writingInvocation(input, command, prefix, workspace, env, worker) : undefined;
    const published = join(workspace, '.mg-codex-last-message.txt');
    const lastMessagePath = worker ? join(workspace,'.mg-codex-'+randomUUID()+'.txt') : published;
    // The sentinel belongs to one Codex invocation only. Keeping a previous
    // final message here would make the completion poll terminate new work.
    if (!worker) await rm(lastMessagePath, { force: true });
    const images = input.imagePaths ?? [];
    for(const image of images) {
      if(!isAbsolute(image) || dirname(image)!==workspace || !/^review-[1-4]\.png$/.test(basename(image)))
        throw new Error('验收图片必须来自本次核验工作目录。');
    }
    const schema = input.outputSchemaPath && resolve(workspace,input.outputSchemaPath);
    let output: ProcessOutput;
    try {
      let executablePath = command;
      let args: string[];
      let prompt = scoped?.prompt ?? input.prompt;
      if (worker) {
        executablePath = process.execPath;
        args = [join(__dirname,'sdk-worker.mjs')];
        const instructions = await orderPathInstructions();
        const config = [...loginShellEnvironmentArgs,...(scoped?.args ?? [])];
        const configOverrides = config.flatMap((arg,i) => arg === '-c' ? [config[i+1]] : []);
        prompt = JSON.stringify({
          prompt:['本轮工作目录为 '+JSON.stringify(workspace)+'。',instructions,prompt].filter(Boolean).join('\n\n'),
          executable:executable.args.length ? undefined : command, configOverrides,
          webSearchMode:input.researchMode==='discovery' ? 'live' : input.researchMode==='synthesis' ? 'disabled' : undefined,
          schema, images, result:lastMessagePath,
        });
      } else {
        const readOnly = Boolean(input.researchMode || scoped);
        args = [...prefix,
          ...(input.researchMode === 'discovery' && !scoped ? ['--search'] : []),
          ...(readOnly ? ['--disable','shell_tool','--disable','unified_exec'] : []),
          'exec',...(scoped?[]:['--ephemeral']),'-c','features.memories=false', ...(scoped?.args ?? []),
          ...(input.researchMode ? ['--json'] : []),
          ...(input.researchMode === 'synthesis' ? ['-c','web_search="disabled"'] : []),
          '--cd',workspace,'--skip-git-repo-check','--sandbox',readOnly ? 'read-only' : 'danger-full-access',
          '--output-last-message',lastMessagePath,...images.flatMap(image => ['--image',image]),
          ...(schema ? ['--output-schema',schema] : []),...(images.length ? ['--'] : []),'-'];
      }
      output = await runProcess(
        executablePath,
        args,
        prompt,
        workspace,
        env,
        input.timeoutMs ?? this.options.defaultTimeoutMs,
        lastMessagePath,
        input.signal,
        input.onOutput,
        input.onStatus,
        this.options.statusIntervalMs ?? 10_000,
        input.onSearch,
      );
    } catch (error) {
      const processError = error instanceof CodexProcessError ? error : new CodexProcessError(asMessage(error), { stdout: '', stderr: '' });
      if (worker) await rm(lastMessagePath,{force:true});
      await writeLogs(input.workspacePath, processError.output);
      if (scoped && !input.signal?.aborted) throw new Error('写作运行未完成，请检查 Codex 登录、版本和所选工具的可用性。');
      throw processError;
    }
    await writeLogs(input.workspacePath, output);
    const lastMessage = await readFile(lastMessagePath,'utf8');
    if (worker) await rename(lastMessagePath,published);
    return { lastMessage };
  }
}

async function writingInvocation(input: CodexRunInput, command: string, prefix: string[], cwd: string, env: NodeJS.ProcessEnv, worker: boolean) {
  const { instructions, bindings } = await resolveCodexResources(input.resources!);
  // Codex merges [mcp_servers] across configuration layers. An empty -c table does not clear inherited servers.
  // Listing only reads configuration; never forward that output (it may contain private server settings).
  let inherited: ReturnType<typeof disabledMcpServers>;
  try {
    const { stdout } = await promisify(execFile)(command, [...prefix, 'mcp', 'list', '--json'], {
      cwd, env, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, signal: input.signal, windowsHide: true,
    });
    inherited = disabledMcpServers(JSON.parse(stdout));
  } catch { throw new Error('无法确认 Codex 的 MCP 工具范围。'); }
  const args = [...(worker ? [] : ['--ignore-user-config', '--ignore-rules']), '--ephemeral',
    '-c', 'web_search="disabled"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false',
    '-c', 'project_doc_max_bytes=0', '-c', 'projects={' + JSON.stringify(cwd) + '={trust_level="untrusted"}}',
    ...['apps', 'plugins', 'remote_plugin', 'hooks', 'skill_mcp_dependency_install', 'multi_agent', 'browser_use', 'computer_use', 'code_mode', 'code_mode_host', 'tool_suggest', 'image_generation'].flatMap(name => ['-c', 'features.' + name + '=false']),
    ...inherited.args,
  ];
  if (bindings.length) {
    const server = 'mg_writing_' + randomUUID().replaceAll('-', '').slice(0, 12);
    if (inherited.names.has(server)) throw new Error('写作工具会话名称冲突。');
    const gatewayArgs = gatewayArguments(bindings);
    const names = bindings.map((binding, index) => exposedToolName(binding.id, index));
    const credentialFreeEnv = process.env.MG_WRITING_RESOURCE_CATALOG
      ? ',env={MG_WRITING_RESOURCE_CATALOG=' + JSON.stringify(process.env.MG_WRITING_RESOURCE_CATALOG) + '}' : '';
    args.push('-c', 'mcp_servers.' + server + '={command=' + JSON.stringify(process.execPath)
      + ',args=' + JSON.stringify(gatewayArgs) + ',required=true,enabled_tools=' + JSON.stringify(names)
      + ',startup_timeout_sec=30,default_tools_approval_mode="approve"' + credentialFreeEnv + '}');
  }
  const parts = instructions.map(skill => '本版本编审技能 ' + skill.id + '\n' + skill.content);
  if (bindings.length) parts.push('本次可用的写作 MCP 工具：' + bindings.map((b, i) => b.id + ' (' + exposedToolName(b.id, i) + ')').join('、'));
  return { args, prompt: [...parts, input.prompt].join('\n\n') };
}

/** Encode literal server names as TOML table keys. A name such as "desk.search"
 * would refer to two nested fields if interpolated into a CLI dotted key. */
export function disabledMcpServers(servers: unknown) {
  if (!Array.isArray(servers) || servers.length > 512) throw new Error('无法核对 Codex 的 MCP 清单。');
  const names = new Set<string>();
  const entries = servers.map(server => {
    const name = server?.name, transport = server?.transport?.type;
    if (typeof name !== 'string' || !name || name.length > 512 || /[\x00-\x1f\x7f]/.test(name)
      || !['stdio','streamable_http'].includes(transport) || names.has(name)) throw new Error('Codex 的 MCP 声明无效。');
    names.add(name);
    // A disabled entry still needs a valid transport when user config is ignored.
    const placeholder = transport === 'stdio' ? 'command=' + JSON.stringify(process.execPath) : 'url="http://127.0.0.1"';
    return JSON.stringify(name) + '={enabled=false,' + placeholder + '}';
  });
  return {names, args:entries.length ? ['-c', 'mcp_servers={' + entries.join(',') + '}'] : []};
}

type ProcessOutput = { stdout: string; stderr: string };

class CodexProcessError extends Error {
  public readonly output:{stdout:number;stderr:number};
  public constructor(message:string,output:ProcessOutput) {
    super(message);
    this.output={stdout:Buffer.byteLength(output.stdout),stderr:Buffer.byteLength(output.stderr)};
  }
}

async function writeLogs(workspacePath: string, output: ProcessOutput | CodexProcessError['output']): Promise<void> {
  const metadata=(stream:string|number)=>JSON.stringify({bytes:typeof stream==='number'?stream:Buffer.byteLength(stream)});
  await Promise.all([
    writeFile(join(workspacePath, '.mg-codex-stdout.log'), metadata(output.stdout), 'utf8'),
    writeFile(join(workspacePath, '.mg-codex-stderr.log'), metadata(output.stderr), 'utf8'),
  ]);
}

/**
 * Codex writes --output-last-message only after a completed final turn. Some
 * CLI releases occasionally leave their process alive after that write (for
 * example while a background model refresh is winding down).  Treat the
 * durable final-message file as completion after a short grace period. A
 * caller may still supply an explicit timeout for bounded work such as
 * planning, but content work has no implicit total-duration limit.
 */
function runProcess(command: string, args: string[], prompt: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number | undefined, lastMessagePath: string, signal?: AbortSignal, onOutput?: (entry: { stream: 'stdout' | 'stderr'; chunk: string }) => void | Promise<void>, onStatus?: (status: CodexRuntimeStatus) => void | Promise<void>, statusIntervalMs = 10_000, onSearch?: (query: string) => void): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { cwd, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'], env });
    let inputError: Error | undefined;
    child.stdin.on('error', (error: Error) => { inputError = error; });
    child.stdin.end(prompt, 'utf8');
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let lastOutputAt: number | undefined;
    let upstreamStatus: CodexRuntimeStatus['upstreamStatus'];
    const appendBounded = (current: string, chunk: Buffer) => `${current}${chunk.toString()}`.slice(-128_000);
    const publishStatus = (state: CodexRuntimeStatus['state']) => {
      const now = Date.now();
      void Promise.resolve(onStatus?.({
        state,
        elapsedMs: now - startedAt,
        ...(lastOutputAt === undefined ? {} : { lastOutputAgeMs: now - lastOutputAt }),
        outputReceived: lastOutputAt !== undefined,
        ...(upstreamStatus ? {upstreamStatus} : {}),
      })).catch(() => undefined);
    };
    const publish = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString();
      if (text.trim()) {
        lastOutputAt = Date.now();
        void Promise.resolve(onOutput?.({ stream, chunk: '[output '+chunk.byteLength+' bytes]' })).catch(() => undefined);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); publish('stdout', chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); publish('stderr', chunk); });
    if (onSearch || onStatus) {
      // Only typed CLI events can announce a tool call or a provider retry.
      let pending = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = (lines.pop() ?? '').slice(-64_000);
        for (const line of lines) {
          try {
            const { type, item, message } = JSON.parse(line);
            if (type === 'error' && typeof message === 'string') {
              const warning = /(?:status|HTTP)\s*[:= ]?\s*429\b|rate.limit/i.test(message) ? 'rate_limited'
                : /reconnect|retrying/i.test(message) ? 'reconnecting' : undefined;
              if (warning && upstreamStatus!==warning) { upstreamStatus=warning; publishStatus('running'); }
            } else if (upstreamStatus && (type==='item.completed' || type==='turn.completed')) {
              upstreamStatus=undefined; publishStatus('running');
            }
            if (onSearch && type === 'item.completed' && item?.type === 'web_search') {
              onSearch(String(item.query || item.action?.query || '公开资料').slice(0, 200));
            }
          } catch { /* Other CLI records are not research events. */ }
        }
      });
    }
    let timedOut = false;
    let exited = false;
    let finalOutputReady = false;
    let checkingFinalOutput = false;
    let forceKill: NodeJS.Timeout | undefined;
    let finishAfterOutput: NodeJS.Timeout | undefined;
    const statusTicker = setInterval(() => {
      if (!exited) publishStatus('running');
    }, Math.max(1, statusIntervalMs));
    const stopChild = () => {
      if (forceKill) return;
      const send = (name: NodeJS.Signals) => {
        if (!grouped || !child.pid) { child.kill(name); return; }
        try { process.kill(-child.pid, name); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      };
      send('SIGTERM');
      forceKill = setTimeout(() => {
        if (grouped || !exited) send('SIGKILL');
      }, 5_000);
    };
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; stopChild(); }, timeoutMs);
    const cancel = () => stopChild();
    const finalOutputPoll = setInterval(() => {
      if (checkingFinalOutput || finalOutputReady || exited) return;
      checkingFinalOutput = true;
      void readFile(lastMessagePath, 'utf8')
        .then((message) => {
          if (message.trim().length === 0 || exited) return;
          finalOutputReady = true;
          clearInterval(finalOutputPoll);
          // Prefer a normal CLI exit. If it remains alive, close this completed
          // invocation rather than incorrectly consuming the task timeout.
          finishAfterOutput = setTimeout(() => {
            if (!exited) stopChild();
          }, 500);
        })
        .catch(() => undefined)
        .finally(() => { checkingFinalOutput = false; });
    }, 100);
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      clearTimeout(forceKill);
      clearTimeout(finishAfterOutput);
      clearInterval(finalOutputPoll);
      clearInterval(statusTicker);
      signal?.removeEventListener('abort', cancel);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    publishStatus('started');
    child.once('error', (error) => { cleanup(); reject(new CodexProcessError(asMessage(error), { stdout, stderr })); });
    child.once('close', (code) => {
      // The CLI wrapper may exit before subprocesses that closed their pipes.
      if (grouped && child.pid && signal?.aborted) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') { cleanup(); reject(error); return; }
        }
      }
      exited = true;
      cleanup();
      if (signal?.aborted) reject(new CodexProcessError('Codex runtime was cancelled.', { stdout, stderr }));
      else if (inputError && code === 0 && !finalOutputReady) reject(new CodexProcessError('Codex runtime did not receive the complete prompt.', { stdout, stderr }));
      else if (finalOutputReady) resolve({ stdout, stderr });
      else if (timedOut) reject(new CodexProcessError(`Codex runtime timed out after ${timeoutMs ?? 'the configured limit'}ms.`, { stdout, stderr }));
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new CodexProcessError(`Codex runtime exited with code ${code ?? 'unknown'}`, { stdout, stderr }));
    });
  });
}

export function codexUserHome(env: NodeJS.ProcessEnv = codexEnvironment()): string {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
}

/** A node worker records which login variables its task envelope overlaid.
 * Control-plane callers lack this record and use a minimal service environment. */
export function codexEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const marker = source.MG_NODE_LOGIN_ENV_OVERRIDES;
  if (marker !== undefined) {
    const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), source);
    let overrides: unknown;
    try { overrides = JSON.parse(marker); } catch { /* Report only the invalid record, never its contents. */ }
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))
      throw new Error('节点的系统用户环境记录无效。');
    for (const [key, original] of Object.entries(overrides)) {
      if (!key || /[=\0]/.test(key) || (original !== null && (typeof original !== 'string' || original.includes('\0'))))
        throw new Error('节点的系统用户环境记录无效。');
      if (original === null) delete env[key];
      else env[key] = original;
    }
    delete env.MG_NODE_LOGIN_ENV_OVERRIDES;
    if (process.platform !== 'win32' || env.PWD !== undefined) env.PWD = codexUserHome(env);
    return env;
  }
  const allowed = [
    'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TERM',
    'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'CODEX_HOME',
    'SSL_CERT_FILE', 'SSL_CERT_DIR',
    ...(process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'PATHEXT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'] : []),
  ];
  return Object.fromEntries(allowed.flatMap((name) => source[name] === undefined ? [] : [[name, source[name]]]));
}

function asMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Codex runtime could not start.';
}
