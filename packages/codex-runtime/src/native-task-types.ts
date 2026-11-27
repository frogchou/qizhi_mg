export type NativeTaskEvent = {
  stage: string; message: string; threadId?: string; turnId?: string; itemId?: string; tool?: string; itemType?: string;
};
export type NativeTaskTool = {
  name: string; description: string; inputSchema: Record<string, unknown>;
  invoke(input: Record<string, unknown>, callId: string): Promise<unknown>;
};
export type NativeTaskInput = {
  workspacePath: string; prompt: string; allowImage?: boolean; signal?: AbortSignal;
  files?: {path: string; bytes: Buffer}[];
  skills?: {id: string; version: string; content: string; files?: {path: string; sha256: string; contentBase64: string}[]}[];
  tools?: NativeTaskTool[];
  onEvent?: (event: NativeTaskEvent) => void | Promise<void>;
};
export type NativeTaskFile = {
  name: string; bytes: Buffer; mediaType: string; nativeImage?: {threadId: string; turnId: string; itemId: string};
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
