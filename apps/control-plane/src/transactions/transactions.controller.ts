import { BadRequestException, Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Patch, Post, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { ConsoleToken } from '../config/console-tokens.js';
import { CurrentToken, TransactionAccessGuard } from '../config/auth.guard.js';
import { TaskService } from '../tasks/tasks.service.js';
import { createTaskFromBody } from '../tasks/tasks.controller.js';
import { TransactionsService } from './transactions.service.js';

// PostgreSQL canonicalizes UUIDs; use the same spelling for directory names on Linux.
const transactionId = () => Param('id', ParseUUIDPipe, {transform:(id:string)=>id.toLowerCase()});

@Controller('/v1/transactions')
@UseGuards(TransactionAccessGuard)
export class TransactionsController {
  constructor(@Inject(TransactionsService) private readonly transactions: TransactionsService,
    @Inject(TaskService) private readonly tasks: TaskService) {}
  @Get() list(@CurrentToken() token: ConsoleToken) {
    return this.transactions.list(token.role === 'user' ? token.id : undefined);
  }
  @Post() create(@CurrentToken() token: ConsoleToken, @Body() body: unknown) { return this.transactions.create(body,token.id); }
  @Get(':id') detail(@transactionId() id:string) { return this.transactions.detail(id); }
  @Get(':id/pages/:kind/:cursor')
  page(@transactionId() id:string,@Param('kind') kind:string,@Param('cursor', ParseUUIDPipe) cursor:string) {
    return this.transactions.page(id,kind,cursor);
  }
  @Patch(':id') update(@transactionId() id:string,@Body() body: unknown) { return this.transactions.update(id,body); }
  @Post(':id/materials') material(@transactionId() id:string,@Body() body:unknown) {
    return this.transactions.registerMaterial(id,body);
  }
  @Post(':id/tasks') order(@CurrentToken() token: ConsoleToken, @transactionId() id:string,@Body() body: Parameters<typeof createTaskFromBody>[1],
    @Headers('idempotency-key') key?:string) {
    return createTaskFromBody(this.tasks,body,id,key,token);
  }
  @Get(':id/results/:memoryId/:index')
  async download(@transactionId() id:string,@Param('memoryId', ParseUUIDPipe) memoryId:string,
    @Param('index') index:string,@Res() reply:FastifyReply) {
    if (!/^\d{1,9}$/.test(index)) throw new BadRequestException('无效的成果序号。');
    const {bytes,fileName,mediaType} = await this.transactions.download(id,memoryId,Number(index));
    reply.header('content-type',mediaType).header('x-content-type-options','nosniff')
      .header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(fileName)).send(bytes);
  }
}

