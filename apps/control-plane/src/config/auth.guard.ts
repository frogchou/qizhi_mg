import { CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ConsoleTokens, type ConsoleToken } from './console-tokens.js';
export { ADMIN_TOKEN_HASH } from './console-tokens.js';

type ConsoleRequest = { method: string; headers: { authorization?: string }; principal: ConsoleToken; params: {taskId?:string; id?:string} };
const isRead = (request: ConsoleRequest) => request.method === 'GET' || request.method === 'HEAD';
export const CurrentToken = createParamDecorator((_: unknown, context: ExecutionContext) =>
  context.switchToHttp().getRequest<ConsoleRequest>().principal);

@Injectable()
export class TokenAuthGuard implements CanActivate {
  constructor(@Inject(ConsoleTokens) protected readonly tokens: ConsoleTokens) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    request.principal = await this.tokens.authenticate(request.headers.authorization);
    return true;
  }
}
@Injectable()
export class AdminAuthGuard extends TokenAuthGuard {
  async canActivate(context: ExecutionContext) {
    await super.canActivate(context);
    if (context.switchToHttp().getRequest<ConsoleRequest>().principal.role !== 'admin') throw new ForbiddenException('此操作需要管理员权限。');
    return true;
  }
}

@Injectable()
export class TransactionAccessGuard extends TokenAuthGuard {
  async canActivate(context: ExecutionContext) {
    await super.canActivate(context);
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    if (request.params.id) await this.tokens.checkTransaction(request.principal, request.params.id, isRead(request));
    return true;
  }
}

const sharedDownload = Symbol('shared-download');
export const SharedDownload = () => SetMetadata(sharedDownload, true);
const readOnly = Symbol('task-read-only');
export const ReadOnlyTask = () => SetMetadata(readOnly, true);
@Injectable()
export class TaskAccessGuard implements CanActivate {
  constructor(@Inject(ConsoleTokens) private tokens: ConsoleTokens, @Inject(Reflector) private reflector: Reflector) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ConsoleRequest>();
    if (request.params.taskId) {
      const handler = context.getHandler();
      await this.tokens.checkTask(request.principal, request.params.taskId, {
        sharedDownload: this.reflector.get(sharedDownload, handler),
        write: !isRead(request) && !this.reflector.get(readOnly, handler),
      });
    }
    return true;
  }
}

export function matchesHash(token: string, expectedHash: string): boolean {
  const actual = createHash('sha256').update(token).digest();
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
