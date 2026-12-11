import { BadRequestException, Body, Controller, Get, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import '@fastify/multipart';
import { CurrentToken, TokenAuthGuard } from '../config/auth.guard.js';
import type { ConsoleToken } from '../config/console-tokens.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { contentDisposition } from '../tasks/tasks.controller.js';
import { FeishuDelivery } from './delivery.js';
import { FeishuIdentity } from './identity.js';
import { FeishuMaterials } from './materials.js';
import { FeishuOperations } from './operations.js';
import { FeishuOrders } from './orders.js';
import { binding, chatScope, eventDate, FeishuServiceGuard, group, id, record, type Body as Payload } from './scope.js';

@Controller('/v1/me/feishu')
@UseGuards(TokenAuthGuard)
export class FeishuBindingController {
  constructor(@Inject(FeishuIdentity) private identities: FeishuIdentity) {}
  @Get() status(@CurrentToken() user: ConsoleToken) { return this.identities.get(user); }
  @Post('pair') pair(@CurrentToken() user: ConsoleToken) { return this.identities.issue(user); }
  @Post('confirm') confirm(@CurrentToken() user: ConsoleToken,@Body() body: unknown) { return this.identities.confirm(user,record(body).id); }
  @Post('unbind') unbind(@CurrentToken() user: ConsoleToken) { return this.identities.unbind(user); }
}

@Controller('/v1/intake/feishu')
@UseGuards(FeishuServiceGuard)
export class FeishuGatewayController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private db: DataSource, @Inject(FeishuIdentity) private identities: FeishuIdentity,
    @Inject(FeishuOrders) private orders: FeishuOrders, @Inject(FeishuMaterials) private materials: FeishuMaterials,
    @Inject(FeishuDelivery) private delivery: FeishuDelivery, @Inject(FeishuOperations) private ops: FeishuOperations) {}
  @Post('identity') identity(@Body() input: Payload) {
    const c = chatScope(record(input));
    return this.db.transaction(async db => {
      await group(db,c);
      const b = await binding(db,c,input.occurredAt === undefined ? undefined : eventDate(input.occurredAt));
      return b ? {bound:true,bindingId:b.bindingId} : {bound:false};
    });
  }
  @Post('bind') bind(@Body() body: Payload) { return this.identities.claim(chatScope(record(body)),body); }
  @Post('group') group(@Body() body: Payload) { return this.identities.groupEvent(chatScope(record(body)),body); }
  @Post('create') create(@Body() body: Payload) { return this.orders.create(chatScope(record(body)),body); }
  @Post('result') result(@Body() body: Payload) { return this.orders.result(chatScope(record(body)),body); }
  @Post('retract') retract(@Body() body: Payload) { return this.orders.retract(chatScope(record(body)),body); }
  @Post('material') material(@Body() body: Payload) { return this.materials.collect(chatScope(record(body)),body); }
  @Post('status') status(@Body() body: Payload) { return this.delivery.status(chatScope(record(body)),body); }
  @Post('private-question') privateQuestion(@Body() body: Payload) { return this.delivery.privateQuestion(chatScope(record(body)),body); }
  @Post('question') question(@Body() body: Payload) { return this.delivery.question(chatScope(record(body)),body); }
  @Post('review') review(@Body() body: Payload) { return this.ops.review(chatScope(record(body)),body); }
  @Post('stop') stop(@Body() body: Payload) { return this.ops.stop(chatScope(record(body)),body); }
  @Post('receipt') receipt(@Body() body: Payload) { return this.delivery.receipt(chatScope(record(body)),body); }
  @Post('list-active') list(@Body() body: Payload) { return this.ops.list(record(body)); }
  @Post('heartbeat') heartbeat(@Body() body: Payload) { return this.ops.heartbeat(record(body)); }
  @Post('file') async file(@Body() body: Payload, @Res() reply: FastifyReply) {
    const file = await this.delivery.file(chatScope(record(body)),body);
    return reply.header('content-type',file.mediaType).header('content-disposition',contentDisposition(file.fileName))
      .header('x-content-type-options','nosniff').send(file.content);
  }
  @Post('upload') async upload(@Req() request: FastifyRequest) {
    const h = request.headers;
    const c = chatScope({appId:h['x-feishu-app-id'],tenantKey:h['x-feishu-tenant-key'],chatId:h['x-feishu-chat-id'],
      chatType:h['x-feishu-chat-type'],openId:h['x-feishu-open-id']});
    const target = id(h['x-feishu-target'],'target');
    const key = h['x-feishu-upload-key'] === undefined ? undefined : id(h['x-feishu-upload-key'],'uploadKey');
    const sha = h['x-file-sha256'] === undefined ? undefined : id(h['x-file-sha256'],'sha256');
    const privateRef = h['x-feishu-private-ref'] === undefined ? undefined : id(h['x-feishu-private-ref'],'privateRef');
    if (!request.isMultipart()) throw new BadRequestException('请通过 multipart/form-data 上传文件。');
    const part = await request.file({limits:{files:1,fileSize:this.orders.limits().maxFileBytes}});
    if (!part) throw new BadRequestException('缺少附件。');
    try {
      if (part.fieldname!=='file') throw new BadRequestException('附件字段须命名为 file。');
      return await this.orders.upload(c,target,key,sha,part,privateRef);
    } finally { part.file.resume(); }
  }
}
