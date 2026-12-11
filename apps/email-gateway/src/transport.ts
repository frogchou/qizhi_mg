import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import nodemailer, { type NodemailerError } from 'nodemailer';
import { composeOutgoing, defaultMessageLimits, identityHeaders, mailboxAddress, parseIncoming, readHeaderIdentity,
  type IncomingMail, type OutgoingMail, type RejectedMail, type MessageLimits } from './message';

export type { IncomingMail, OutgoingMail, RejectedMail, MailAttachment, MessageLimits } from './message';
export interface MailTransportConfig {
  account: string;
  authCode: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  cursorPath: string;
  pollMs: number;
  limits: MessageLimits;
}

interface MailCallbacks {
  onMail(mail: IncomingMail): Promise<void>;
  onRejected?(mail: RejectedMail): Promise<void>;
  registered?(from: string, receivedAt: string): Promise<boolean>;
  onError?(error: Error): void;
}

function numberSetting(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1, max = 2_147_483_647): number {
  if (env[key] === undefined || env[key] === '') return fallback;
  const number = Number(env[key]);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error('Invalid ' + key);
  return number;
}

export function readMailTransportConfig(env: NodeJS.ProcessEnv = process.env): MailTransportConfig {
  const account = mailboxAddress(env.EMAIL_ACCOUNT);
  const authCode = env.EMAIL_AUTH_CODE;
  if (!account || !authCode?.trim()) throw new Error('EMAIL_ACCOUNT and EMAIL_AUTH_CODE are required');
  return {
    account, authCode,
    imapHost:env.EMAIL_IMAP_HOST || 'imap.163.com', imapPort:numberSetting(env, 'EMAIL_IMAP_PORT', 993, 1, 65535),
    smtpHost:env.EMAIL_SMTP_HOST || 'smtp.163.com', smtpPort:numberSetting(env, 'EMAIL_SMTP_PORT', 465, 1, 65535),
    cursorPath:env.EMAIL_CURSOR_PATH || '.email-gateway/cursor.json', pollMs:numberSetting(env, 'EMAIL_POLL_MS', 60_000),
    limits:{
      maxMessageBytes:numberSetting(env,'EMAIL_MAX_MESSAGE_BYTES',defaultMessageLimits.maxMessageBytes),
      maxAttachmentBytes:numberSetting(env,'EMAIL_MAX_ATTACHMENT_BYTES',defaultMessageLimits.maxAttachmentBytes),
      maxAttachments:numberSetting(env,'EMAIL_MAX_ATTACHMENTS',defaultMessageLimits.maxAttachments,0),
    },
  };
}

interface Cursor {
  version: 1;
  mailbox: string;
  activatedAt: string;
  uidValidity: string | null;
  lastUid: number;
}

async function writeCursor(path: string, cursor: Cursor, initial = false): Promise<void> {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(cursor) + '\n', {flag:'wx', mode:0o600, flush:true});
    // Publish a complete initial cursor without replacing a concurrent installer's activation time.
    if (initial) await link(tmp, path);
    else await rename(tmp, path);
  } finally {
    await rm(tmp, {force:true});
  }
}

