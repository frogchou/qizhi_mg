import multipart from '@fastify/multipart';
import fastify from 'fastify';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { HttpChannelApi } from './control-plane.js';
import { FeishuResourceError, type Actor } from './ports.js';

describe('gateway resource upload HTTP wire contract', () => {
  it('streams one multipart file with UTF-8 name and the verified actor, target, and stable key', async () => {
    const app = fastify();
    await app.register(multipart);
    const captured: Record<string, unknown> = {};
    app.post('/v1/intake/feishu/upload', async request => {
      const file = await request.file();
      if (!file) throw new Error('missing file');
      Object.assign(captured, { field:file.fieldname, filename:file.filename, mime:file.mimetype,
        contents:(await file.toBuffer()).toString(), target:request.headers['x-feishu-target'],
        actor:request.headers['x-feishu-open-id'], key:request.headers['x-feishu-upload-key'], auth:request.headers.authorization });
      return {uploadId:'staged-handle'};
    });
    const url = await app.listen({host:'127.0.0.1',port:0});
    const api = new HttpChannelApi(url,'fixture-token',1024);
    const actor:Actor = {appId:'app',tenantKey:'tenant',chatId:'chat',chatType:'group',openId:'guest'};
    try {
      await expect(api.upload(actor,'question','stable-key',{
        filename:'销售表.txt',mimeType:'text/plain',body:Readable.from([Buffer.from('第一行'),Buffer.from('第二行')]),
      })).resolves.toBe('staged-handle');
      expect(captured).toEqual({field:'file',filename:'销售表.txt',mime:'text/plain',contents:'第一行第二行',target:'question',
        actor:'guest',key:'stable-key',auth:'Bearer fixture-token'});
      await expect(api.upload(actor,'question','another-key',{filename:'big.pdf',mimeType:'application/pdf',
        size:1025,body:Readable.from([])})).rejects.toBeInstanceOf(FeishuResourceError);
      await expect(api.upload(actor,'question','streamed-large',{filename:'big.pdf',mimeType:'application/pdf',
        body:Readable.from([Buffer.alloc(1025)])})).rejects.toBeInstanceOf(FeishuResourceError);
    } finally { await app.close(); }
  });
});
