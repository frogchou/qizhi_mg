import { Body, CanActivate, ConflictException, Controller, ExecutionContext, Get, Inject, Injectable, Param, Post, UseGuards } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { AdminAuthGuard, CurrentToken } from '../config/auth.guard.js';
import type { ConsoleToken } from '../config/console-tokens.js';
import { consoleInputOwner } from '../tasks/task-input.service.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { AssemblyService } from './assembly.service.js';
import { workspaceResponse } from './draft-workspaces.js';
@Injectable()
class LocalAssemblyDraftGuard implements CanActivate {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource) {}
  async canActivate(context:ExecutionContext) {
    const req=context.switchToHttp().getRequest<{method:string;params:{id?:string};routeOptions:{url:string}}>();
    if (req.method==='POST' && req.params.id && !req.routeOptions.url.endsWith('/workspace/read')) {
      const [external]=await this.db.query('SELECT 1 FROM assembly_drafts WHERE id=$1 AND external_package_digest IS NOT NULL',[req.params.id]);
      if (external) throw new ConflictException('请从独立装配平台操作外部封包。');
    }
    return true;
  }
}

@Controller('/v1/factory/assemblies')
@UseGuards(AdminAuthGuard,LocalAssemblyDraftGuard)
export class AssemblyController {
  constructor(@Inject(AssemblyService) private service:AssemblyService) {}
  @Get() list(){return this.service.list();}
  @Get('options') options(){return this.service.options();}
  @Post() create(@Body() body:unknown){return this.service.create(body);}
  @Get(':id') detail(@Param('id') id:string){return this.service.detail(id);}
  @Get(':id/fixed-case-baseline') fixedCaseBaseline(@Param('id') id:string){return this.service.fixedCaseBaseline(id);}
  @Get(':id/workspace') workspace(@Param('id') id:string){return workspaceResponse(()=>this.service.workspaces.view(id));}
  @Post(':id/workspace/read') readFile(@Param('id') id:string,@Body() body:unknown){return workspaceResponse(()=>this.service.workspaces.read(id,body));}
  @Post(':id/workspace/import') importFiles(@Param('id') id:string,@Body() body:unknown){return workspaceResponse(()=>this.service.workspaces.import(id,body));}
  @Post(':id/save') save(@Param('id') id:string,@Body() b:unknown){return this.service.save(id,b);}
  @Post(':id/delete') remove(@Param('id') id:string,@Body() b:unknown){return this.service.remove(id,b);}
  @Post(':id/suggest') suggest(@Param('id') id:string,@Body() b:unknown){return this.service.request(id,'suggest',b);}
  @Post(':id/generate') generate(@Param('id') id:string,@Body() b:unknown){return this.service.request(id,'generate',b);}
  @Post(':id/operations/:op/stop') stop(@Param('id') id:string,@Param('op') op:string){return this.service.stop(id,op);}
  @Get(':id/candidates/:cid/source') source(@Param('id') id:string,@Param('cid') cid:string){return this.service.source(id,cid);}
  @Post(':id/runs') run(@Param('id') id:string,@Body() b:unknown,@CurrentToken() token: ConsoleToken){
    return this.service.trial(id,b,consoleInputOwner(token.id));
  }
  @Post(':id/runs/:rid/accept') accept(@Param('id') id:string,@Param('rid') rid:string,@Body() b:unknown){return this.service.trials.accept(id,rid,b);}
  @Post(':id/runs/:rid/optimize') optimize(@Param('id') id:string,@Param('rid') rid:string,@Body() b:unknown){return this.service.optimize(id,rid,b);}
  @Post(':id/publish') publish(@Param('id') id:string,@Body() b:unknown){return this.service.publish(id,b);}
}
