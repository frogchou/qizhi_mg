import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { resolveCodexResources, type CodexResources } from './writing-resources.js';
import { exposedToolName } from './writing-mcp.js';

export type { CodexResources } from './writing-resources.js';

/** npm's Windows command shim needs a shell. Invoke its installed JS entry directly instead. */
export function codexCommand() {
  if (process.platform === 'win32') {
    for (const directory of (process.env.PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir))) {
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
 * Runs one Codex job in the task workspace. A time limit exists only when the
 * caller deliberately configures one; content-generating agents are observed
 * by liveness reports rather than cut off by an arbitrary global deadline.
 * The caller owns prompt construction; this class deliberately does not
 * expose the host filesystem as an additional writable directory.
 */
export class CodexCliRunner implements CodexRunner {
  public constructor(private readonly options: { command?: string; commandArgs?: string[]; defaultTimeoutMs?: number; statusIntervalMs?: number } = {}) {}

  public async run(input: CodexRunInput): Promise<{ lastMessage: string }> {
    await mkdir(input.workspacePath, { recursive: true });
    const executable = this.options.command ? {command: this.options.command, args: [] as string[]} : codexCommand();
    const command = executable.command;
    const prefix = [...executable.args, ...(this.options.commandArgs ?? [])];
    const scoped = input.resources ? await writingInvocation(input, command, prefix) : undefined;
    const lastMessagePath = join(input.workspacePath, '.mg-codex-last-message.txt');
    // The sentinel belongs to one Codex invocation only. Keeping a previous
    // final message here would make the completion poll terminate new work.
    await rm(lastMessagePath, { force: true });
    const args = [
      ...prefix,
      ...(input.researchMode === 'discovery' && !scoped ? ['--search'] : []),
      ...(input.researchMode || scoped ? ['--disable', 'shell_tool', '--disable', 'unified_exec'] : []),
      'exec',
      '-c', 'features.memories=false',
      ...(scoped?.args ?? []),
      ...(input.researchMode ? ['--json'] : []),
      ...(input.researchMode === 'synthesis' ? ['-c', 'web_search="disabled"'] : []),
      '--cd', input.workspacePath,
      '--skip-git-repo-check',
      '--sandbox', input.researchMode || scoped ? 'read-only' : 'danger-full-access',
      '--output-last-message', lastMessagePath,
    ];
    for(const image of input.imagePaths??[]) {
      if(!isAbsolute(image) || dirname(image)!==input.workspacePath || !/^review-[1-4]\.png$/.test(basename(image)))
        throw new Error('验收图片必须来自本次核验工作目录。');
      args.push('--image',image);
    }
    if (input.outputSchemaPath) args.push('--output-schema', input.outputSchemaPath);
    // File contents and multi-round context may exceed the OS limit of one argument.
    if(input.imagePaths?.length) args.push('--');
    args.push('-');
    let output: ProcessOutput;
    try {
      output = await runProcess(
        command,
        args,
        scoped?.prompt ?? input.prompt,
        input.workspacePath,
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
      await writeLogs(input.workspacePath, processError.output);
      if (scoped && !input.signal?.aborted) throw new Error('写作运行未完成，请检查 Codex 登录、版本和所选工具的可用性。');
      throw processError;
    }
    await writeLogs(input.workspacePath, output);
    return { lastMessage: await readFile(lastMessagePath, 'utf8') };
  }
}

async function writingInvocation(input: CodexRunInput, command: string, prefix: string[]) {
  const { instructions, bindings } = await resolveCodexResources(input.resources!);
  const cwd = input.workspacePath;
  // Codex merges [mcp_servers] across configuration layers. An empty -c table does not clear inherited servers.
  // Listing only reads configuration; never forward that output (it may contain private server settings).
  let inherited: Array<{ name: string; transport: string }>;
  try {
    const { stdout } = await promisify(execFile)(command, [...prefix, 'mcp', 'list', '--json'], {
      cwd, env: codexEnvironment(), timeout: 10_000, maxBuffer: 2 * 1024 * 1024, signal: input.signal, windowsHide: true,
    });
    const servers: unknown = JSON.parse(stdout);
    if (!Array.isArray(servers) || servers.some(s => !s || typeof s.name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(s.name)
      || !['stdio', 'streamable_http'].includes(s.transport?.type))) throw new Error();
    inherited = servers.map(s => ({ name: s.name, transport: s.transport.type }));
  } catch { throw new Error('无法确认 Codex 的 MCP 工具范围。'); }
  const args = ['--ignore-user-config', '--ignore-rules', '--ephemeral',
    '-c', 'web_search="disabled"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false',
    '-c', 'project_doc_max_bytes=0', '-c', 'projects={' + JSON.stringify(cwd) + '={trust_level="untrusted"}}',
    ...['apps', 'plugins', 'remote_plugin', 'hooks', 'skill_mcp_dependency_install', 'multi_agent', 'browser_use', 'computer_use', 'code_mode', 'code_mode_host', 'tool_suggest', 'image_generation'].flatMap(name => ['-c', 'features.' + name + '=false']),
    // --ignore-user-config can remove a server entirely; a disabled entry still requires a valid transport.
    ...inherited.flatMap(server => ['-c', 'mcp_servers.' + server.name + '={enabled=false,'
      + (server.transport === 'stdio' ? 'command=' + JSON.stringify(process.execPath) : 'url="http://127.0.0.1"') + '}']),
  ];
  if (bindings.length) {
    const server = 'mg_writing_' + randomUUID().replaceAll('-', '').slice(0, 12);
    if (inherited.some(item => item.name === server)) throw new Error('写作工具会话名称冲突。');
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

type ProcessOutput = { stdout: string; stderr: string };

class CodexProcessError extends Error {
  public constructor(message: string, public readonly output: ProcessOutput) { super(message); }
}

async function writeLogs(workspacePath: string, output: ProcessOutput): Promise<void> {
  await Promise.all([
    writeFile(join(workspacePath, '.mg-codex-stdout.log'), output.stdout, 'utf8'),
    writeFile(join(workspacePath, '.mg-codex-stderr.log'), output.stderr, 'utf8'),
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
function runProcess(command: string, args: string[], prompt: string, cwd: string, timeoutMs: number | undefined, lastMessagePath: string, signal?: AbortSignal, onOutput?: (entry: { stream: 'stdout' | 'stderr'; chunk: string }) => void | Promise<void>, onStatus?: (status: CodexRuntimeStatus) => void | Promise<void>, statusIntervalMs = 10_000, onSearch?: (query: string) => void): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const grouped = process.platform !== 'win32' && Boolean(signal);
    const child = spawn(command, args, { cwd, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'], env: codexEnvironment() });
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
        void Promise.resolve(onOutput?.({ stream, chunk: text.slice(-4_000) })).catch(() => undefined);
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
      else reject(new CodexProcessError(`Codex runtime exited with code ${code ?? 'unknown'}: ${stderr.slice(-2_000)}`, { stdout, stderr }));
    });
  });
}

/**
 * Planning and content runtimes only need their local Codex login plus basic
 * process/locale paths. Never inherit the control-plane environment wholesale:
 * it contains database, registry and knowledge-base credentials that Codex
 * should neither read nor be able to forward through a shell command.
 */
export function codexEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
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
