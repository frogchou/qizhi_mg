import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { boundedText, loadWritingCatalog, selected, toolDigest } from './writing-resources.js';

type JsonObject = Record<string, unknown>;
export type McpEffect = 'read' | 'simulate' | 'external_write';
export type StdioBinding = { name: string; command: string; args?: string[]; credentialFiles?: Record<string,string> };
export type McpResult = { content: { type: 'text'; text: string }[]; structuredContent?: JsonObject; isError?: true };
export type OpenMcpTool = {
  inputSchema: JsonObject; outputSchema?: JsonObject;
  call(input: JsonObject): Promise<McpResult>; close(): void;
};
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);
const frameLimit = 2 * 1024 * 1024;
const version = '2025-06-18';

// MCP stdio transports use newline-delimited JSON-RPC. Bound each frame before parsing it.
async function* frames(stream: Readable): AsyncGenerator<JsonObject> {
  let pending = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    pending += String(chunk);
    let end: number;
    while ((end = pending.indexOf('\n')) >= 0) {
      if (end > frameLimit) throw new Error('MCP frame too large');
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (!line) continue;
      const message: unknown = JSON.parse(line);
      if (!isObject(message) || message.jsonrpc !== '2.0') throw new Error('Invalid MCP message');
      yield message;
    }
    if (pending.length > frameLimit) throw new Error('MCP frame too large');
  }
}
function send(stream: Writable, message: JsonObject): void {
  stream.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

class Upstream {
  private nextId = 1;
  private readonly pending = new Map<number, { done(value: unknown): void; fail(): void }>();
  private constructor(private readonly child: ChildProcessByStdio<Writable, Readable, null>, readonly secrets: string[]) {
    child.stdin.on('error', () => this.close());
    child.once('error', () => this.close());
    void this.receive().catch(() => this.close());
  }
  static async connect(tool: StdioBinding, cwd: string) {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot'])
      if (process.env[key]) env[key] = process.env[key];
    const secrets = [];
    for (const [key, file] of Object.entries(tool.credentialFiles ?? {})) {
      const secret = (await boundedText(file, 16_384)).trim();
      if (!secret) throw new Error('Missing MCP credential');
      env[key] = secret;
      secrets.push(secret);
    }
    return new Upstream(spawn(tool.command, tool.args ?? [], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }), secrets);
  }
  private async receive() {
    try {
      for await (const message of frames(this.child.stdout)) {
        if (message.method !== undefined) {
          // The writer grants a single named tool. Servers cannot initiate sampling, elicitation or root discovery.
          if (message.id !== undefined) send(this.child.stdin, { id: message.id, error: { code: -32601, message: 'Method not available' } });
        } else if (typeof message.id === 'number') {
          const receiver = this.pending.get(message.id);
          if (message.error || !Object.hasOwn(message, 'result')) receiver?.fail();
          else receiver?.done(message.result);
        }
      }
    } finally { this.close(); }
  }
  request(method: string, params: JsonObject): Promise<unknown> {
    if (this.child.exitCode !== null || this.child.killed) return Promise.reject(new Error('MCP server unavailable'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.pending.delete(id); };
      const fail = () => { finish(); reject(new Error('MCP request failed')); };
      const timer = setTimeout(fail, method === 'tools/call' ? 60_000 : 8_000);
      this.pending.set(id, { done: value => { finish(); resolve(value); }, fail });
      send(this.child.stdin, { id, method, params });
    });
  }
  async definition(tool: string, effect: McpEffect) {
    const initialized = await this.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'middleground-writer', version: '1' } });
    if (!isObject(initialized) || !isObject(initialized.capabilities) || !initialized.capabilities.tools) throw new Error('MCP tools unavailable');
    send(this.child.stdin, { method: 'notifications/initialized' });
    let cursor: string | undefined;
    for (let page = 0; page < 32; page++) {
      const list = await this.request('tools/list', cursor ? { cursor } : {});
      if (!isObject(list) || !Array.isArray(list.tools)) break;
      const item = list.tools.find(item => isObject(item) && item.name === tool);
      if (item && isObject(item.inputSchema) && item.inputSchema.type === 'object') {
        const readOnly = item.annotations?.readOnlyHint;
        if (effect === 'external_write' ? readOnly === true : readOnly === false || item.annotations?.destructiveHint === true)
          throw new Error('MCP tool effect differs from its installed binding');
        const inputSchema = this.redact(item.inputSchema) as JsonObject;
        const outputSchema = isObject(item.outputSchema) ? this.redact(item.outputSchema) as JsonObject : undefined;
        return { inputSchema, ...(outputSchema && { outputSchema }) };
      }
      if (typeof list.nextCursor !== 'string' || !list.nextCursor) break;
      cursor = list.nextCursor;
    }
    throw new Error('Selected MCP tool is unavailable');
  }
  redact(value: unknown): unknown {
    if (typeof value === 'string') return this.secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
    if (Array.isArray(value)) return value.map(item => this.redact(item));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redact(item)]));
    return value;
  }
  close(): void {
    this.child.stdin.destroy();
    if (!this.child.killed && this.child.exitCode === null) this.child.kill();
    for (const pending of this.pending.values()) pending.fail();
  }
}

