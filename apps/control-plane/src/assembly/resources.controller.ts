import { Body, Controller, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../config/auth.guard.js';
import { AssemblyResourcesService } from './resources.service.js';

@Controller('/v1/factory/assembly-resources')
@UseGuards(AdminAuthGuard)
export class AssemblyResourcesController {
  constructor(@Inject(AssemblyResourcesService) private readonly resources:AssemblyResourcesService) {}
  @Get() list() {return this.resources.list();}
  @Get(':kind/:id/:version')
  detail(@Param('kind') kind:string,@Param('id') id:string,@Param('version') version:string) { return this.resources.detail(kind,id,version); }
  @Post() register(@Body() input:unknown) {return this.resources.register(input);}
  @Post(':kind/:id/:version/state') @HttpCode(200)
  state(@Param('kind') kind:string,@Param('id') id:string,@Param('version') version:string,@Body() input:unknown) {
    return this.resources.setState(kind,id,version,input);
  }
}

@Controller('/internal/v1/instances/:instanceId/assembly-resources')
export class AssemblyResourceBrokerController {
  constructor(@Inject(AssemblyResourcesService) private readonly resources:AssemblyResourcesService) {}
  @Post('resolve') @HttpCode(200)
  resolve(@Param('instanceId') id:string,@Body() input:unknown) {return this.resources.resolveInstance(id,input);}
  @Post('check') @HttpCode(200)
  check(@Param('instanceId') id:string,@Body() input:unknown) {return this.resources.checkInstance(id,input);}
  @Post('invoke') @HttpCode(200)
  invoke(@Param('instanceId') id:string,@Body() input:unknown) {return this.resources.invokeInstance(id,input);}
}
