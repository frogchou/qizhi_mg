import { NotFoundException, BadRequestException, Body, Controller, Get, Headers, Inject, Param, ParseUUIDPipe, Patch, Post, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { ConsoleToken } from '../config/console-tokens.js';
import { CurrentToken, TransactionAccessGuard } from '../config/auth.guard.js';
import { consoleInputOwner } from '../tasks/task-input.service.js';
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
    return this.transactions.list(token.id);
  }
  @Get('people') people() { return this.transactions.people(); }
  @Post() create(@CurrentToken() token: ConsoleToken, @Body() body: unknown) { return this.transactions.create(body,token.id); }
  @Get(':id') detail(@CurrentToken() token:ConsoleToken,@transactionId() id:string) { return this.transactions.detail(id,token.id); }
  @Get(':id/pages/:kind/:cursor')
  page(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Param('kind') kind:string,@Param('cursor', ParseUUIDPipe) cursor:string) {
    return this.transactions.page(id,kind,cursor,token.id);
  }
  @Patch(':id') update(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Body() body: unknown) {
    return this.transactions.update(id,body,token.id);
  }
  @Post(':id/materials') material(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Body() body:unknown) {
    return this.transactions.registerMaterial(id,body,token.id);
  }
  @Post(':id/publish') publish(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Body() body:unknown) {
    return this.transactions.share(id,body,token.id);
  }
  @Post(':id/decisions') decision(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Body() body:unknown) {
    return this.transactions.decision(id,body,token.id);
  }
  @Post(':id/decisions/:memoryId/revoke') revoke(@CurrentToken() token:ConsoleToken,@transactionId() id:string,
    @Param('memoryId',ParseUUIDPipe) memoryId:string,@Body() body:unknown) {
    return this.transactions.decision(id,body,token.id,memoryId);
  }
  @Post(':id/tasks') order(@CurrentToken() token: ConsoleToken, @transactionId() id:string,@Body() body: Parameters<typeof createTaskFromBody>[1],
    @Headers('idempotency-key') key?:string) {
    return createTaskFromBody(this.tasks,body,id,key,token);
  }
  @Get(':id/files/:taskId')
  files(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Param('taskId') taskId:string) {
    return this.transactions.orderFiles(id,taskId,token.id);
  }
  @Get(':id/files/:taskId/:kind/:fileId')
  async orderFile(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Param('taskId') taskId:string,
    @Param('kind') kind:string,@Param('fileId') fileId:string,@Res() reply:FastifyReply) {
    const files=await this.transactions.orderFiles(id,taskId,token.id);
    if ((kind!=='inputs' && kind!=='artifacts') || !files[kind].some(f=>f.id===fileId))
      throw new NotFoundException('此工单没有该文件。');
    const file=kind==='inputs' ? await this.tasks.downloadInput(taskId,fileId,consoleInputOwner(token.id))
      : await this.tasks.downloadArtifact(taskId,fileId);
    return reply.type(file.mediaType).header('x-content-type-options','nosniff')
      .header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.fileName)).send(file.content);
  }
  @Get(':id/results/:memoryId/:index')
  async download(@CurrentToken() token:ConsoleToken,@transactionId() id:string,@Param('memoryId', ParseUUIDPipe) memoryId:string,
    @Param('index') index:string,@Res() reply:FastifyReply) {
    if (!/^\d{1,9}$/.test(index)) throw new BadRequestException('无效的成果序号。');
    const {bytes,fileName,mediaType} = await this.transactions.download(id,memoryId,Number(index),token.id);
    reply.header('content-type',mediaType).header('x-content-type-options','nosniff')
      .header('content-disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(fileName)).send(bytes);
  }
}

