import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { documentRef, historyMessage, normalizeCallback, normalizeMembership, normalizeMessage, renderCard } from '../../apps/intake-gateway/src/feishu-events';
import { FeishuApi, markerFor } from '../../apps/intake-gateway/src/feishu';
import { bindEvents } from '../../apps/intake-gateway/src/main';
import { reviewPreview } from '../../apps/intake-gateway/src/workflow';

const app = {appId:'cli_test',tenantKey:'tenant-a',botOpenId:'ou_bot'};
const chat = {appId:app.appId,tenantKey:app.tenantKey,chatType:'group' as const,chatId:'oc_a'};
const actor = {...chat,openId:'ou_li'};
const header = {app_id:app.appId,tenant_key:app.tenantKey,event_id:'event-1',create_time:'1765407600000'};
const msg = {message_id:'om_1',chat_type:'group',chat_id:chat.chatId,create_time:header.create_time,
  message_type:'text',content:JSON.stringify({text:'@_user_1 做一张简报'}),mentions:[{key:'@_user_1',id:{open_id:app.botOpenId}}]};
const event = {...header,message:msg,sender:{sender_type:'user',sender_id:{open_id:actor.openId}}};
const client = (mock: object) => mock as ConstructorParameters<typeof FeishuApi>[0];

describe('飞书 SDK 消息、会话与文档适配', () => {
  it('截取较长验收正文时仍给出标题下的段落，并保留完整字符', () => {
    const start='### 核查结果\n\n';
    const first=start+'资'.repeat(2999-start.length);
    const status={taskId:'order',state:'awaiting_review',revision:0,reviewId:'review',interactions:[],deliveries:[],preview:first+'🔎后续说明'};
    const preview=reviewPreview(status);
    expect(preview.lines.slice(1,-1).join('\n')).toBe(first);
    expect(preview.lines.at(-1)).toContain('交付成果');
    expect(preview.markdownAt).toBe(1);
  });
  it('把完整的模型表格交给原生富文本，保留工单号、表单及回调', () => {
    const table = ['| 智能体名称 | 功能 | 用途 |','| --- | --- | --- |',
      ...Array.from({length:12},(_,i)=>`| 第 ${i+1} 项 | **功能** | [资料](https://example.org/source) |`)].join('\n');
    const body = '以下是完整清单。\n\n'+table;
    const card = renderCard({title:'工单待验收',lines:['工单 order · 第 0 版',body],markdownAt:1,
      inputLabel:'修改意见',buttons:[{label:'验收并接收',ref:'accept'}]},'delivery_marker');
    expect(card.body.elements).toMatchObject([
      {tag:'div',element_id:'delivery_marker',text:{tag:'plain_text',content:'工单 order · 第 0 版'}},
      {tag:'markdown',content:body},
      {tag:'form',elements:[{name:'answer'},{behaviors:[{type:'callback',value:{ref:'accept'}}]}]},
    ]);
  });
  it('长卡片按飞书每个富文本组件四张表的上限分段，保留代码中的表格示例', () => {
    const tables=Array.from({length:5},(_,i)=>`| 标题 |\n| --- |\n| 第 ${i+1} 张 |`);
    const code=['```text','| 代码示例 |','| --- |','```'].join('\n');
    const source=[code,...tables].join('\n\n');
    const elements=renderCard({title:'交付',lines:[source],markdownAt:0},'receipt').body.elements;
    expect(elements.map(e=>e.tag)).toEqual(['markdown','markdown']);
    expect(elements[0]).toMatchObject({element_id:'receipt',content:expect.stringContaining(code)});
    expect(String(elements[0].content)).toContain('第 4 张');
    expect(String(elements[1].content)).toContain('第 5 张');
  });
  it('模型文本中的飞书人员标签保持为字面文字，旁边的普通段落仍可排版', () => {
    const src='**说明**\n\n这是用户引用的 <at id=all></at>。';
    const els=renderCard({title:'报告',lines:[src],markdownAt:0}).body.elements;
    expect(els).toMatchObject([{tag:'markdown',content:'**说明**'},{tag:'div',text:{tag:'plain_text',content:'这是用户引用的 <at id=all></at>。'}}]);
  });
  it('从真实发送人及 mentions 识别群需求，对其他应用、租户和机器人消息停止处理', () => {
    expect(normalizeMessage(event,app)).toMatchObject({...actor,messageId:msg.message_id,text:'做一张简报',mentionsBot:true});
    expect(normalizeMessage({...event,message:{...msg,mentions:[]}},app)?.mentionsBot).toBe(false);
    expect(normalizeMessage({...event,tenant_key:'other'},app)).toBeNull();
    expect(normalizeMessage({...event,app_id:'other'},app)).toBeNull();
    expect(normalizeMessage({...event,sender:{...event.sender,sender_type:'app'}},app)).toBeNull();
  });
  it('提取多语富文本的链接和图片，保留消息回复树', () => {
    const url = 'https://example.feishu.cn/docx/abc123';
    const post = {zh_cn:{title:'本季数据',content:[[{tag:'a',text:'底表',href:url},{tag:'img',image_key:'img_1'}]]}};
    const m = normalizeMessage({...event,message:{...msg,message_type:'post',content:JSON.stringify(post),parent_id:'om_q',root_id:'om_task'}},app);
    expect(m).toMatchObject({parentId:'om_q',rootId:'om_task',documentUrls:[url],attachments:[{kind:'image',key:'img_1'}]});
    expect(documentRef('https://example.feishu.cn.example.org/docx/abc123')).toBeNull();
  });
  it('历史对账复用同一消息 ID 和发送人，已删除消息不参与重放', () => {
    const old = {...msg,body:{content:msg.content},msg_type:'text',sender:{id:actor.openId,id_type:'open_id',sender_type:'user'},
      mentions:[{id_type:'open_id',id:app.botOpenId,key:'@_user_1'}]};
    expect(historyMessage(old,app,chat)).toMatchObject({openId:actor.openId,messageId:msg.message_id,mentionsBot:true,text:'做一张简报'});
    expect(historyMessage({...old,deleted:true},app,chat)).toBeNull();
    expect(historyMessage({...old,updated:true},app,chat)?.edited).toBe(true);
  });
  it('用官方长连接调度器接收改名、建单前的撤回和未 @ 群消息',async()=>{
    const gateway = {receive:vi.fn(),conversation:vi.fn().mockResolvedValue(null),recallUnknown:vi.fn()};
    const evidence = vi.fn();
    const dispatcher = bindEvents(gateway,app,evidence);
    const dispatch = (type:string, payload:object) => dispatcher.invoke({schema:'2.0',header:{...header,event_type:type},event:payload},{needCheck:false});
    await dispatch('im.chat.updated_v1',{chat_id:chat.chatId,after_change:{name:'项目二群'}});
    expect(gateway.receive).toHaveBeenCalledWith(expect.objectContaining({change:'rename',displayName:'项目二群',chatId:chat.chatId}));
    await dispatch('im.message.recalled_v1',{chat_id:chat.chatId,message_id:'om_early',recall_time:header.create_time});
    expect(gateway.recallUnknown).toHaveBeenCalledWith(expect.objectContaining({messageId:'om_early',chatId:chat.chatId}));
    await dispatch('im.message.receive_v1',{sender:event.sender,message:{...msg,mentions:[],parent_id:'om_reply'}});
    expect(evidence).not.toHaveBeenCalled();
    await dispatch('im.message.receive_v1',{sender:event.sender,message:{...msg,mentions:[]}});
    expect(evidence).toHaveBeenCalledTimes(1);
  });
  it('在超出发送去重窗口后用本会话本应用的原始卡片标记核对回执', async()=>{
    const uuid = '025e546e-759d-4e3d-a38f-b7b3ca9ccf74';
    const content = JSON.stringify({card_schema:2,json_card:JSON.stringify({body:{elements:[{tag:'div',id:markerFor(uuid),property:{}}]}})});
    const item = {message_id:'om_receipt',chat_id:chat.chatId,msg_type:'interactive',body:{content},sender:{sender_type:'app',id:app.appId}};
    const list = vi.fn().mockResolvedValue({code:0,data:{items:[{...item,chat_id:'other'},{...item,sender:{id:'other',sender_type:'app'}},item]}});
    const api = new FeishuApi(client({im:{message:{list}}}),app);
    expect(await api.reconcileSend(chat,uuid,new Date(0).toISOString())).toBe(item.message_id);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({params:expect.objectContaining({card_msg_content_type:'raw_card_content'})}));
  });
  it('区分已撤回与读取权限不足，发文件前再次检查收件授权', async()=>{
    const get = vi.fn().mockRejectedValueOnce({response:{status:403}}).mockResolvedValue({code:0,data:{items:[{chat_id:chat.chatId,message_id:msg.message_id,deleted:true}]}});
    const send = vi.fn(), upload = vi.fn().mockResolvedValue({file_key:'file_1'});
    const api = new FeishuApi(client({im:{message:{get,create:send},file:{create:upload}}}),app);
    const source = normalizeMessage(event,app)!;
    await expect(api.currentMessage(source)).rejects.toMatchObject({reason:'unavailable'});
    expect(await api.currentMessage(source)).toBeNull();
    await expect(api.sendFile(chat,{filename:'交付.txt',mimeType:'text/plain',body:Readable.from([Buffer.from('ok')])},'uuid',async()=>{throw Error('授权已失效');})).rejects.toThrow('授权已失效');
    expect(upload).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled();
  });
  it('补回旧待补卡话题内的新回复，普通群保留未知旧话题缺口',async()=>{
    const since = new Date(Number(header.create_time)-6000).toISOString(), until = new Date(Number(header.create_time)+6000).toISOString();
    const item = {...msg,message_id:'om_material',body:{content:msg.content},msg_type:'text',sender:{id:actor.openId,id_type:'open_id',sender_type:'user'},parent_id:'om_old'};
    const withdrawn = {...item,message_id:'om_withdrawn',deleted:true,update_time:String(Number(header.create_time)+500)};
    const list = vi.fn().mockImplementation(({params}) => ({code:0,data:{items:params.container_id==='omt_old' ? [item,withdrawn] : []}}));
    const get = vi.fn().mockResolvedValue({code:0,data:{items:[{message_id:'om_old',chat_id:chat.chatId,thread_id:'omt_old'}]}});
    const api = new FeishuApi(client({im:{chat:{get:async()=>({code:0,data:{chat_mode:'group'}})},message:{list,get}}}),app);
    const result = await api.history(chat,since,until,['om_old']);
    expect(result.complete).toBe(false);
    expect(result.events).toMatchObject([{messageId:'om_material',parentId:'om_old'},{kind:'recall',messageId:'om_withdrawn'}]);
    expect(list).toHaveBeenCalledWith({params:expect.objectContaining({container_id_type:'thread',container_id:'omt_old'})});
  });
  it.each([
    ['1796957523', '2026-12-11T02:52:03.000Z'],
    ['1796957523022', '2026-12-11T02:52:03.022Z'],
    ['1796957523022570', '2026-12-11T02:52:03.022Z'],
  ])('将飞书卡片回调时间 %s 转换为 UTC 毫秒', async (createTime, expected) => {
    const callback = {...header, create_time:createTime, context:{open_message_id:'om_card',open_chat_id:chat.chatId},
      operator:{open_id:actor.openId},action:{value:{ref:'progress'}}};
    expect((await normalizeCallback(callback,app,async () => chat))?.occurredAt).toBe(expected);
  });
  it('卡片使用原消息、实际操作者和已记录的会话类型', async () => {
    const cb = {...header,context:{open_message_id:'om_card',open_chat_id:chat.chatId},
      operator:{open_id:'ou_wang'},action:{value:{ref:'opaque'},form_value:{answer:'修改封面'}}};
    expect(await normalizeCallback(cb,app,async () => chat)).toMatchObject({kind:'action',openId:'ou_wang',messageId:'om_card',input:'修改封面',actionRef:'opaque'});
    expect(await normalizeCallback(cb,app,async () => ({...chat,chatId:'other'}))).toBeNull();
    expect(normalizeMembership({...header,chat_id:chat.chatId},app,'leave')).toMatchObject({kind:'membership',change:'leave'});
    const card = renderCard({title:'待修改',lines:['<at id=all>'],buttons:[{label:'提交',ref:'opaque'}],inputLabel:'修改意见'});
    expect(card.body.elements[0]).toMatchObject({text:{tag:'plain_text',content:'<at id=all>'}});
    expect(card.body.elements[1]).toMatchObject({tag:'form',elements:[{name:'answer'},{form_action_type:'submit',behaviors:[{type:'callback',value:{ref:'opaque'}}]}]});
  });
  it('表单回调只从当前交互的 form_value 读取原生控件值', async () => {
    const cb = {...header, context:{open_message_id:'om_question',open_chat_id:chat.chatId},
      operator:{open_id:actor.openId}, action:{tag:'button',name:'submit_0',
        value:{ref:'owner_ref',form_value:{qa_0:'其他值'}}, form_value:{qa_0:'第一行\nhttps://example.com',qa_1:'false'}}};
    expect(await normalizeCallback(cb,app,async () => chat)).toMatchObject({
      kind:'action',actionRef:'owner_ref',formValues:{qa_0:'第一行\nhttps://example.com',qa_1:'false'},
    });
    expect(await normalizeCallback({...cb,context:{...cb.context,open_chat_id:'other'}},app,async () => chat)).toBeNull();
    const malformed = await normalizeCallback({...cb,action:{...cb.action,form_value:['untrusted']}},app,async () => chat);
    expect(malformed).not.toHaveProperty('formValues');
  });
  it('每组原生表单只由自己的按钮提交，状态按钮始终可以单独操作', () => {
    const form = {fields:[{key:'answer',name:'qa_0',kind:'text' as const,label:'你的回答',required:true,
      placeholder:'可输入回答或粘贴链接',maxLength:1000}],button:{label:'提交回答并继续',ref:'owner_ref'}};
    const choice = {key:'decision',name:'qm_1',kind:'select' as const,label:'确认结果',required:true,
      choices:[{label:'同意',value:'confirm'},{label:'不同意',value:'reject'}]};
    const card = renderCard({title:'请补充',lines:['请确认处理方式。'],forms:[form,
      {fields:[choice],button:{label:'提交选择',ref:'choice_ref'}}],buttons:[{label:'查进度',ref:'progress'}]});
    const forms = card.body.elements.filter(e => e.tag === 'form');
    expect(forms).toHaveLength(2);
    expect(forms[0]).toMatchObject({elements:[{tag:'input',name:'qa_0',input_type:'multiline_text',max_length:1000,
      required:true,label:{tag:'plain_text',content:'你的回答'}},
      {tag:'button',form_action_type:'submit',behaviors:[{type:'callback',value:{ref:'owner_ref'}}]}]});
    expect(forms[1]).toMatchObject({elements:[{tag:'div',text:{tag:'plain_text',content:expect.stringContaining('确认结果')}},
      {tag:'select_static',required:true,name:'qm_1',options:[
        {text:{tag:'plain_text',content:'同意'},value:'confirm'}, {text:{tag:'plain_text',content:'不同意'},value:'reject'}]},
      {tag:'button',form_action_type:'submit',behaviors:[{type:'callback',value:{ref:'choice_ref'}}]}]});
    expect((forms[1].elements as object[])[1]).not.toHaveProperty('initial_option');
    expect(card.body.elements.find(e => e.tag === 'button')).not.toHaveProperty('form_action_type');
    const allNames = JSON.stringify(card).match(/"name":"[^"]+"/g) ?? [];
    expect(new Set(allNames).size).toBe(allNames.length);
  });
  it('只有应用和该会话均可读时获取云文档正文', async () => {
    const rawContent = vi.fn().mockResolvedValue({code:0,data:{content:'季度总结\n正文'}});
    const list = vi.fn().mockResolvedValue({code:0,data:{items:[{member_type:'openid',member_id:actor.openId,perm:'view'}]}});
    const api = new FeishuApi(client({docx:{document:{rawContent}},drive:{permissionMember:{list}}}),app);
    const url = 'https://tenant.feishu.cn/docx/abc123';
    expect(await api.readDocument(actor,url)).toBeNull();
    expect(rawContent).not.toHaveBeenCalled();
    expect(await api.readDocument({...actor,chatType:'p2p'},url)).toEqual({title:'季度总结',text:'季度总结\n正文'});
    list.mockResolvedValue({code:0,data:{items:[{member_type:'openchat',member_id:chat.chatId,perm:'view'}]}});
    expect((await api.readDocument(actor,url))?.text).toContain('正文');
  });
});
