import fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { HttpChannelApi } from '../../apps/intake-gateway/src/control-plane';
import { FeishuApi } from '../../apps/intake-gateway/src/feishu';

const bot = { appId:'app', tenantKey:'tenant', botOpenId:'ou_bot' };
const group = { appId:bot.appId, tenantKey:bot.tenantKey, chatId:'oc_group', chatType:'group' as const, openId:'ou_owner' };
const dm = { ...group, chatType:'p2p' as const, chatId:'oc_owner_dm' };

describe('待补项授权的飞书传输', () => {
  it('把原群开表单、单聊读问题和取本轮文件分别交给实际会话授权', async () => {
    const server=fastify();
    const calls:{url:string;body:unknown}[]=[];
    server.post('/v1/intake/feishu/:operation',(request,reply) => {
      calls.push({url:request.url,body:request.body});
      if (request.url.endsWith('/file')) return reply.type('text/plain').send('本轮核对资料');
      return request.url.endsWith('/question') ? {interaction:{id:'q'}} : {privateRef:'grant'};
    });
    const address=await server.listen({host:'127.0.0.1',port:0});
    try {
      const api=new HttpChannelApi(address,'test-token');
      const at='2026-12-11T02:00:00Z';
      await expect(api.openPrivateQuestion(group,'order','q',2,dm.chatId,at)).resolves.toEqual({privateRef:'grant'});
      await expect(api.question(dm,'order','q',2,'grant')).resolves.toMatchObject({interaction:{id:'q'}});
      const file=await api.file(dm,'order',2,{kind:'file',filename:'本轮核对.md',id:'public-receipt'},true,'q','grant');
      const parts:Uint8Array[]=[];
      for await (const chunk of file.body) parts.push(chunk);
      expect(Buffer.concat(parts).toString()).toBe('本轮核对资料');
      expect(calls).toEqual([
        {url:'/v1/intake/feishu/private-question',body:{...group,taskId:'order',interactionId:'q',revision:2,dmChatId:dm.chatId,occurredAt:at}},
        {url:'/v1/intake/feishu/question',body:{...dm,taskId:'order',interactionId:'q',revision:2,privateRef:'grant'}},
        {url:'/v1/intake/feishu/file',body:{...dm,taskId:'order',revision:2,deliveryId:'public-receipt',preview:true,interactionId:'q',privateRef:'grant'}},
      ]);
    } finally { await server.close(); }
  });

  it('用已核对的用户 open_id 找到私聊，首次通知只包含操作提示', async () => {
    const requests: {params:{receive_id_type:string};data:{receive_id:string;uuid:string;content:string}}[]=[];
    const client = {im:{message:{create:async (request:typeof requests[number]) => {
      requests.push(request);
      return {code:0,data:{message_id:'om_private',chat_id:'oc_owner_dm'}};
    }}}} as unknown as ConstructorParameters<typeof FeishuApi>[0];
    const transport=new FeishuApi(client,bot);
    await expect(transport.openPrivateChat(group,'unique-routed-request')).resolves.toBe(dm.chatId);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({params:{receive_id_type:'open_id'},data:{receive_id:'ou_owner',uuid:'unique-routed-request'}});
    expect(requests[0].data.content).not.toContain(group.chatId);
    await expect(transport.openPrivateChat({...group,tenantKey:'another'},'wrong-tenant')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});
