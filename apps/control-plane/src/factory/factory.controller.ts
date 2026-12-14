import type { ConsoleToken } from '../config/console-tokens.js';
import { Controller, Get, Header, Inject, Query, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AdminAuthGuard, CurrentToken, TokenAuthGuard } from '../config/auth.guard.js';
import { FactoryService } from './factory.service.js';
import type { FactoryQuery } from './factory-query.js';

@Controller('/v1/factory')
@UseGuards(AdminAuthGuard)
export class FactoryController {
  constructor(@Inject(FactoryService) private readonly factory: FactoryService) {}

  @Get('agents') agents(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) { return this.factory.list('agents',query,token); }
  @Get('sources') sources(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) { return this.factory.list('sources',query,token); }

  @Get('changes')
  @Header('Cache-Control', 'private, no-store')
  async changes(@CurrentToken() token: ConsoleToken, @Query() query: FactoryQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const cancellation = new AbortController();
    const closed = () => cancellation.abort();
    reply.raw.once('close', closed);
    try { return await this.factory.changesAfter(query,token,cancellation.signal); }
    finally { reply.raw.removeListener('close', closed); }
  }
}

@Controller('/v1/factory')
@UseGuards(TokenAuthGuard)
export class FactoryReadController {
  constructor(@Inject(FactoryService) private readonly factory: FactoryService) {}

  @Get('overview') overview(@CurrentToken() token: ConsoleToken) {
    return this.factory.overview(token);
  }
  @Get('assets') assets(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.assets(query, token);
  }
  @Get('runtimes') runtimes(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.runtimes(query, token);
  }
  @Get('tasks') tasks(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.list('tasks',query, token);
  }
  @Get('quality') quality(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.list('quality',query,token);
  }
  @Get('monitor') monitor(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.list('monitor',query, token);
  }
  @Get('deliveries') deliveries(@Query() query: FactoryQuery, @CurrentToken() token: ConsoleToken) {
    return this.factory.list('deliveries',query, token);
  }
}
