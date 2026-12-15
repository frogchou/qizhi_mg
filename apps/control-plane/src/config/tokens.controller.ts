import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Put, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { AdminAuthGuard, CurrentToken, TokenAuthGuard } from './auth.guard.js';
import { ConsoleTokens, type ConsoleToken } from './console-tokens.js';
import { TASK_RUNTIME_CONFIG, type TaskRuntimeConfig } from '../tasks/tasks.service.js';

@Controller('/v1/tokens')
@UseGuards(AdminAuthGuard)
export class TokensController {
  constructor(@Inject(ConsoleTokens) private tokens: ConsoleTokens) {}
  @Get() list() { return this.tokens.list(); }
  @Post() @Header('Cache-Control','no-store')
  create(@Body() body: Record<string,unknown>) { return this.tokens.create(body); }
  @Put(':id') update(@Param('id') id: string, @Body() body: Record<string,unknown>) { return this.tokens.update(id,body); }
}

@Controller('/v1')
@UseGuards(TokenAuthGuard)
export class AccessController {
  constructor(@Inject(TASK_RUNTIME_CONFIG) private config: TaskRuntimeConfig) {}
  @Get('session') @Header('Cache-Control','no-store')
  session(@CurrentToken() token: ConsoleToken) { return {...token,supportsFullyAutonomous:true}; }

  @Post('knowledge/:tool') @HttpCode(200)
  query(@CurrentToken() token: ConsoleToken, @Param('tool') tool: string, @Body() args: unknown) {
    if (!this.config.knowledge) throw new ServiceUnavailableException('知识库服务尚未配置。');
    return this.config.knowledge.call(tool,args,token.role === 'admin' ? [] : [token.datasetIds]);
  }
}
