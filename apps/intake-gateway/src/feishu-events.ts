import type { Attachment, ChannelCard, Conversation, IncomingEvent, IncomingMessage, UnscopedRecall } from './ports.js';

type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function decoded(value: unknown): Fields {
  if (typeof value !== 'string') return fields(value);
  try { return fields(JSON.parse(value)); } catch { return {}; }
}
function iso(value: unknown): string | undefined {
  const epoch = Number(value);
  if (!Number.isFinite(epoch) || epoch <= 0 || epoch > Number.MAX_SAFE_INTEGER) return;
  // Message timestamps can be seconds or milliseconds. Card callbacks also send Unix microseconds.
  let milliseconds = epoch;
  if (epoch < 1e11) milliseconds = epoch * 1000;
  else if (epoch >= 1e14) milliseconds = Math.trunc(epoch / 1000);
  return new Date(milliseconds).toISOString();
}
export function documentRef(raw: string): {type: 'docx' | 'wiki'; token: string} | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)feishu\.cn$/i.test(url.hostname)) return null;
    const match = /^\/(docx|wiki)\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
    return match ? {type: match[1] as 'docx' | 'wiki', token: match[2]} : null;
  } catch { return null; }
}
function content(type: string, raw: unknown) {
  const body = decoded(raw);
  const parts: string[] = [];
  const attachments: Attachment[] = [];
  function attach(kind: 'image' | 'file', key: unknown, filename: unknown) {
    if (typeof key !== 'string' || !key) return;
    const fallback = kind === 'image' ? '群聊图片' : '聊天文件';
    attachments.push({kind, key, filename: (str(filename).split(/[\\/]/).pop() || fallback).replace(/[\x00-\x1f]/g, '_')});
  }
  if (type === 'text') parts.push(str(body.text));
  else if (type === 'image') attach('image', body.image_key, body.file_name);
  else if (type === 'file') attach('file', body.file_key, body.file_name);
  else if (type === 'post') {
    const post = Array.isArray(body.content) ? body : fields(body.zh_cn ?? Object.values(body).find(v => Array.isArray(fields(v).content)));
    if (post.title) parts.push(str(post.title));
    for (const row of Array.isArray(post.content) ? post.content : []) {
      if (!Array.isArray(row)) continue;
      let line = '';
      for (const node of row.map(fields)) {
        if (node.tag === 'text' || node.tag === 'md') line += str(node.text);
        if (node.tag === 'a') line += str(node.text) + ' ' + str(node.href) + ' ';
        if (node.tag === 'img') attach('image', node.image_key, node.file_name);
        if (node.tag === 'media' && node.file_key && node.file_name) attach('file', node.file_key, node.file_name);
      }
      if (line.trim()) parts.push(line.trim());
    }
  }
  const text = parts.join('\n').trim();
  const links = text.match(/https?:\/\/[^\s<>"，。；）)\]]+/g) ?? [];
  return {text, attachments, documentUrls: [...new Set(links.filter(url => documentRef(url)))]};
}

export type Application = {appId: string; tenantKey: string; botOpenId: string};

export function normalizeMessage(raw: unknown, app: Application): IncomingMessage | null {
  const event = fields(raw), message = fields(event.message), sender = fields(event.sender);
  const openId = str(fields(sender.sender_id).open_id);
  const chatType = message.chat_type, chatId = str(message.chat_id), messageId = str(message.message_id);
  if (event.app_id !== app.appId || event.tenant_key !== app.tenantKey || (sender.tenant_key && sender.tenant_key !== app.tenantKey)) return null;
  if (!openId || sender.sender_type !== 'user' || openId === app.botOpenId || !chatId || !messageId || (chatType !== 'p2p' && chatType !== 'group')) return null;
  const occurredAt = iso(message.create_time) ?? iso(event.create_time);
  if (!occurredAt) return null;
  const data = content(str(message.message_type), message.content);
  const mentions = (Array.isArray(message.mentions) ? message.mentions : []).map(fields)
    .filter(m => fields(m.id).open_id === app.botOpenId);
  for (const mention of mentions) if (str(mention.key)) data.text = data.text.replaceAll(str(mention.key), '').trim();
  if (!data.text && !data.attachments.length && !mentions.length) return null;
  return {...data, kind: 'message', appId: app.appId, tenantKey: app.tenantKey, openId, chatId, chatType,
    eventId: str(event.event_id) || messageId, occurredAt, messageId, mentionsBot: mentions.length > 0,
    parentId: str(message.parent_id) || undefined, rootId: str(message.root_id) || undefined};
}

export function normalizeMembership(raw: unknown, app: Application, change: 'join' | 'leave' | 'rename'): IncomingEvent | null {
  const e = fields(raw);
  if (e.app_id !== app.appId || e.tenant_key !== app.tenantKey || !str(e.chat_id) || !str(e.event_id)) return null;
  const occurredAt = iso(e.create_time);
  const displayName = str(change === 'rename' ? fields(e.after_change).name : e.name);
  if (!occurredAt || (change === 'rename' && !displayName)) return null;
  return {kind: 'membership', appId: app.appId, tenantKey: app.tenantKey, chatId: str(e.chat_id), chatType:'group',
    eventId: str(e.event_id), occurredAt, change, displayName: displayName || undefined, openId: str(fields(e.operator_id).open_id) || undefined};
}

export function normalizeRecall(raw: unknown, app: Application): UnscopedRecall | null {
  const event = fields(raw);
  const occurredAt = iso(event.recall_time) ?? iso(event.create_time);
  const chatId = str(event.chat_id), messageId = str(event.message_id), eventId = str(event.event_id);
  if (event.app_id !== app.appId || event.tenant_key !== app.tenantKey || !chatId || !messageId || !eventId || !occurredAt) return null;
  return {appId:app.appId,tenantKey:app.tenantKey,chatId,messageId,eventId,occurredAt};
}
export async function normalizeCallback(raw: unknown, app: Application, lookup: (id: string) => Promise<Conversation | null>): Promise<IncomingEvent | null> {
  const event = fields(raw), operator = fields(event.operator), context = fields(event.context);
  if (event.app_id !== app.appId || event.tenant_key !== app.tenantKey || (operator.tenant_key && operator.tenant_key !== app.tenantKey)) return null;
  const messageId = str(context.open_message_id);
  const chatId = str(context.open_chat_id);
  const occurredAt = iso(event.create_time), eventId = str(event.event_id);
  if (!chatId || !messageId || !occurredAt || !eventId) return null;
  const chat = await lookup(chatId);
  if (!chat || chat.appId !== app.appId || chat.tenantKey !== app.tenantKey || chat.chatId !== chatId) return null;
  const openId = str(operator.open_id), action = fields(event.action);
  const ref = str(fields(action.value).ref);
  if (!openId || !ref) return null;
  return {...chat, kind: 'action', occurredAt, eventId, messageId, openId, actionRef:ref, input:str(fields(action.form_value).answer) || undefined};
}

export function historyMessage(item: Fields, app: Application, chat: Conversation): IncomingMessage | null {
  if (item.deleted || item.chat_id !== chat.chatId) return null;
  const sender = fields(item.sender);
  if (sender.id_type !== 'open_id') return null;
  const mentions = (Array.isArray(item.mentions) ? item.mentions : []).map(fields).map(m => ({key: m.key, id: {open_id: m.id_type === 'open_id' ? m.id : undefined}}));
  const event = normalizeMessage({app_id: app.appId, tenant_key: app.tenantKey, event_id: 'history-' + str(item.message_id),
    sender: {sender_id: {open_id: sender.id}, tenant_key: sender.tenant_key, sender_type: sender.sender_type},
    message: {...item, message_type: item.msg_type, content: fields(item.body).content, chat_type: chat.chatType, mentions}}, app);
  return event && item.updated === true ? {...event, edited: true} : event;
}

export function renderCard(card: ChannelCard, marker?: string) {
  const plain = (value: string) => ({tag: 'plain_text', content: value});
  const elements: Fields[] = [];
  if (card.lines.length || marker) elements.push({tag: 'div', ...(marker ? {element_id: marker} : {}), text: plain(card.lines.join('\n') || card.title)});
  const buttons = (card.buttons ?? []).map((b, i) => ({tag:'button', name:'action_' + i, type:b.style ?? 'default',
    ...(b.confirm ? {confirm:{title:plain(b.confirm.title),text:plain(b.confirm.text)}} : {}),
    text:plain(b.label), behaviors:[{type:'callback',value:{ref:b.ref}}], ...(card.inputLabel ? {form_action_type:'submit'} : {})}));
  if (card.inputLabel) elements.push({tag:'form', name:'reply', elements:[
    {tag:'input',name:'answer',placeholder:plain(card.inputLabel),input_type:'multiline_text'}, ...buttons]});
  else elements.push(...buttons);
  return {schema:'2.0', config:{update_multi:true}, header:{title:plain(card.title)}, body:{elements}};
}
