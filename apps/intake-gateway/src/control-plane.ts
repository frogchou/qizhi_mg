import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { InteractionRequest } from '../../../packages/agent-protocol/src/index.js';
import { FeishuResourceError, type Actor, type BinaryResource, type Conversation } from './ports.js';

export interface CandidateInput {
  messageId: string;
  openId: string;
  text: string;
  version: string;
  uploadIds?: string[];
  documentUploadIds?: string[];
  linkOnly?: boolean;
}

export interface CreateCommand {
  occurredAt: string;
  bindingId?: string;
  operationKey: string;
  messageId: string;
  goal: string;
  uploadIds: string[];
  documentUploadIds?: string[];
  datasetIds?: string[];
  candidates: CandidateInput[];
}

export interface MaterialCommand {
  version: string;
  taskId: string;
  interactionId: string;
  operationKey: string;
  messageId: string;
  text?: string;
  fields?: Record<string, unknown>;
  uploadIds: string[];
  documentUploadIds?: string[];
  ownerAction?: boolean;
  deferCompletion?: boolean;
  skippedFields?: string[];
  revision?: number;
  privateRef?: string;
  occurredAt?: string;
  linkOnly?: boolean;
}

export interface Interaction {
  id: string;
  title: string;
  fields: string[];
  ownerOnly?: boolean;
  ownerFields?: string[];
  prompt?: string;
  responseSchema?: InteractionRequest['responseSchema'];
  privateOnly?: boolean;
  reviewFiles?: { id: string; filename: string }[];
  suppliedFields?: string[];
}

export interface Delivery {
  id: string;
  kind: 'text' | 'file';
  text?: string;
  filename?: string;
}

export interface TaskStatus {
  taskId: string;
  state: string;
  revision: number;
  reviewId: string | null;
  interactions: Interaction[];
  deliveries: Delivery[];
  /** Full primary items of the review round, or its frozen manifest after authorized release. */
  reviewItems?: Delivery[];
  preview?: string;
  previewFiles?: { id: string; filename: string }[];
}

export interface TaskResult { taskId: string; state: string }
export type GroupCapability = 'available' | 'unverified' | 'mention_only';
type Account = Pick<Conversation, 'appId' | 'tenantKey'>;

export interface ChannelApi {
  identity(actor: Actor, occurredAt?: string): Promise<{ bound: boolean; bindingId?: string }>;
  bind(actor: Actor, codeDigest: string): Promise<void>;
  group(actor: Actor, event: 'seen' | 'join' | 'leave', occurredAt: string, displayName?: string): Promise<boolean>;
  create(actor: Actor, command: CreateCommand): Promise<TaskResult>;
  result(actor: Actor, operationKey: string): Promise<TaskResult | null>;
  upload(actor: Actor, target: string, key: string, file: BinaryResource, privateRef?: string): Promise<string>;
  retract(actor: Actor, messageId: string, version?: string): Promise<void>;
  status(actor: Actor, taskId: string, forDelivery?: boolean): Promise<TaskStatus>;
  question?(actor: Actor, taskId: string, interactionId: string, revision: number, privateRef?: string): Promise<{interaction: Interaction}>;
  openPrivateQuestion?(actor: Actor, taskId: string, interactionId: string, revision: number, dmChatId: string, occurredAt: string): Promise<{privateRef: string}>;
  stop(actor: Actor, taskId: string, revision: number, occurredAt: string): Promise<{ state: 'cancelled' }>;
  material(actor: Actor, command: MaterialCommand): Promise<{ complete: boolean }>;
  review(actor: Actor, decision: { taskId: string; operationKey: string; revision: number; reviewId: string | null; decision: 'accept' | 'revise'; message?: string }): Promise<void>;
  file(actor: Actor, taskId: string, revision: number, delivery: Delivery, preview?: boolean, interactionId?: string, privateRef?: string): Promise<BinaryResource>;
  receipt(actor: Actor, taskId: string, revision: number, deliveryId: string, messageId: string): Promise<void>;
  heartbeat(account: Account, connected: boolean, groupMessages: GroupCapability, details: string[]): Promise<void>;
  listActive(account: Account, after?: string): Promise<{ items: (Actor & { taskId: string })[]; next?: string }>;
}

export class ChannelApiError extends Error {
  constructor(readonly status: number) { super(`Channel API HTTP ${status}`); }
}

