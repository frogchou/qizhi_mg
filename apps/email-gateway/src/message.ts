import { createHash, randomUUID } from 'node:crypto';
import { convert } from 'html-to-text';
import { dkimVerify } from 'mailauth/lib/dkim/verify';
import { simpleParser, type ParsedMail } from 'mailparser';
import MarkdownIt from 'markdown-it';
import nodemailer from 'nodemailer';
import type { DKIMVerifyOptions } from 'mailauth/lib/types';
import { mailboxAddress } from '../../../packages/email-address.js';

export { mailboxAddress };

export interface MailAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
  inline?: boolean;
}

export interface IncomingMail {
  from: string;
  subject: string;
  text: string;
  messageId: string;
  references: string[];
  receivedAt: string;
  verifiedSender: boolean;
  attachments: MailAttachment[];
}

export interface RejectedMail {
  from: string;
  receivedAt: string;
  messageId: string;
  reason: 'too-large' | 'invalid';
}

interface Identity {
  from: string;
  messageId?: string;
}

export type OutgoingMail = {
  to: string;
  subject: string;
  markdown: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: MailAttachment[];
};

export interface MessageLimits {
  maxMessageBytes: number;
  maxAttachmentBytes: number;
  maxAttachments: number;
}

interface ParseOptions {
  account: string;
  receivedAt: string;
  limits?: MessageLimits;
  resolver?: DKIMVerifyOptions['resolver'];
  reject?: (reason: RejectedMail['reason'], identity?: Identity) => Promise<void>;
}

export const defaultMessageLimits: MessageLimits = {
  maxMessageBytes: 25 * 1024 * 1024,
  maxAttachmentBytes: 12 * 1024 * 1024,
  maxAttachments: 12,
};

const idPattern = /^<[^<>\s@\x00-\x1f\x7f]+@[^<>\s@\x00-\x1f\x7f]+>$/;
function validId(id: string | undefined): id is string {
  return !!id && id.length <= 250 && idPattern.test(id);
}

function replyReferences(mail: ParsedMail): string[] {
  const result = new Set<string>();
  for (const header of [mail.references, mail.inReplyTo].flat()) {
    for (const id of (header || '').match(/<[^<>\s]+>/g) || []) {
      if (validId(id)) {
        result.delete(id);
        result.add(id);
      }
    }
  }
  return [...result].slice(-50);
}

function isAutomatic(mail: ParsedMail, from: string, account: string): boolean {
  const lines = mail.headerLines;
  const contentType = mail.headers.get('content-type');
  return from.toLowerCase() === account.toLowerCase() ||
    /^(?:no[.-]?reply|do[.-]?not[.-]?reply|mailer-daemon|postmaster)@/i.test(from) ||
    lines.some(({key, line}) => {
      const value = line.slice(line.indexOf(':') + 1).trim();
      if (key === 'auto-submitted') return !/^no(?:\s*;|$)/i.test(value);
      if (key === 'return-path') return /^<\s*>$/.test(value);
      if (key === 'precedence') return /^(?:bulk|list|junk|auto_reply)\b/i.test(value);
      if (key === 'list-id') return true;
      if (key === 'x-spam-flag' || key === 'x-spam-status') return /^yes\b/i.test(value);
      return ['x-autoreply','x-autorespond'].includes(key) && !/^(?:no|false|0)$/i.test(value);
    }) ||
    (!!contentType && typeof contentType === 'object' && 'value' in contentType &&
      /^(?:multipart\/report|message\/(?:delivery-status|disposition-notification))$/i.test(String(contentType.value)));
}

export const identityHeaders = ['from','message-id','auto-submitted','return-path','precedence','list-id',
  'x-autoreply','x-autorespond','x-spam-flag','x-spam-status','content-type'];

