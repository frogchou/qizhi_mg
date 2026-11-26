import { Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../config/auth.guard.js';
import { AssemblyService } from './assembly.service.js';
@Controller('/v1/factory/assemblies')
@UseGuards(AdminAuthGuard)
export class AssemblyController {
  constructor(@Inject(AssemblyService) private service:AssemblyService) {}
  @Get() list(){return this.service.list();}
  @Get('options') options(){return this.service.options();}
  @Post() create(@Body() body:unknown){return this.service.create(body);}
  @Get(':id') detail(@Param('id') id:string){return this.service.detail(id);}
  @Post(':id/save') save(@Param('id') id:string,@Body() b:unknown){return this.service.save(id,b);}
  @Post(':id/delete') remove(@Param('id') id:string,@Body() b:unknown){return this.service.remove(id,b);}
  @Post(':id/suggest') suggest(@Param('id') id:string,@Body() b:unknown){return this.service.request(id,'suggest',b);}
  @Post(':id/generate') generate(@Param('id') id:string,@Body() b:unknown){return this.service.request(id,'generate',b);}
  @Post(':id/operations/:op/stop') stop(@Param('id') id:string,@Param('op') op:string){return this.service.stop(id,op);}
  @Get(':id/candidates/:cid/source') source(@Param('id') id:string,@Param('cid') cid:string){return this.service.source(id,cid);}
  @Post(':id/runs') run(@Param('id') id:string,@Body() b:unknown){return this.service.trial(id,b);}
  @Post(':id/runs/:rid/accept') accept(@Param('id') id:string,@Param('rid') rid:string,@Body() b:unknown){return this.service.trials.accept(id,rid,b);}
  @Post(':id/runs/:rid/optimize') optimize(@Param('id') id:string,@Param('rid') rid:string,@Body() b:unknown){return this.service.optimize(id,rid,b);}
  @Post(':id/publish') publish(@Param('id') id:string,@Body() b:unknown){return this.service.publish(id,b);}
}
