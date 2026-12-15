import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ConsoleToken } from '../config/console-tokens.js';
import { CurrentToken, SharedDownload, TaskAccessGuard, TokenAuthGuard } from '../config/auth.guard.js';
import { TaskService, type IntakeSource } from './tasks.service.js';
import { parseAuthorization } from './capability-scope.js';
import { consoleInputOwner, TaskInputService } from './task-input.service.js';
import { receiveTaskUpload } from './task-inputs.controller.js';
type TaskIntakeBody = { executionMode?:unknown; goal?: string; acceptanceMode?: string; inputIds?: unknown; sourceSystem?: IntakeSource; authorizedCapabilities?:unknown; authorizedDatasetIds?:unknown; authorizedMcpTools?:unknown; version?:unknown };

export function createTaskFromBody(tasks: TaskService, body: TaskIntakeBody, transactionId?: string, requestKey?:string, token?: ConsoleToken) {
  if (!body || typeof body.goal !== 'string' || !body.goal.trim()) throw new BadRequestException('goal is required.');
  if (body.acceptanceMode !== undefined && !['platform_auto','human_review'].includes(body.acceptanceMode)) throw new BadRequestException('Unknown acceptanceMode.');
  if (body.sourceSystem !== undefined && !['api','console','qizhi_desktop'].includes(body.sourceSystem)) throw new BadRequestException('Unsupported intake channel.');
  if (body.executionMode!==undefined && body.executionMode!=='standard' && body.executionMode!=='fully_autonomous')
    throw new BadRequestException('未知的工单执行模式。');
  if (body.executionMode==='fully_autonomous' && (body.sourceSystem!=='qizhi_desktop' || !token || body.acceptanceMode==='human_review'))
    throw new BadRequestException('完全自主仅适用于桌面工单，不能同时要求人工验收。');
  if (body.inputIds !== undefined && (!Array.isArray(body.inputIds) || body.inputIds.some((id) => typeof id !== 'string'))) throw new BadRequestException('inputIds must be an array of strings.');
  const scope = parseAuthorization(body);
  if (token?.role === 'user' && scope.authorizedDatasetIds?.some(id => !token.datasetIds.includes(id)))
    throw new ForbiddenException('所选知识库超出令牌的直接访问范围。');
  return tasks.createTask(body.goal.trim(), body.acceptanceMode, body.inputIds ?? [], body.sourceSystem ?? 'api', scope,
    transactionId, requestKey, token?.id, transactionId ? body.version : undefined, body.executionMode);
}

