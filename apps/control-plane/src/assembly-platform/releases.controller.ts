import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { checkedConfig } from '../../../../packages/assembled-agent/src/package.js';
import { AssemblyService } from '../assembly/assembly.service.js';
import { AssemblyResourcesService } from '../assembly/resources.service.js';
import { integrationContract } from './contract.js';
import { AssemblyPlatformAuthGuard } from './platform-auth.guard.js';
import { PlatformReleases } from './releases.js';
import { platformRoles } from './roles.js';

@Controller('/v1/assembly-platform')
@UseGuards(AssemblyPlatformAuthGuard)
export class AssemblyPlatformController {
  constructor(@Inject(PlatformReleases) private readonly releases:PlatformReleases,
    @Inject(AssemblyService) private readonly assemblies:AssemblyService,
    @Inject(AssemblyResourcesService) private readonly resources:AssemblyResourcesService) {}

  @Get('contract') async contract() {return integrationContract(await this.assemblies.options(true));}
  @Get('resources/skills') skills() {return this.resources.directory('skill');}
  @Get('resources/mcp-tools') mcpTools() {return this.resources.directory('mcp');}
  @Get('resources/knowledge-bases') knowledgeBases() {return this.assemblies.knowledgeDirectory();}

  @Post('resource-lock') @HttpCode(200)
  lock(@Body() body:unknown) {
    let config:ReturnType<typeof checkedConfig>;
    try {config=checkedConfig(body);} catch (error) {throw new BadRequestException((error as Error).message);}
    return this.resources.lock(config);
  }

  @Post('releases')
  install(@Body() body:unknown) {
    if (!platformRoles().includes('production')) throw new ForbiddenException('此实例未启用发布登记。');
    return this.releases.install(body);
  }

  @Get('releases/:agentId/:version')
  status(@Param('agentId') agentId:string,@Param('version') version:string) {
    if (!platformRoles().includes('production')) throw new ForbiddenException('此实例未启用发布登记。');
    return this.releases.status(agentId,version);
  }
}