async function openCursor(config: MailTransportConfig): Promise<Cursor> {
  const mailbox = JSON.stringify([config.account, config.imapHost, config.imapPort, 'INBOX']);
  // INTERNALDATE has one-second precision; record activation in the mailbox's time resolution.
  const activatedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  let data: string;
  try {
    data = await readFile(config.cursorPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(dirname(config.cursorPath), {recursive:true, mode:0o700});
    const fresh: Cursor = {version:1, mailbox, activatedAt, uidValidity:null, lastUid:0};
    try {
      await writeCursor(config.cursorPath, fresh, true);
      return fresh;
    } catch (publishError) {
      if ((publishError as NodeJS.ErrnoException).code !== 'EEXIST') throw publishError;
      data = await readFile(config.cursorPath, 'utf8');
    }
  }
  let saved: Cursor | null;
  try {saved = JSON.parse(data);}
  catch {throw new Error('Unreadable email cursor');}
  if (!saved || saved.version !== 1 || saved.mailbox !== mailbox || !Number.isFinite(Date.parse(saved.activatedAt)) ||
      !(saved.uidValidity === null || /^[1-9]\d*$/.test(saved.uidValidity)) ||
      !Number.isInteger(saved.lastUid) || saved.lastUid < 0 || saved.lastUid > 0xffffffff) {
    throw new Error('Invalid cursor or cursor belongs to another mailbox');
  }
  return saved;
}

export class MailSendError extends Error {
  constructor(readonly delivery: 'not-accepted' | 'unknown', readonly retryable: boolean, message: string, cause?: unknown) {
    super(message, {cause});
    this.name = 'MailSendError';
  }
}

function submissionFailure(error: unknown): MailSendError {
  const failure = (error ?? {}) as NodemailerError;
  const code = failure.originalCode ?? failure.code ?? '';
  const response = failure.responseCode ?? 0;
  if (response >= 400 && response < 600) {
    return new MailSendError('not-accepted', response < 500 || response === 503, 'SMTP rejected submission (' + response + ')', error);
  }
  if (failure.code === 'EAUTH' || failure.code === 'EENVELOPE' || failure.code === 'ETLS' ||
      ['CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(code)) {
    return new MailSendError('not-accepted', false, 'SMTP setup or envelope rejected', error);
  }
  if (failure.syscall === 'connect' || failure.syscall === 'getaddrinfo' ||
      ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EDNS'].includes(code) ||
      (failure.timeoutType && failure.timeoutType !== 'SOCKET_TIMEOUT')) {
    return new MailSendError('not-accepted', true, 'SMTP connection could not be established', error);
  }
  // A generic CONN socket error is also used when the final DATA acknowledgement was lost.
  return new MailSendError('unknown', false, 'SMTP delivery acknowledgement unavailable', error);
}

export class MailTransport {
  private initialization?: Promise<void>;
  private worker?: Promise<void>;
  private controller?: AbortController;
  private inboxOpen = false;
  private readonly sending = new Set<Promise<void>>();

  constructor(readonly config: MailTransportConfig, private readonly callbacks: MailCallbacks) {}
  get connected(): boolean {return this.inboxOpen;}

  start(): Promise<void> {
    if (this.initialization) return this.initialization;
    const controller = new AbortController();
    this.controller = controller;
    this.initialization = openCursor(this.config).then(cursor => {
      if (!controller.signal.aborted) this.worker = this.readLoop(cursor, controller.signal);
    }).catch(error => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  async stop(): Promise<void> {
    const started = this.initialization;
    this.inboxOpen = false;
    this.controller?.abort();
    try {
      await started;
      await this.worker;
    } finally {
      await Promise.allSettled([...this.sending]);
      if (this.initialization === started) {
        this.initialization = undefined;
        this.worker = undefined;
        this.controller = undefined;
      }
    }
  }

  send(mail: OutgoingMail): Promise<void> {
    const task = this.submit(mail);
    this.sending.add(task);
    const finished = () => {this.sending.delete(task);};
    void task.then(finished, finished);
    return task;
  }

  private async submit(mail: OutgoingMail): Promise<void> {
    let message: Awaited<ReturnType<typeof composeOutgoing>>;
    try {message = await composeOutgoing(this.config.account, mail, this.config.limits);}
    catch (error) {throw new MailSendError('not-accepted', false, 'Unable to compose outgoing email', error);}
    const smtp = nodemailer.createTransport({
      host:this.config.smtpHost, port:this.config.smtpPort, secure:true, tls:{minVersion:'TLSv1.2', rejectUnauthorized:true},
      auth:{user:this.config.account,pass:this.config.authCode}, disableFileAccess:true, disableUrlAccess:true,
      connectionTimeout:30_000, greetingTimeout:20_000, socketTimeout:90_000,
    });
    let info;
    try {info = await smtp.sendMail(message);}
    catch (error) {throw submissionFailure(error);}
    if (info.accepted?.length !== 1) throw new MailSendError('unknown', false, 'SMTP provided no recipient acknowledgement');
  }

  private async readLoop(cursor: Cursor, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {await this.readConnection(cursor, signal);}
      catch (error) {
        if (!signal.aborted) this.callbacks.onError?.(error instanceof Error ? error : new Error('IMAP read failed'));
      }
      if (!signal.aborted) await delay(Math.min(5_000, this.config.pollMs), undefined, {signal}).catch(() => {});
    }
  }

  private async readConnection(cursor: Cursor, signal: AbortSignal): Promise<void> {
    const {config} = this;
    const literalLimit = Math.max(256 * 1024, config.limits.maxMessageBytes + 1);
    const client = new ImapFlow({
      host:config.imapHost, port:config.imapPort, secure:true, tls:{minVersion:'TLSv1.2', rejectUnauthorized:true},
      auth:{user:config.account,pass:config.authCode}, logger:false, clientInfo:{name:'Middleground Email Intake',version:'1.0'},
      connectionTimeout:30_000, greetingTimeout:20_000, autoIdleDelay:1000,
      maxLiteralSize:literalLimit, maxResponseSize:literalLimit + 1024 * 1024,
    });
    let changes = 0, closed = false;
    let wake: (() => void) | undefined;
    let connectionError: Error | undefined;
    const notify = () => {changes++; wake?.();};
    const disconnected = () => {closed = true; this.inboxOpen = false; notify();};
    const abort = () => {disconnected(); client.close();};
    client.on('close', disconnected);
    client.on('error', error => {connectionError = error; disconnected();});
    client.on('exists', notify);
    signal.addEventListener('abort', abort, {once:true});
    try {
      await client.connect();
      if (closed || signal.aborted) return;
      const inbox = await client.mailboxOpen('INBOX', {readOnly:true});
      if (!inbox.uidValidity || closed || signal.aborted) throw new Error('INBOX has no available UID namespace');
      const validity = inbox.uidValidity.toString();
      this.inboxOpen = true;
      client.on('mailboxOpen', mailbox => {if (mailbox.uidValidity.toString() !== validity) abort();});
      if (cursor.uidValidity !== validity) await this.checkpoint(cursor, validity, 0);
      while (!closed && !signal.aborted) {
        const before = changes;
        // SINCE is a server-local calendar date; widen it, then compare exact INTERNALDATE below.
        const ids = await client.search({
          uid:String(cursor.lastUid + 1) + ':*', since:new Date(Date.parse(cursor.activatedAt) - 2 * 86_400_000),
        }, {uid:true, strict:true});
        if (!Array.isArray(ids)) throw new Error('IMAP search unavailable');
        for (const uid of ids.sort((a, b) => a - b)) {
          if (closed || signal.aborted) break;
          // UID n:* may include the last message even when n is greater than the highest UID.
          if (uid <= cursor.lastUid) continue;
          await this.receive(client, cursor, uid);
          await this.checkpoint(cursor, validity, uid);
        }
        // EXISTS, close, or stop might already have arrived while a callback was being awaited.
        if (changes === before && !closed && !signal.aborted) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, config.pollMs);
            wake = () => {clearTimeout(timer); resolve();};
          });
          wake = undefined;
        }
      }
      if (!signal.aborted) throw connectionError ?? new Error('IMAP connection closed');
    } finally {
      signal.removeEventListener('abort', abort);
      this.inboxOpen = false;
      client.close();
    }
  }

  private async checkpoint(cursor: Cursor, uidValidity: string, lastUid: number): Promise<void> {
    const next = {...cursor, uidValidity, lastUid};
    await writeCursor(this.config.cursorPath, next);
    Object.assign(cursor, next);
  }

  private async receive(client: ImapFlow, cursor: Cursor, uid: number): Promise<void> {
    const meta = await client.fetchOne(uid, {envelope:true, internalDate:true, size:true, flags:true}, {uid:true});
    if (!meta) return; // Expunged since SEARCH.
    const date = meta.internalDate && new Date(meta.internalDate);
    if (!date || !Number.isFinite(date.getTime()) || typeof meta.size !== 'number') throw new Error('IMAP metadata incomplete');
    const {limits, account} = this.config;
    if (date.getTime() < Date.parse(cursor.activatedAt) || [...meta.flags ?? []].some(flag => /^[$\\]junk$/i.test(flag))) return;
    const from = meta.envelope?.from?.length === 1 ? mailboxAddress(meta.envelope.from[0].address) : undefined;
    if (!from || from.toLowerCase() === account.toLowerCase()) return;
    const receivedAt = date.toISOString();
    if (this.callbacks.registered && !await this.callbacks.registered(from, receivedAt)) return;

    const reject = async (reason: RejectedMail['reason'], identity?: {from:string; messageId?:string}) => {
      if (!this.callbacks.onRejected || !this.callbacks.registered) return;
      if (!identity) {
        const row = await client.fetchOne(uid, {headers:identityHeaders}, {uid:true});
        if (!row) return;
        if (!row.headers) throw new Error('IMAP message headers incomplete');
        identity = await readHeaderIdentity(row.headers, account) ?? undefined;
      }
      if (identity?.from !== from) return;
      const key = JSON.stringify([cursor.mailbox, cursor.uidValidity, uid]);
      const messageId = identity.messageId ?? '<' + createHash('sha256').update(key).digest('hex') + '@rejected.invalid>';
      await this.callbacks.onRejected({from, receivedAt, messageId, reason});
    };
    if (meta.size > limits.maxMessageBytes) {
      await reject('too-large');
      return;
    }
    const content = await client.fetchOne(uid, {source:{start:0, maxLength:limits.maxMessageBytes + 1}}, {uid:true});
    if (!content) return;
    if (!content.source || content.source.length < meta.size) throw new Error('IMAP message download incomplete');
    const mail = await parseIncoming(content.source, {account, receivedAt, limits, reject});
    // The policy lookup was performed for the server's envelope. Dispatch only its matching MIME From.
    if (mail?.from === from) await this.callbacks.onMail(mail);
  }
}
