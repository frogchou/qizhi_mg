import { Body, Controller, Get, Header, Inject, Post, UseGuards } from '@nestjs/common';
import { CurrentToken, TokenAuthGuard } from '../config/auth.guard.js';
import type { ConsoleToken } from '../config/console-tokens.js';
import { EmailBindings } from './bindings.js';

@Controller('/v1/me/email')
@UseGuards(TokenAuthGuard)
export class EmailBindingController {
  constructor(@Inject(EmailBindings) private readonly bindings: EmailBindings) {}

  @Get() @Header('Cache-Control', 'no-store')
  status(@CurrentToken() user: ConsoleToken) { return this.bindings.get(user); }

  @Post('verification') @Header('Cache-Control', 'no-store')
  issue(@CurrentToken() user: ConsoleToken, @Body() body?: {action?: unknown; address?: unknown}) {
    return this.bindings.issue(user, body);
  }

  @Post('confirm') @Header('Cache-Control', 'no-store')
  confirm(@CurrentToken() user: ConsoleToken, @Body() body?: {id?: unknown; code?: unknown}) {
    return this.bindings.confirm(user, body);
  }
}
