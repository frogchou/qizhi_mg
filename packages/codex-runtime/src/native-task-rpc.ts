import { type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { checkSignal, object, TaskFault, wire, type Wire } from './native-task-types.js';

type Child = ChildProcessByStdio<Writable, Readable, null>;
export type ServerReply = {result: unknown; stop?: TaskFault} | {error: {code: number; message: string}; stop?: TaskFault};
const maxFrame = 32 * 1024 * 1024;
const timeoutMs = 30_000;

/** A protocol deadline, distinct from a rejected request or an unsafe replay. */
export class TaskRpcTimeout extends TaskFault {
  constructor(readonly method:string) { super('Codex 未及时确认协议操作（' + method + '）。'); }
}

// Provider text may include private account or request data. Expose only recognized status codes.
function accountReadFault(details:unknown):TaskFault {
  const error=wire(details), data=wire(error.data);
  const message=typeof error.message==='string'?error.message:'';
  const http=/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?\s*[:=]?\s*)(401|403|408|429|500|502|503|504)\b/i.exec(message);
  const value=data.statusCode??data.status??http?.[1];
  const status=typeof value==='number'||typeof value==='string'?String(value):'';
  if(['401','403','429','500','502','503'].includes(status))return new TaskFault('Codex 读取账号状态失败（account/read，HTTP '+status+'）。');
  if(['408','504'].includes(status)||/\b(?:timed out|ETIMEDOUT|deadline exceeded)\b/i.test(message))return new TaskRpcTimeout('account/read');
  const code=typeof error.code==='number' && Number.isInteger(error.code) && error.code>=-32768 && error.code<=-32000
    ? '，RPC '+error.code:'';
  return new TaskFault('Codex 未能读取账号状态（account/read'+code+'）。');
}