function humanIdentity(mail: ParsedMail, account: string): Identity | null {
  if (mail.headerLines.filter(({key}) => key === 'from').length !== 1 || mail.from?.value.length !== 1) return null;
  const from = mailboxAddress(mail.from.value[0].address);
  if (!from || isAutomatic(mail, from, account)) return null;
  return {from, messageId:validId(mail.messageId) ? mail.messageId : undefined};
}

// For a rejected body only this selected, body-free subset of MIME headers is downloaded.
export async function readHeaderIdentity(headers: Buffer, account: string): Promise<Identity | null> {
  try {
    return humanIdentity(await simpleParser(headers, {maxHeadSize:256 * 1024, maxChildNodes:1}), account);
  } catch {
    return null;
  }
}

const authoritativeHeaders = new Set(['from', 'to', 'cc', 'subject', 'message-id', 'references', 'in-reply-to',
  'mime-version', 'content-type', 'content-transfer-encoding', 'content-disposition']);
async function verifiedSender(raw: Buffer, mail: ParsedMail, from: string, options: ParseOptions): Promise<boolean> {
  // A signed message to another recipient can also reach this inbox through forwarding.
  const addressedToIntake = [mail.to, mail.cc].flat().some(list => list?.value.some(
    recipient => mailboxAddress(recipient.address)?.toLowerCase() === options.account.toLowerCase()));
  if (!addressedToIntake || !mail.headers.has('dkim-signature') || !mail.headers.has('subject') || !validId(mail.messageId)) return false;
  const required = mail.headerLines.map(({key}) => key).filter(key => authoritativeHeaders.has(key));
  if (new Set(required).size !== required.length) return false;
  try {
    const result = await dkimVerify(raw, { resolver:options.resolver, strict: true, maxSignatures: 8 });
    if (result.fromSyntax !== 'valid' || result.headerFrom.length !== 1 ||
        mailboxAddress(result.headerFrom[0]) !== from) return false;
    const domain = from.slice(from.lastIndexOf('@') + 1);
    return result.results.some(signature => {
      if (signature.status.result !== 'pass' || signature.signingDomain?.toLowerCase() !== domain ||
          signature.signatureTimeValid === false || signature.canonBodyLengthLimited) return false;
      const signed = new Set(signature.signingHeaders?.headers.map(line => line.slice(0, line.indexOf(':')).toLowerCase()));
      return required.every(name => signed.has(name));
    });
  } catch {
    // A verification or DNS failure takes the normal mailbox-challenge path.
    return false;
  }
}

const mobileSignature = /^(?:sent from my (?:iphone|ipad|android(?: device)?)|发自我的\s*(?:iphone|ipad|安卓手机)|从我的\s*(?:iphone|ipad)\s*发送|发自网易邮箱大师|(?:get|获取)\s*outlook\s+for\s+(?:ios|android)(?:\s*[\[<]https?:\/\/[^\s]+[\]>])?)[.。!！]?$/i;

