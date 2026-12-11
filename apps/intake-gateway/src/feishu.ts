import { createHash } from 'node:crypto';
import { Client } from '@larksuiteoapi/node-sdk';
import { documentRef, fields, historyMessage, normalizeRecall, renderCard, str, type Application } from './feishu-events.js';
import { FeishuResourceError, type Actor, type Attachment, type BinaryResource, type ChannelCard, type Conversation, type FeishuTransport, type HistoryEvent, type IncomingMessage } from './ports.js';

const sendLimit = 30 * 1024 * 1024;
export const markerFor = (uuid: string) => 'r' + createHash('sha256').update(uuid).digest('hex').slice(0, 18);
type Item = Record<string, unknown>;

function permanentResourceFailure(error: unknown): boolean {
  if (error instanceof FeishuResourceError) return true;
  const response = fields(fields(error).response);
  if ([400, 403, 404, 410, 413].includes(Number(response.status))) return true;
  const code = Number(fields(response.data).code ?? fields(error).code);
  return [230005, 230006, 230011, 230027, 230099, 234043, 99991672].includes(code);
}
function assertResponse(code: number | undefined) {
  if (code) throw Object.assign(new Error('飞书 API 请求未成功'), {code});
}
/** Feishu has definitively retired the target message. Network and payload errors remain retryable. */
export function cardEditWindowClosed(error: unknown): boolean {
  const value=fields(error);
  const code=Number(fields(fields(value.response).data).code ?? value.code);
  return [230011,230031,230072,230110].includes(code);
}
function cardContent(card: ChannelCard, marker?: string) {
  let json = JSON.stringify(renderCard(card, marker));
  if (card.markdownAt !== undefined && (Buffer.byteLength(json) > 30 * 1024 || (json.match(/"tag":/g) ?? []).length > 200)) {
    // Preserve the original body and form when mixed content needs too many separate components.
    json = JSON.stringify(renderCard({...card,markdownAt:undefined},marker));
  }
  if (Buffer.byteLength(json) > 30 * 1024) throw new FeishuResourceError('too_large');
  return json;
}
function hasMarker(json: unknown, marker: string): boolean {
  if (!json || typeof json !== 'object') return false;
  const node = fields(json);
  if (node.element_id === marker || node.elementId === marker || node.elementID === marker || (node.tag && node.id === marker)) return true;
  return Object.values(json).some(value => hasMarker(value,marker));
}
function cardHasMarker(content: string, marker: string) {
  try {
    const body = JSON.parse(content);
    const raw = fields(body).json_card;
    return hasMarker(typeof raw === 'string' ? JSON.parse(raw) : body,marker);
  } catch { return false; }
}

