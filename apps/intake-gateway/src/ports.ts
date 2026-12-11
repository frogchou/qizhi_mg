export interface Conversation {
  appId: string;
  tenantKey: string;
  chatId: string;
  chatType: 'p2p' | 'group';
}

export interface Actor extends Conversation {
  openId: string;
}

export interface Attachment {
  kind: 'image' | 'file';
  key: string;
  filename: string;
}

/** All envelopes are normalized by the verified SDK adapter. Timestamps are ISO 8601. */
export type IncomingEvent =
  | (Actor & {
      kind: 'message'; eventId: string; occurredAt: string; messageId: string;
      text: string; attachments: Attachment[]; documentUrls: string[];
      parentId?: string; rootId?: string; mentionsBot: boolean; fromBot?: boolean; edited?: boolean;
    })
  | (Actor & {
      kind: 'action'; eventId: string; occurredAt: string; messageId: string; actionRef: string;
      input?: string;
      formValues?: Record<string, unknown>;
    })
  | (Conversation & {
      kind: 'membership'; eventId: string; occurredAt: string; change: 'join' | 'leave' | 'rename';
      displayName?: string; openId?: string;
    })
  | (Conversation & {
      kind: 'recall'; eventId: string; occurredAt: string; messageId: string; openId?: string;
    });

export type IncomingMessage = Extract<IncomingEvent, { kind: 'message' }>;
export type HistoryEvent = Extract<IncomingEvent, {kind: 'message' | 'recall'}>;
export type UnscopedRecall = Pick<Conversation, 'appId' | 'tenantKey' | 'chatId'> & { messageId: string; eventId: string; occurredAt: string };

export type QuestionField = { key: string; name: string; label: string; required: boolean } & (
  | { kind: 'select'; choices: {label: string; value: string}[] }
  | { kind: 'text' | 'number' | 'list'; placeholder: string; maxLength: number;
      continuations?: {name: string; maxLength: number}[]; collapseContinuations?: boolean }
);

export interface QuestionForm {
  fields: QuestionField[];
  button: NonNullable<ChannelCard['buttons']>[number];
}

export interface ChannelCard {
  title: string;
  lines: string[];
  /** Position of the model's authorized Markdown body among the literal labels and instructions. */
  markdownAt?: number;
  buttons?: Array<{ label: string; ref: string; style?: 'primary' | 'danger'; confirm?: {title: string; text: string} }>;
  forms?: QuestionForm[];
  /** A Feishu form text input submitted by a button, if supplied. */
  inputLabel?: string;
}

export interface BinaryResource {
  filename: string;
  mimeType: string;
  size?: number;
  body: AsyncIterable<Uint8Array>;
}

/** Resource absence or denied audience proof is recoverable as a link/reference only. */
export class FeishuResourceError extends Error {
  constructor(public readonly reason: 'unavailable' | 'too_large') {
    super(reason);
  }
}

export interface FeishuTransport {
  openPrivateChat?(actor: Actor, uuid: string): Promise<string>;
  sendCard(chat: Conversation, card: ChannelCard, uuid: string): Promise<string>;
  updateCard(chat: Conversation, messageId: string, card: ChannelCard): Promise<void>;
  sendFile(chat: Conversation, file: BinaryResource, uuid: string, beforeSend?: () => Promise<void>): Promise<string>;
  getResource(message: IncomingMessage, attachment: Attachment): Promise<BinaryResource>;
  /** Return null for a verified deletion. Unverifiable access throws FeishuResourceError('unavailable'). */
  currentMessage(source: IncomingMessage): Promise<IncomingMessage | null>;
  /** Return null if both application AND original conversation read access cannot be proved. */
  readDocument(actor: Actor, url: string): Promise<{ title: string; text: string } | null>;
  /** Return a message ID only for a provable original send, otherwise null. */
  reconcileSend(chat: Conversation, uuid: string, attemptedAt: string): Promise<string | null>;
  /** Bounded history, oldest first. complete=false records missing/inaccessible history. */
  history(chat: Conversation, since: string, until: string, rootMessageIds?: string[]): Promise<{ events: HistoryEvent[]; complete: boolean }>;
}

export interface GatewayOptions {
  databaseUrl: string;
  controlPlaneUrl: string;
  serviceToken: string;
  appId: string;
  tenantKey: string;
  candidateTtlDays?: number;
  pollIntervalMs?: number;
  /** Upper bound on a single fetched input. The control plane enforces its own limits. */
  maxFileBytes?: number;
}

export interface Gateway {
  init(): Promise<void>;
  receive(event: IncomingEvent): Promise<void>;
  recallUnknown(event: UnscopedRecall): Promise<void>;
  conversation(chatId: string): Promise<Conversation | null>;
  connected(groupMessages: 'available' | 'unverified' | 'mention_only', details?: string[]): Promise<void>;
  disconnected(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}