function readBody(mail: ParsedMail, isReply: boolean, limits: MessageLimits): string {
  let text = mail.text?.trim() ?? '';
  if (!text && mail.html) {
    const mark = randomUUID();
    const history = 'original-' + mark, truncated = 'truncated-' + mark;
    const ignore = ['.gmail_quote', '.gmail_attr', '.moz-cite-prefix', '.gmail_signature', '#AppleMailSignature', '#Signature', '#signature'];
    const quoteSelectors = isReply ? [
      ...ignore.map(selector => ({selector, format:'skip'})),
      {selector:'blockquote[type=cite]', format:'blockString', options:{string:'>'}},
      ...['#divRplyFwdMsg','#x_divRplyFwdMsg'].map(selector => ({selector, format:'blockString', options:{string:history}})),
    ] : [];
    const converted = convert(mail.html, {
      wordwrap:false, limits:{maxInputLength:limits.maxMessageBytes, maxDepth:128, ellipsis:truncated},
      selectors:[{selector:'img', format:'skip'}, ...quoteSelectors],
    });
    if (converted.includes(truncated)) throw new RangeError('HTML structure exceeds parsing limit');
    text = converted.split(history, 1)[0].trim();
  }
  if (!isReply) return text;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^--[ \u00a0]$/.test(lines[i]) || (line.length < 512 && mobileSignature.test(line))) break;
    if (/^>/.test(line)) continue;
    if (line.length < 2048 && /^(?:On .+ wrote:|在.+写道[：:]|.+于.+写道[：:])$/i.test(line) &&
        /^\s*>/.test(lines.slice(i + 1, i + 4).join('\n'))) continue;
    const labelledHistory = /^[-_]{2,}\s*(?:original message|原始邮件|邮件原文|原邮件)\s*[-_]{2,}$/i.test(line);
    if (labelledHistory || /^[-_]{4,}$/.test(line)) {
      const headers = lines.slice(i + 1, i + 10).map(next => next.trim()).filter(Boolean);
      if (labelledHistory && headers.filter(next => /^(?:From|Sent|To|Subject|发件人|发送时间|收件人|主题)\s*[：:]/i.test(next)).length >= 2) break;
      if (/^(?:From|发件人|寄件者)\s*[：:]/i.test(headers[0] ?? '') &&
          headers.some(next => /^(?:Sent|Date|发送时间|傳送時間|寄件日期)\s*[：:]/i.test(next)) &&
          headers.some(next => /^(?:To|Subject|收件人|收件者|主题|主旨)\s*[：:]/i.test(next))) break;
    }
    kept.push(lines[i]);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function safeFilename(filename: string | undefined, fallback: string): string {
  const leaf = filename?.split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').trim().normalize('NFC');
  if (!leaf || /^\.+$/.test(leaf)) return fallback;
  const maxBytes = 240;
  if (Buffer.byteLength(leaf) <= maxBytes) return leaf;
  const suffix = leaf.match(/(?:\.[\p{L}\p{N}]{1,12}){1,3}$/u)?.[0] ?? '';
  const stem = leaf.slice(0, leaf.length - suffix.length);
  const hash = createHash('sha256').update(stem).digest('hex').slice(0,8);
  const end = '-' + hash + suffix;
  let remaining = maxBytes - Buffer.byteLength(end), prefix = '';
  for (const character of stem) {
    const size = Buffer.byteLength(character);
    if (size > remaining) break;
    prefix += character;
    remaining -= size;
  }
  return prefix + end;
}

function safeContentType(type: string): string {
  return type.length <= 150 && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type) ? type : 'application/octet-stream';
}

export async function parseIncoming(raw: Buffer, options: ParseOptions): Promise<IncomingMail | null> {
  const limits = options.limits ?? defaultMessageLimits;
  if (raw.length > limits.maxMessageBytes) {
    await options.reject?.('too-large');
    return null;
  }
  let parsed: ParsedMail;
  try {
    parsed = await simpleParser(raw, {
      skipTextToHtml:true, skipHtmlToText:true, skipImageLinks:true, keepCidLinks:true,
      ignoreEmbedded:true, checksumAlgo:false, maxHeadSize:256 * 1024, maxChildNodes:256,
    });
  } catch {
    await options.reject?.('invalid');
    return null;
  }
  const identity = humanIdentity(parsed, options.account);
  if (!identity) return null;
  const {from} = identity;
  const subject = parsed.subject ?? '';
  if (subject.length > 1500 || parsed.attachments.length > Math.min(limits.maxAttachments, 64) ||
      parsed.attachments.some(file => file.content.length > limits.maxAttachmentBytes)) {
    await options.reject?.('too-large', identity);
    return null;
  }
  const references = replyReferences(parsed);
  const isReply = references.length > 0 || /^\s*(?:re|回复|答复|回覆)\s*[：:]/i.test(subject);
  let text: string;
  try {text = readBody(parsed, isReply, limits);}
  catch (error) {
    await options.reject?.(error instanceof RangeError ? 'too-large' : 'invalid', identity);
    return null;
  }
  if (text.length > 1_000_000 || /[\r\n\x00]/.test(subject) || text.includes('\x00')) {
    await options.reject?.(text.length > 1_000_000 ? 'too-large' : 'invalid', identity);
    return null;
  }
  return {
    from, subject, references, text, receivedAt:options.receivedAt,
    messageId:identity.messageId ?? '<' + createHash('sha256').update(raw).digest('hex') + '@inbound.invalid>',
    verifiedSender:await verifiedSender(raw, parsed, from, options),
    attachments:parsed.attachments.map((file, i) => ({
      filename:safeFilename(file.filename, 'attachment-' + (i + 1)), contentType:safeContentType(file.contentType), content:file.content,
      ...(file.cid && /^image\//i.test(file.contentType) &&
        (file.contentDisposition==='inline' || (!file.contentDisposition && file.related)) ? {inline:true} : {}),
    })),
  };
}

