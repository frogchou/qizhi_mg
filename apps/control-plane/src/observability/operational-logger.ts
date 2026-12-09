export type OperationalLogContext = {
  taskId?: string;
  nodeId?: string;
  instanceId?: string;
  agentId?: string;
  version?: string;
  detail?: Record<string, unknown>;
};

type LoggerOptions = { write?: (line: string) => void; now?: () => Date };

/** JSON logs for journald: correlated, bounded and safe to retain. */
export class OperationalLogger {
  private readonly write: (line: string) => void;
  private readonly now: () => Date;

  public constructor(options: LoggerOptions = {}) {
    this.write = options.write ?? ((line) => console.log(line));
    this.now = options.now ?? (() => new Date());
  }

  public info(component: string, event: string, context: OperationalLogContext = {}): void { this.emit('info', component, event, context); }
  public warn(component: string, event: string, context: OperationalLogContext = {}): void { this.emit('warn', component, event, context); }
  public error(component: string, event: string, context: OperationalLogContext = {}): void { this.emit('error', component, event, context); }

  private emit(level: 'info' | 'warn' | 'error', component: string, event: string, context: OperationalLogContext): void {
    this.write(JSON.stringify({ timestamp: this.now().toISOString(), level, component, event, ...compact(context), detail: redactLogData(context.detail ?? {},true) }));
  }
}

function compact(context: OperationalLogContext): Omit<OperationalLogContext, 'detail'> {
  return Object.fromEntries(Object.entries({ taskId: context.taskId, nodeId: context.nodeId, instanceId: context.instanceId, agentId: context.agentId, version: context.version }).filter(([, value]) => value !== undefined));
}

const secretKey=/(?:api[_-]?key|authorization|password|passwd|passphrase|secret|token|cookie|密码|口令|密钥|秘钥)/i;

// Apply only to telemetry. Keep the original tool arguments, checkpoint and user delivery intact.
export function redactLogText(value:string):string {
  return value.replace(/((?:密码|口令|密钥|秘钥|(?:[\w-]*_)?(?:password|passwd|passphrase|api[_-]?key|access[_-]?token|secret))["']?\s*(?:[:：=]\s*|为\s*|是\s*|\s+))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,，;；]+)/giu,'$1[REDACTED]')
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g,'$1[REDACTED]@');
}
export function redactLogData(value:unknown,bounded=false,depth=0):unknown {
  if(depth>(bounded?6:32))return '[TRUNCATED]';
  if(typeof value==='string'){
    const text=redactLogText(value);
    return bounded&&text.length>2000?text.slice(0,1999)+'…':text;
  }
  if(Array.isArray(value))return (bounded?value.slice(0,50):value).map((item,i)=>
    i>0&&typeof value[i-1]==='string'&&/^--(?:password|passwd|passphrase|api[-_]key|token|secret)$/i.test(value[i-1])
      ?'[REDACTED]':redactLogData(item,bounded,depth+1));
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).map(([key,v])=>[key,secretKey.test(key)?'[REDACTED]':redactLogData(v,bounded,depth+1)]));
}

