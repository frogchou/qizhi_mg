import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { matchesHash } from '../config/auth.guard.js';

@Injectable()
export class AssemblyPlatformAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const hash = process.env.MG_ASSEMBLY_PLATFORM_TOKEN_SHA256;
    const header = context.switchToHttp().getRequest<{headers:{authorization?:string}}>().headers.authorization;
    const token = header?.match(/^Bearer (.+)$/i)?.[1];
    if (!hash || !/^[a-fA-F0-9]{64}$/.test(hash) || !token || !matchesHash(token,hash)) {
      throw new UnauthorizedException('需要智能体装配平台的集成凭证。');
    }
    if (!['production','test'].includes(process.env.MG_ASSEMBLY_PLATFORM_ROLE ?? '')) {
      throw new ForbiddenException('此实例尚未启用装配平台集成。');
    }
    return true;
  }
}