export function measure(input: JsonObject): McpResult {
  if (Object.keys(input).length !== 1 || typeof input.text !== 'string' || input.text.length > 250_000) throw new Error('Invalid text');
  const text = input.text.trim();
  const words = [...new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(text)].filter(token => token.isWordLike).length;
  const counts = { words, nonWhitespaceCharacters: [...text.replace(/\s/g, '')].length, paragraphs: text ? text.split(/\r?\n\s*\r?\n/).length : 0 };
  return { content: [{ type: 'text', text: JSON.stringify(counts) }] };
}
export const measureInputSchema = { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 250_000 } }, additionalProperties: false };

/** Open just the installed tool. Credentials, sibling tools and server-initiated requests stay at this boundary. */
export async function openNamedStdio(tool: StdioBinding, effect: McpEffect): Promise<OpenMcpTool> {
  const upstream = await Upstream.connect(tool, tmpdir());
  try {
    const definition = await upstream.definition(tool.name, effect);
    return { ...definition, close: () => upstream.close(), call: async input => {
      const result = await upstream.request('tools/call', { name: tool.name, arguments: input });
      if (!isObject(result) || !Array.isArray(result.content)) throw new Error('Invalid MCP result');
      return upstream.redact({
        content: result.content.filter(item => isObject(item) && item.type === 'text' && typeof item.text === 'string')
          .map(item => ({ type: 'text', text: item.text })),
        ...(isObject(result.structuredContent) ? { structuredContent: result.structuredContent } : {}),
        ...(result.isError === true ? { isError: true } : {}),
      }) as McpResult;
    }};
  } catch (error) { upstream.close(); throw error; }
}
export const exposedToolName = (id: string, index: number) => 't' + index + '_' + id.replace(/[^a-z0-9_]/g, '_');

/** This is the only MCP server supplied to the scoped Codex invocation. */
export async function serveWritingTools(bindings: Array<{ id: string; sha256: string }>) {
  const upstreams: OpenMcpTool[] = [];
  const close = () => { for (const upstream of upstreams) upstream.close(); };
  process.once('SIGTERM', () => { close(); process.exit(0); });
  try {
    const resources = selected(bindings.map(binding => binding.id), (await loadWritingCatalog()).mcpTools, '工具');
    const opened = await Promise.allSettled(resources.map(async (tool, index) => {
      if (toolDigest(tool) !== bindings[index].sha256) throw new Error('MCP binding changed');
      const metadata = { name: exposedToolName(tool.id, index), description: tool.id + ' — ' + tool.description };
      if ('builtin' in tool) return {
        definition: { ...metadata, inputSchema: measureInputSchema },
        call: async (input: JsonObject) => measure(input),
      };
      const upstream = await openNamedStdio(tool, 'read');
      upstreams.push(upstream);
      return { definition: { ...metadata, inputSchema: upstream.inputSchema }, call: upstream.call };
    }));
    const tools = opened.map(item => {
      if (item.status === 'rejected') throw new Error('Required MCP tool unavailable');
      return item.value;
    });
    for await (const message of frames(process.stdin)) {
      if (message.id === undefined) continue;
      const params = isObject(message.params) ? message.params : {};
      let result: unknown;
      try {
        switch (message.method) {
          case 'initialize':
            result = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'middleground-writing', version: '1' } };
            break;
          case 'ping': result = {}; break;
          case 'tools/list': result = { tools: tools.map(tool => tool.definition) }; break;
          case 'tools/call': {
            const tool = tools.find(item => item.definition.name === params.name);
            if (!tool || !isObject(params.arguments ?? {})) throw new Error('Invalid tool call');
            result = await tool.call((params.arguments ?? {}) as JsonObject);
            break;
          }
          default:
            send(process.stdout, { id: message.id, error: { code: -32601, message: 'Method not available' } });
            continue;
        }
        send(process.stdout, { id: message.id, result });
      } catch {
        send(process.stdout, { id: message.id, error: { code: -32602, message: 'Selected writing tool could not complete the request' } });
      }
    }
  } finally { close(); }
}

if (require.main === module) {
  void Promise.resolve().then(() => serveWritingTools(JSON.parse(process.argv[2]))).catch(() => {
    process.stderr.write('Required writing tools are unavailable.\n');
    process.exitCode = 1;
  });
}