/** Limit bytes as the HTTP client consumes them, including resources without Content-Length. */
async function* multipart(file: BinaryResource, boundary: string, limit: number) {
  const filename = file.filename.replace(/[\u0000-\u001f\u007f"\\/]/g, '_').slice(0, 240) || 'attachment';
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType) ? file.mimeType : 'application/octet-stream';
  yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}\r\nContent-Type: ${mime}\r\n\r\n`);
  let size = 0;
  for await (const chunk of file.body) {
    size += chunk.byteLength;
    if (size > limit) throw new FeishuResourceError('too_large');
    yield chunk;
  }
  if (file.size !== undefined && size !== file.size) throw new Error('Incomplete source response');
  yield Buffer.from(`\r\n--${boundary}--\r\n`);
}

export class HttpChannelApi implements ChannelApi {
  constructor(private readonly base: string, private readonly token: string, private readonly maxFileBytes = 100 * 1024 * 1024) {}

  private async request(operation: string, init: RequestInit, timeoutMs = 30_000) {
    const response = await fetch(`${this.base.replace(/\/$/, '')}/v1/intake/feishu/${operation}`, {
      ...init, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { ...init.headers, authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ChannelApiError(response.status);
    }
    return response;
  }

  private async json<T>(operation: string, body: object): Promise<T> {
    const response = await this.request(operation, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return response.json() as Promise<T>;
  }

  scheduledNext(account:{appId:string;tenantKey:string}) {
    return this.json<{message:import('./scheduled.js').ScheduledMessage|null}>('scheduled/next',account);
  }
  scheduledFinish(result:{appId:string;tenantKey:string;id:string;outcome:string;receipt?:string}) {
    return this.json<{recorded:boolean}>('scheduled/finish',result);
  }
  identity(actor: Actor, occurredAt?: string) { return this.json<{ bound: boolean; bindingId?: string }>('identity', { ...actor, occurredAt }); }
  async bind(actor: Actor, codeDigest: string) { await this.json('bind', { ...actor, codeDigest }); }
  async group(actor: Actor, event: 'seen' | 'join' | 'leave', occurredAt: string, displayName?: string) {
    return (await this.json<{ active: boolean }>('group', { ...actor, event, occurredAt, displayName })).active;
  }
  create(actor: Actor, command: CreateCommand) { return this.json<TaskResult>('create', { ...actor, ...command }); }
  async result(actor: Actor, operationKey: string) { return (await this.json<{ result: TaskResult | null }>('result', { ...actor, operationKey })).result; }
  async retract(actor: Actor, messageId: string, version?: string) { await this.json('retract', { ...actor, messageId, version }); }
  status(actor: Actor, taskId: string, forDelivery = false) { return this.json<TaskStatus>('status', { ...actor, taskId, forDelivery }); }
  question(actor: Actor, taskId: string, interactionId: string, revision: number, privateRef?: string) {
    return this.json<{interaction:Interaction}>('question',{...actor,taskId,interactionId,revision,privateRef});
  }
  openPrivateQuestion(actor: Actor, taskId: string, interactionId: string, revision: number, dmChatId: string, occurredAt: string) {
    return this.json<{privateRef:string}>('private-question',{...actor,taskId,interactionId,revision,dmChatId,occurredAt});
  }
  stop(actor: Actor, taskId: string, revision: number, occurredAt: string) {
    return this.json<{ state: 'cancelled' }>('stop', { ...actor, taskId, revision, occurredAt });
  }
  material(actor: Actor, command: MaterialCommand) { return this.json<{ complete: boolean }>('material', { ...actor, ...command }); }
  async review(actor: Actor, decision: Parameters<ChannelApi['review']>[1]) { await this.json('review', { ...actor, ...decision }); }

  async upload(actor: Actor, target: string, key: string, file: BinaryResource, privateRef?: string) {
    if (file.size !== undefined && file.size > this.maxFileBytes) throw new FeishuResourceError('too_large');
    const boundary = 'qizhi-' + randomUUID();
    const init = {
      headers: {
        'content-type': 'multipart/form-data; boundary=' + boundary, 'x-feishu-app-id': actor.appId,
        'x-feishu-tenant-key': actor.tenantKey, 'x-feishu-chat-id': actor.chatId, 'x-feishu-chat-type': actor.chatType,
        'x-feishu-open-id': actor.openId, 'x-feishu-target': target, 'x-feishu-upload-key': key,
        ...(privateRef ? {'x-feishu-private-ref':privateRef} : {}),
      },
      body: Readable.toWeb(Readable.from(multipart(file, boundary, this.maxFileBytes))) as ReadableStream<Uint8Array>,
      duplex: 'half',
    } as RequestInit;
    try {
      const response = await this.request('upload', init, 180_000);
      return ((await response.json()) as { uploadId: string }).uploadId;
    } catch (error) {
      if (error instanceof Error && error.cause instanceof FeishuResourceError) throw error.cause;
      if (error instanceof ChannelApiError && error.status === 413) throw new FeishuResourceError('too_large');
      if (error instanceof ChannelApiError && [400,415,422].includes(error.status)) throw new FeishuResourceError('unavailable');
      throw error;
    }
  }

  async file(actor: Actor, taskId: string, revision: number, delivery: Delivery, preview = false, interactionId?: string, privateRef?: string) {
    const response = await this.request('file', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...actor, taskId, revision, deliveryId: delivery.id, preview, interactionId, privateRef }),
    }, 180_000);
    if (!response.body) throw new Error('Missing delivery body');
    const length = response.headers.get('content-length');
    return {
      body: Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      filename: delivery.filename || '交付文件',
      mimeType: response.headers.get('content-type') || 'application/octet-stream',
      size: length === null ? undefined : Number(length),
    };
  }
  async receipt(actor: Actor, taskId: string, revision: number, deliveryId: string, messageId: string) {
    await this.json('receipt', { ...actor, taskId, revision, deliveryId, messageId });
  }
  async heartbeat(account: Account, connected: boolean, groupMessages: GroupCapability, details: string[]) {
    await this.json('heartbeat', { ...account, connected, groupMessages, details });
  }
  listActive(account: Account, after?: string) {
    return this.json<{ items: (Actor & { taskId: string })[]; next?: string }>('list-active', { ...account, after, limit: 100 });
  }
}