@Controller('/v1/tasks') @UseGuards(TokenAuthGuard, TaskAccessGuard)
export class TasksController {
  public constructor(@Inject(TaskService) private readonly tasks: TaskService,@Inject(TaskInputService) private readonly inputs:TaskInputService) {}
  @Post() public create(@CurrentToken() token: ConsoleToken, @Body() body: TaskIntakeBody) {
    return createTaskFromBody(this.tasks, body, undefined, undefined, token);
  }
  @Get('capability-options') public capabilityOptions() { return this.tasks.capabilityOptions(); }
  @Post(':taskId/inputs/uploads')
  public async uploadForTask(@CurrentToken() token:ConsoleToken,@Param('taskId') taskId:string,@Req() request:FastifyRequest) {
    return receiveTaskUpload(this.inputs,request,await this.tasks.consoleUploadSubject(taskId,token.id));
  }
  @Get(':taskId/retry-options')
  public async retryOptions(@Param('taskId') taskId:string,@Res() response:FastifyReply) {
    const options=await this.tasks.retryOptions(taskId);
    return response.type('application/json').send(options??'null');
  }
  @Post(':taskId/retry-failed-node') @HttpCode(200)
  public retryFailedNode(@Param('taskId') taskId:string,@Body() body:unknown) { return this.tasks.retryFailedNode(taskId,body); }
  @Post(':taskId/stop') @HttpCode(200)
  public stop(@Param('taskId') taskId: string) { return this.tasks.stopTask(taskId); }
  @Get() public list(@CurrentToken() token: ConsoleToken) { return this.tasks.listTasks(token); }
  @Get(':taskId/artifacts/:artifactId')
  @SharedDownload()
  public async download(@Param('taskId') taskId: string, @Param('artifactId') artifactId: string, @Res() response: FastifyReply): Promise<void> {
    const artifact = await this.tasks.downloadArtifact(taskId, artifactId);
    response
      .header('content-type', artifact.mediaType)
      .header('content-disposition', contentDisposition(artifact.fileName))
      .header('x-content-type-options', 'nosniff')
      .send(artifact.content);
  }
  @Get(':taskId/inputs/:inputId/download')
  @SharedDownload()
  public async downloadInput(@CurrentToken() token: ConsoleToken, @Param('taskId') taskId: string, @Param('inputId') inputId: string, @Res() response: FastifyReply): Promise<void> {
    const input = await this.tasks.downloadInput(taskId, inputId, consoleInputOwner(token.id));
    response
      .header('content-type', input.mediaType)
      .header('content-disposition', contentDisposition(input.fileName))
      .header('x-content-type-options', 'nosniff')
      .send(input.content);
  }
  @Get(':taskId/interactions') public interactions(@Param('taskId') taskId: string) { return this.tasks.listInteractions(taskId); }
  @Get(':taskId/interactions/:interactionId') public interaction(@Param('taskId') taskId: string, @Param('interactionId') interactionId: string) { return this.tasks.getInteraction(taskId, interactionId); }
  @Post(':taskId/interactions/:interactionId/respond')
  public async respond(@CurrentToken() token:ConsoleToken,@Param('taskId') taskId: string, @Param('interactionId') interactionId: string, @Headers('idempotency-key') idempotencyKey: string | undefined, @Body() body: { response?: unknown; message?: unknown; inputIds?: unknown }) {
    return this.tasks.respondToInteraction({taskId,interactionId,...interactionAnswer(body,idempotencyKey)},await this.tasks.consoleUploadSubject(taskId,token.id));
  }
  @Post(':taskId/interactions/:interactionId/cancel')
  public cancelInteraction(@CurrentToken() token: ConsoleToken, @Param('taskId') taskId: string, @Param('interactionId') interactionId: string) {
    return this.tasks.cancelInteraction(taskId, interactionId, consoleInputOwner(token.id));
  }
  @Get(':taskId') public detail(@Param('taskId') taskId: string) { return this.tasks.getTaskDetail(taskId); }
  @Post(':taskId/review') public review(@CurrentToken() token:ConsoleToken, @Param('taskId') taskId: string, @Headers('idempotency-key') key: string|undefined,
    @Body() body: { decision?: unknown; reviewId?:string; revisionNumber?:unknown; releaseToGroup?:unknown; revisionId?:unknown; message?:unknown; inputIds?:unknown }) {
    const fence = {ownerTokenId:token.id,revisionNumber:body?.revisionNumber,key,releaseToGroup:body?.releaseToGroup===true};
    if (body?.decision==='retry_trial_revision') return this.tasks.retryTrialRevision(taskId,body,key);
    if (body?.decision==='revise'||body?.decision==='amend') return this.tasks.requestRevision(taskId,{...body,decision:body.decision},key,fence);
    if (!body || (body.decision !== 'accept' && body.decision !== 'rework' && body.decision !== 'supplement')) throw new BadRequestException('无效的验收决定。');
    return this.tasks.reviewTask(taskId, body.decision, body.reviewId,fence);
  }
  @Post(':taskId/approve') public approve(@CurrentToken() token:ConsoleToken,@Param('taskId') taskId:string,
    @Headers('idempotency-key') key:string|undefined,@Body() body?:{reviewId?:string;revisionNumber?:unknown;releaseToGroup?:unknown}) {
    return this.tasks.approveTask(taskId,body?.reviewId,{ownerTokenId:token.id,revisionNumber:body?.revisionNumber,key,releaseToGroup:body?.releaseToGroup===true});
  }
}

function plainObject(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }

export function interactionAnswer(body:{response?:unknown;message?:unknown;inputIds?:unknown},idempotencyKey:string|undefined) {
  if (!idempotencyKey || !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)) throw new BadRequestException('Idempotency-Key is required and must be printable.');
  if (!plainObject(body?.response)) throw new BadRequestException('response must be a JSON object.');
  if (body.message !== undefined && (typeof body.message !== 'string' || body.message.length > 4_000 || /[\u0000]/.test(body.message))) throw new BadRequestException('message is invalid.');
  if (body.inputIds !== undefined && (!Array.isArray(body.inputIds) || body.inputIds.some((id) => typeof id !== 'string') || new Set(body.inputIds).size !== body.inputIds.length)) throw new BadRequestException('inputIds must be distinct strings.');
  return {response:body.response,message:body.message,inputIds:body.inputIds as string[]|undefined,idempotencyKey};
}

export function contentDisposition(fileName: string): string {
  const safeFallback = fileName.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'artifact';
  return `attachment; filename="${safeFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
