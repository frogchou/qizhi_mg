import type { TransactionWorkClient } from '../../agent-protocol/src/transaction-work-files.js';

export type NativeTaskEvent = {
  stage: string; message: string; threadId?: string; turnId?: string; itemId?: string; tool?: string; itemType?: string;
  scriptExecution?: {path:string;sha256:string;exitCode:number};
  scriptIssue?: {path?:string;code:'invalid_arguments'|'execution_unconfirmed'|'exit_unconfirmed'};
};
export type NativePackageScript = {path:string;sha256:string;content:string};
export type NativeTransactionFiles = {
  transactionId:string;
  list(cursor?:string):Promise<{items:{fileId:string;path:string;title:string;sizeBytes:number;sha256:string;source:string}[];nextCursor:string|null}>;
  memory(cursor?:string):Promise<{items:Record<string,unknown>[];nextCursor:string|null}>;
  read(fileId:string,maxBytes?:number):Promise<{path:string;sha256:string;bytes:Buffer}>;
};
export type NativeTaskTool = {
  name: string; description: string; inputSchema: Record<string, unknown>;
  invoke(input: Record<string, unknown>, callId: string): Promise<unknown>;
  onInvalidArguments?(callId: string): void;
};
export type NativeTaskInput = {
  workspacePath: string; prompt: string; allowImage?: boolean; signal?: AbortSignal;
  files?: {path: string; bytes: Buffer}[];
  packageScripts?: NativePackageScript[];
  skillAssets?: ReadonlyMap<string,Buffer>;
  transactionFiles?:NativeTransactionFiles;
  transactionWork?:TransactionWorkClient;
  skills?: {id: string; version: string; content: string; files?: {path: string; sha256: string; contentBase64: string}[]}[];
  tools?: NativeTaskTool[];
  onEvent?: (event: NativeTaskEvent) => void | Promise<void>;
};
export type NativeTaskFile = {
  name: string; bytes: Buffer; mediaType: string; nativeImage?: {threadId: string; turnId: string; itemId: string; sourcePathSha256?: string};
};
export type NativeTaskResult = {text: string; threadId: string; turnId: string; files: NativeTaskFile[]};
export type Wire = Record<string, unknown>;
export const object = (v: unknown): v is Wire => !!v && typeof v === 'object' && !Array.isArray(v);
export const wire = (v: unknown): Wire => object(v) ? v : {};

/** Only fixed, operator-facing errors and validated IDs cross the provider boundary. */
export class TaskFault extends Error {}
export class NativeTaskError extends Error {
  constructor(message: string, readonly retrySafe: boolean) { super(message); this.name = 'NativeTaskError'; }
}
export function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new TaskFault('原生任务已取消。');
}
/** The provider turn completed before the local output collector failed. */
export class NativeTaskArchiveError extends NativeTaskError {
  constructor(reason: string, readonly completedText: string) {
    super('交付文件归档失败：' + reason, false);
  }
}