export class FeishuApi implements FeishuTransport {
  constructor(private readonly client: Client, private readonly app: Application) {}
  private same(chat: Conversation) {
    if (chat.appId !== this.app.appId || chat.tenantKey !== this.app.tenantKey) throw new Error('飞书应用或租户不匹配。');
  }
  private async send(chat: Conversation, msg_type: 'interactive' | 'file', content: string, uuid: string) {
    this.same(chat);
    const reply = await this.client.im.message.create({params:{receive_id_type:'chat_id'},
      data:{receive_id:chat.chatId,msg_type,content,uuid}});
    assertResponse(reply.code);
    const id = reply.data?.message_id;
    if (!id) throw new Error('飞书尚未返回发送回执。');
    return id;
  }
  sendCard(chat: Conversation, card: ChannelCard, uuid: string) {
    return this.send(chat, 'interactive', cardContent(card,markerFor(uuid)), uuid);
  }
  async openPrivateChat(owner: Actor, uuid: string): Promise<string> {
    this.same(owner);
    const reply=await this.client.im.message.create({params:{receive_id_type:'open_id'},data:{
      receive_id:owner.openId, msg_type:'text', uuid,
      content:JSON.stringify({text:'你已选择私下填写。待补卡将发送到本会话。'}),
    }});
    assertResponse(reply.code);
    if (reply.data?.chat_id) return reply.data.chat_id;
    // When a send is replayed the SDK may return just its original message ID.
    if (reply.data?.message_id) {
      const message=await this.client.im.message.get({path:{message_id:reply.data.message_id}});
      assertResponse(message.code);
      const item=message.data?.items?.find(m=>m.message_id===reply.data!.message_id);
      if (item?.chat_id) return item.chat_id;
    }
    throw new Error('飞书尚未返回发起人单聊的会话标识。');
  }
  async updateCard(chat: Conversation, messageId: string, card: ChannelCard) {
    this.same(chat);
    const reply = await this.client.im.message.patch({path:{message_id:messageId},data:{content:cardContent(card)}});
    assertResponse(reply.code);
  }
  async sendFile(chat: Conversation, file: BinaryResource, uuid: string, beforeSend?: () => Promise<void>) {
    this.same(chat);
    if (file.size !== undefined && file.size > sendLimit) throw new FeishuResourceError('too_large');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.body) {
      size += chunk.length;
      if (size > sendLimit) throw new FeishuResourceError('too_large');
      chunks.push(Buffer.from(chunk));
    }
    if (file.size !== undefined && file.size !== size) throw new Error('交付文件大小与清单不符。');
    const upload = await this.client.im.file.create({data:{file_type:'stream',file_name:file.filename,file:Buffer.concat(chunks,size)}});
    if (!upload?.file_key) throw new Error('飞书未接收文件。');
    await beforeSend?.();
    return this.send(chat, 'file', JSON.stringify({file_key:upload.file_key}), uuid);
  }
  async getResource(message: IncomingMessage, attachment: Attachment): Promise<BinaryResource> {
    this.same(message);
    if (!message.attachments.some(a => a.kind === attachment.kind && a.key === attachment.key)) throw new FeishuResourceError('unavailable');
    try {
      const file = await this.client.im.messageResource.get({path:{message_id:message.messageId, file_key:attachment.key},params:{type:attachment.kind}});
      const length = file.headers?.['content-length'];
      const size = typeof length === 'string' && /^\d+$/.test(length) ? Number(length) : undefined;
      const mimeType = str(file.headers?.['content-type']).split(';')[0].trim().toLowerCase() || 'application/octet-stream';
      const imageTypes: Record<string,string> = {'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','image/gif':'.gif','image/bmp':'.bmp','image/tiff':'.tif'};
      const suffix = attachment.kind === 'image' && !/\.[a-z0-9]{1,8}$/i.test(attachment.filename) ? imageTypes[mimeType] : undefined;
      return {filename:attachment.filename + (suffix ?? ''),mimeType,size,body:file.getReadableStream()};
    } catch (error) {
      if (permanentResourceFailure(error)) throw new FeishuResourceError('unavailable');
      throw error;
    }
  }

  async readDocument(actor: Actor, url: string) {
    this.same(actor);
    const ref = documentRef(url);
    if (!ref) return null;
    try {
      let token = ref.token;
      if (ref.type === 'wiki') {
        const node = await this.client.wiki.space.getNode({params:{token}});
        if (node.code || node.data?.node?.obj_type !== 'docx' || !node.data.node.obj_token) return null;
        token = node.data.node.obj_token;
      }
      // Check the actual audience on the document. App readability alone does not establish this.
      const acl = await this.client.drive.permissionMember.list({path:{token},params:{type:'docx'}});
      const memberType = actor.chatType === 'p2p' ? 'openid' : 'openchat';
      const audience = actor.chatType === 'p2p' ? actor.openId : actor.chatId;
      if (acl.code || !acl.data?.items?.some(m => m.member_type === memberType && m.member_id === audience && ['view','edit','full_access'].includes(m.perm))) return null;
      const result = await this.client.docx.document.rawContent({path:{document_id:token}});
      if (result.code || typeof result.data?.content !== 'string') return null;
      const text = result.data.content;
      return {title: text.split('\n').find(s=>s.trim())?.slice(0,100) || '飞书文档', text};
    } catch (error) {
      if (permanentResourceFailure(error) || Number(fields(fields(fields(error).response).data).code) > 0) return null;
      throw error;
    }
  }
  private async list(chat: Conversation, since: string, until: string, thread?: string) {
    this.same(chat);
    const items: Item[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < (thread ? 3 : 10); page++) {
      const reply = await this.client.im.message.list({params:{container_id_type:thread ? 'thread' : 'chat',container_id:thread ?? chat.chatId,
        start_time:String(Math.floor(Date.parse(since)/1000)),end_time:String(Math.ceil(Date.parse(until)/1000)),
        sort_type:'ByCreateTimeAsc',page_size:50,page_token:cursor,card_msg_content_type:'raw_card_content',
        ...(!thread ? {only_thread_root_messages:false} : {})}});
      assertResponse(reply.code);
      items.push(...(reply.data?.items ?? []));
      if (!reply.data?.has_more) return {items,complete:true};
      if (!reply.data.page_token || reply.data.page_token === cursor) break;
      cursor = reply.data.page_token;
    }
    return {items,complete:false};
  }
  async history(chat: Conversation, since: string, until: string, rootMessageIds: string[] = []) {
    try {
      const timeline = await this.list(chat,since,until);
      const rows = new Map(timeline.items.filter(i => i.chat_id === chat.chatId).map(i => [str(i.message_id),i]));
      let complete = timeline.complete;
      if (chat.chatType === 'group') {
        // Native topic chats support flat time filtering. Ordinary chats omit replies from their timeline.
        const metadata = await this.client.im.chat.get({path:{chat_id:chat.chatId}}).catch(() => undefined);
        const flatTopics = metadata?.code === 0 && metadata.data?.chat_mode === 'topic';
        if (!flatTopics) {
          complete = false; // Unobserved older threads may also have new replies.
          const threads = new Set<string>();
          for (const item of rows.values()) if (str(item.thread_id)) threads.add(str(item.thread_id));
          const roots = [...new Set(rootMessageIds)].slice(0,50);
          for (let index = 0; index < roots.length; index += 4) {
            await Promise.all(roots.slice(index,index+4).map(async id => {
              if (rows.has(id)) return;
              try {
                const reply = await this.client.im.message.get({path:{message_id:id}});
                assertResponse(reply.code);
                const root = reply.data?.items?.find(item => item.chat_id === chat.chatId && item.message_id === id);
                if (root?.thread_id) threads.add(root.thread_id);
              } catch (error) { if (!permanentResourceFailure(error)) throw error; }
            }));
          }
          const ids = [...threads].slice(0,50);
          for (let index = 0; index < ids.length; index += 4) {
            await Promise.all(ids.slice(index,index+4).map(async id => {
              try {
                const thread = await this.list(chat,since,until,id);
                for (const item of thread.items) if (item.chat_id === chat.chatId) rows.set(str(item.message_id),item);
              } catch (error) { if (!permanentResourceFailure(error)) throw error; }
            }));
          }
        }
      }
      const events: HistoryEvent[] = [];
      for (const item of rows.values()) {
        if (item.deleted === true) {
          const recall = normalizeRecall({app_id:chat.appId,tenant_key:chat.tenantKey,chat_id:item.chat_id,message_id:item.message_id,
            event_id:'history-recall-' + str(item.message_id),recall_time:item.update_time,create_time:item.create_time},this.app);
          if (recall) events.push({...chat,...recall,kind:'recall'});
        } else {
          const message = historyMessage(item,this.app,chat);
          if (message) events.push(message);
        }
      }
      events.sort((a,b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
      return {events,complete};
    } catch (error) {
      if (permanentResourceFailure(error)) return {events:[],complete:false};
      throw error;
    }
  }
  async currentMessage(source: IncomingMessage) {
    this.same(source);
    try {
      const reply = await this.client.im.message.get({path:{message_id:source.messageId},params:{user_id_type:'open_id'}});
      assertResponse(reply.code);
      const item = reply.data?.items?.find(row => row.message_id === source.messageId);
      if (!item || item.chat_id !== source.chatId) throw new FeishuResourceError('unavailable');
      if (item.deleted === true) return null;
      const message = historyMessage(item,this.app,source);
      if (!message || message.openId !== source.openId) throw new FeishuResourceError('unavailable');
      return message;
    } catch (error) {
      if (permanentResourceFailure(error)) throw new FeishuResourceError('unavailable');
      throw error;
    }
  }
  async reconcileSend(chat: Conversation, uuid: string, attemptedAt: string) {
    const {items} = await this.list(chat,attemptedAt,new Date().toISOString());
    const marker = markerFor(uuid);
    const matches = items.filter(item => {
      const sender = fields(item.sender);
      if (item.deleted || item.chat_id !== chat.chatId || sender.sender_type !== 'app' ||
          ![this.app.appId,this.app.botOpenId].includes(str(sender.id))) return false;
      if (item.uuid === uuid) return true;
      return item.msg_type === 'interactive' && cardHasMarker(str(fields(item.body).content),marker);
    });
    return matches.length === 1 ? str(matches[0].message_id) || null : null;
  }
}
