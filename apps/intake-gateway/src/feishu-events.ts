import type { Attachment, ChannelCard, Conversation, IncomingEvent, IncomingMessage, QuestionField, UnscopedRecall } from './ports.js';
import { markdownElements } from './card-markdown.js';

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
  const rawForm = action.form_value;
  const formValues = rawForm && typeof rawForm === 'object' && !Array.isArray(rawForm) ? Object.fromEntries(Object.entries(rawForm)) : undefined;
  return {...chat, kind: 'action', occurredAt, eventId, messageId, openId, actionRef:ref,
    ...(formValues ? {formValues} : {}), input: str(formValues?.answer) || undefined};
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

const plain = (value: string) => ({tag: 'plain_text', content: value});

function renderButton(button: NonNullable<ChannelCard['buttons']>[number], name: string, submit = false) {
  return {tag:'button', name, type:button.style ?? 'default', text:plain(button.label),
    behaviors:[{type:'callback',value:{ref:button.ref}}], ...(submit ? {form_action_type:'submit'} : {}),
    ...(button.confirm ? {confirm:{title:plain(button.confirm.title),text:plain(button.confirm.text)}} : {})};
}

export function renderQuestionField(field: QuestionField): Fields[] {
  const base = {name:field.name, required:field.required, width:'fill'};
  if (field.kind === 'select') return [
    {tag:'div', text:plain(field.label)},
    {tag:'select_static', ...base, placeholder:plain('请选择'),
      options:field.choices.map(choice => ({text:plain(choice.label),value:choice.value}))},
  ];
  const input = {tag:'input', ...base, label:plain(field.label), placeholder:plain(field.placeholder), max_length:field.maxLength,
    ...(field.kind === 'number' ? {input_type:'text'} : {input_type:'multiline_text',rows:3})};
  const rest = (field.continuations ?? []).map((part,i) => ({...input,name:part.name,required:false,
    label:plain(field.label + '（续 ' + (i+1) + '）'),placeholder:plain('接着上框填写'),max_length:part.maxLength}));
  if (rest.length && field.collapseContinuations) return [input,
    {tag:'collapsible_panel',expanded:false,header:{title:plain('超过 1000 字，可在此续写')},elements:rest}];
  return [input,...rest];
}

export function renderCard(card: ChannelCard, marker?: string) {
  const elements: Fields[] = [];
  const body = card.markdownAt;
  if (body !== undefined && card.lines[body]) {
    if (body > 0) elements.push({tag:'div',text:plain(card.lines.slice(0,body).join('\n'))});
    elements.push(...markdownElements(card.lines[body]));
    if (body+1 < card.lines.length) elements.push({tag:'div',text:plain(card.lines.slice(body+1).join('\n'))});
  } else if (card.lines.length || marker) elements.push({tag:'div',text:plain(card.lines.join('\n') || card.title)});
  if (marker && elements.length) elements[0].element_id = marker;
  for (const [index, form] of (card.forms ?? []).entries()) {
    elements.push({tag:'form', name:'question_' + index, elements:[
      ...form.fields.flatMap(renderQuestionField), renderButton(form.button,'submit_' + index,true)]});
  }
  const buttons = (card.buttons ?? []).map((b,i) => renderButton(b,'action_' + i,!!card.inputLabel));
  if (card.inputLabel) elements.push({tag:'form', name:'reply', elements:[
    {tag:'input',name:'answer',placeholder:plain(card.inputLabel),input_type:'multiline_text'}, ...buttons]});
  else elements.push(...buttons);
  return {schema:'2.0', config:{update_multi:true}, header:{title:plain(card.title)}, body:{elements}};
}