/** Local JSON lines only. Server requests may overlap each other or the turn/start acknowledgement. */
export class TaskRpc {
  onNotice?: (method: string, params: Wire) => void;
  onRequest?: (method: string, params: Wire) => Promise<ServerReply>;
  interrupt?: {threadId: string; turnId: string};
  private serial = 0;
  private chunks: Buffer[] = [];
  private size = 0;
  private fault?: TaskFault;
  private reject!: (e: TaskFault) => void;
  private readonly failure = new Promise<never>((_, reject) => { this.reject = reject; });
  private readonly closed: Promise<void>;
  private readonly pending = new Map<number, {method: string; done: (v: Wire) => void; failed: (e: Error) => void}>();
  private readonly requests = new Set<Promise<void>>();
  private readonly abort = () => this.fail(new TaskFault('原生任务已取消。'));
  constructor(private readonly child: Child, private readonly signal?: AbortSignal) {
    void this.failure.catch(() => undefined);
    const disconnected = () => this.fail(new TaskFault('Codex 原生连接在完成前中断。'));
    this.closed = new Promise(resolve => child.once('close', () => { disconnected(); resolve(); }));
    child.on('error', disconnected);
    child.stdin.on('error', disconnected);
    child.stdout.on('error', disconnected);
    child.stdout.on('end', disconnected);
    child.stdout.on('data', (chunk: Buffer) => {
      try { this.receive(chunk); }
      catch (e) { this.fail(e instanceof TaskFault ? e : new TaskFault('Codex 返回的协议记录无效。')); }
    });
    signal?.addEventListener('abort', this.abort, {once: true});
    if (signal?.aborted) this.abort();
  }
  fail(e: TaskFault) {
    if (this.fault) return;
    this.fault = e;
    this.chunks = [];
    this.reject(e);
    for (const request of this.pending.values()) request.failed(e);
  }
  private send(message: Wire) { this.child.stdin.write(JSON.stringify(message) + '\n'); }
  private receive(data: Buffer) {
    for (let offset = 0; offset < data.length && !this.fault;) {
      const newline = data.indexOf(10, offset);
      const part = data.subarray(offset, newline < 0 ? data.length : newline);
      this.size += part.length;
      if (this.size > maxFrame) throw new TaskFault('Codex 协议记录超过 32 MiB。');
      this.chunks.push(part);
      if (newline < 0) return;
      const line = Buffer.concat(this.chunks, this.size).toString('utf8');
      this.chunks = []; this.size = 0; offset = newline + 1;
      if (line.trim()) this.message(JSON.parse(line));
    }
  }
  private message(msg: Wire) {
    if (typeof msg.method === 'string') {
      if (msg.id === undefined) { this.onNotice?.(msg.method, wire(msg.params)); return; }
      const id = msg.id;
      if (typeof id !== 'string' && typeof id !== 'number') throw new TaskFault('Codex 请求编号无效。');
      const handle = async () => {
        const response = await this.onRequest?.(msg.method as string, wire(msg.params)) ??
          {error: {code: -32601, message: 'Unsupported client request'}, stop: new TaskFault('Codex 需要当前工单尚未授权的客户端操作。')};
        if (this.fault) return;
        this.send('result' in response ? {id, result: response.result} : {id, error: response.error});
        if (response.stop) this.fail(response.stop);
      };
      const task = handle().catch(e => this.fail(e instanceof TaskFault ? e : new TaskFault('Codex 的客户端请求未能完成。')));
      this.requests.add(task);
      void task.finally(() => this.requests.delete(task));
      return;
    }
    const req = typeof msg.id === 'number' && this.pending.get(msg.id);
    if (!req) return;
    if (msg.error != null && req.method==='account/read') req.failed(accountReadFault(msg.error));
    else if (msg.error != null || !object(msg.result)) req.failed(new TaskFault('Codex 未能完成协议操作（' + req.method + '）。'));
    else req.done(msg.result);
  }
  async call(method: string, params: Wire): Promise<Wire> {
    if (this.fault) throw this.fault;
    const id = ++this.serial;
    const timer = setTimeout(() => this.fail(new TaskRpcTimeout(method)), timeoutMs);
    try {
      return await new Promise<Wire>((done, failed) => {
        this.pending.set(id, {method, done, failed});
        this.send({id, method, params});
      });
    } finally { this.pending.delete(id); clearTimeout(timer); }
  }
  async initialize() {
    checkSignal(this.signal);
    const reply = await this.call('initialize', {clientInfo: {name: 'middleground_native_task', version: '1.0'},
      capabilities: {experimentalApi: true}});
    this.send({method: 'initialized'});
    return reply;
  }
  wait<T>(result: Promise<T>): Promise<T> { return Promise.race([result, this.failure]); }
  async finishRequests() {
    while (this.requests.size) await this.wait(Promise.all(this.requests));
    if (this.fault) throw this.fault;
  }
  private async exited(ms: number) {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([this.closed.then(() => true), new Promise<boolean>(done => {timer = setTimeout(() => done(false), ms);})]); }
    finally { clearTimeout(timer); }
  }
  async close() {
    this.signal?.removeEventListener('abort', this.abort);
    if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      if (this.interrupt) this.send({id: ++this.serial, method: 'turn/interrupt', params: this.interrupt});
      this.child.stdin.end();
    }
    let closed = await this.exited(750);
    const pid = this.child.pid;
    if (pid && process.platform !== 'win32') {
      const stopGroup = (signal: NodeJS.Signals) => {
        try { process.kill(-pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new TaskFault('未能终止本工单的 Codex 进程组。'); }
      };
      if (!closed) { stopGroup('SIGTERM'); closed = await this.exited(350); }
      // The group can outlive its leader, including after a clean app-server exit.
      stopGroup('SIGKILL');
    }
    if (closed) return;
    this.child.kill('SIGKILL');
    this.child.stdin.destroy(); this.child.stdout.destroy();
    await this.exited(500);
  }
}