const markdown = new MarkdownIt({html:false, linkify:false, breaks:true});
markdown.validateLink = href => /^(?:https?:\/\/|mailto:)/i.test(href);
markdown.renderer.rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i].content);
for (const [name, style] of Object.entries({
  table_open:'border-collapse:collapse;margin:12px 0',
  th_open:'border:1px solid #ccd2d8;padding:6px 10px;background:#f3f5f7',
  td_open:'border:1px solid #ccd2d8;padding:6px 10px',
  blockquote_open:'margin:12px 0;padding-left:12px;border-left:3px solid #ccd2d8',
})) {
  markdown.renderer.rules[name] = (tokens, i, options, _env, renderer) => {
    const previous = tokens[i].attrGet('style');
    tokens[i].attrSet('style', previous ? previous + ';' + style : style);
    return renderer.renderToken(tokens, i, options);
  };
}
const composer = nodemailer.createTransport({streamTransport:true, buffer:true, newline:'windows',
  disableFileAccess:true, disableUrlAccess:true});

export async function composeOutgoing(account: string, mail: OutgoingMail, limits = defaultMessageLimits) {
  const from = mailboxAddress(account);
  const to = mailboxAddress(mail.to);
  if (!from || !to || !validId(mail.messageId) || (mail.inReplyTo && !validId(mail.inReplyTo)) ||
      mail.references?.some(id => !validId(id)) || /[\r\n\x00]/.test(mail.subject)) throw new Error('Invalid email headers');
  const files = mail.attachments ?? [];
  if (files.length > limits.maxAttachments || Buffer.byteLength(mail.markdown) > limits.maxMessageBytes ||
      files.some(file => !Buffer.isBuffer(file.content) || file.content.length > limits.maxAttachmentBytes) ||
      files.reduce((bytes, file) => bytes + file.content.length, 0) > limits.maxMessageBytes) {
    throw new Error('Email exceeds configured limits or attachment bytes are missing');
  }
  const html = '<div style="font:16px/1.6 Arial,sans-serif;color:#292f35">' + markdown.render(mail.markdown) + '</div>';
  const envelope = {from, to:[to]};
  const result = await composer.sendMail({
    envelope, from:{name:'',address:from}, to:{name:'',address:to},
    subject:mail.subject, messageId:mail.messageId, inReplyTo:mail.inReplyTo, references:mail.references,
    headers:{'Auto-Submitted':'auto-generated','X-Auto-Response-Suppress':'All'},
    html, text:convert(html, {wordwrap:false, limits:{maxInputLength:html.length}}),
    attachments:files.map((file, i) => ({
      filename:safeFilename(file.filename, 'attachment-' + (i + 1)), contentType:safeContentType(file.contentType),
      content:file.content, contentDisposition:'attachment',
    })),
    disableFileAccess:true, disableUrlAccess:true,
  });
  const raw = result.message;
  if (!Buffer.isBuffer(raw) || raw.length > limits.maxMessageBytes) throw new Error('Encoded email exceeds configured size');
  return {envelope, raw};
}
