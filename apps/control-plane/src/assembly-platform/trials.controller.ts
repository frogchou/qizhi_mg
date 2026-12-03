import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, NotFoundException, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DataSource, EntityManager } from 'typeorm';
import { verifyCandidate } from '../../../../packages/assembled-agent/src/package.js';
import { AssemblyService } from '../assembly/assembly.service.js';
import { AssemblyResourcesService } from '../assembly/resources.service.js';
import { lockedRow } from '../assembly/resources.broker.js';
import { assertPublishable, fingerprint, record, required, stringList } from '../assembly/rules.js';
import { runView, trialReport, verifyBusinessCriteria, type TrialRow } from '../assembly/trials.js';
import { CONTROL_PLANE_DATA_SOURCE } from '../registry/registry.service.js';
import { contentDisposition, interactionAnswer } from '../tasks/tasks.controller.js';
import { TaskInputService } from '../tasks/task-input.service.js';
import { TaskService } from '../tasks/tasks.service.js';
import { extractCandidateArchive } from './archive.js';
import { checkPlatformPackageResources } from './package-resources.js';
import { AssemblyPlatformAuthGuard } from './platform-auth.guard.js';
import { signTrialReceipt, type TrialIdentity } from './receipt.js';

const owner='assembly-platform';
type Binding = {draftId:string;candidateId:string;internalRequestKey:string;fingerprint:string};
type OwnedRun = TrialIdentity & {trialId:string;taskId:string;draftId:string;candidateId:string;acceptedAt:Date|null};
type PackageInfo = Awaited<ReturnType<typeof extractCandidateArchive>>;

function requireTestRole() {
  if (process.env.MG_ASSEMBLY_PLATFORM_ROLE!=='test') throw new ForbiddenException('此接口仅在测试中台开放。');
}

function trialInput(raw:unknown) {
  const body=record(raw);
  const allowed=['requestId','agentId','version','packageDigest','archiveBase64','goal','inputIds','input','trialMode','acceptanceStage'];
  if (Object.keys(body).some(key=>!allowed.includes(key))) throw new BadRequestException('试跑请求含有不支持的字段。');
  const requestId=required(body.requestId,'请求编号',160);
  const agentId=required(body.agentId,'智能体标识',96),version=required(body.version,'版本',48);
  const packageDigest=required(body.packageDigest,'封包摘要',64);
  if (!/^[a-f0-9]{64}$/.test(packageDigest) || typeof body.archiveBase64!=='string' || !body.archiveBase64)
    throw new BadRequestException('需要有效的封包和 SHA-256 摘要。');
  const goal=required(body.goal,'样例需求'),inputIds=stringList(body.inputIds,'测试附件',100),input=record(body.input??{});
  const trialMode=body.trialMode??'standalone';
  if (trialMode!=='standalone' && trialMode!=='test_transaction') throw new BadRequestException('请选择独立试跑或本候选的测试事务。');
  if ('referenceMaterials' in input || 'brief' in input) throw new BadRequestException('通过 goal 和 inputIds 提交需求和附件。');
  if (body.acceptanceStage!==undefined && body.acceptanceStage!=='preview' && body.acceptanceStage!=='submit')
    throw new BadRequestException('历史封包的试跑阶段必须为 preview 或 submit。');
  const trial={goal,inputIds,input,trialMode,...(body.acceptanceStage && {acceptanceStage:body.acceptanceStage})};
  return {requestId,agentId,version,packageDigest,archive:body.archiveBase64,trial,payloadHash:fingerprint({agentId,version,packageDigest,...trial})};
}

const boundRequest=`SELECT c.draft_id AS "draftId",p.candidate_id AS "candidateId",p.internal_request_key AS "internalRequestKey",p.fingerprint
  FROM assembly_platform_trial_requests p JOIN assembly_candidates c ON c.id=p.candidate_id WHERE p.request_key=$1`;

@Controller('/v1/assembly-platform/trials')
@UseGuards(AssemblyPlatformAuthGuard)
export class AssemblyPlatformTrialsController {
  constructor(@Inject(CONTROL_PLANE_DATA_SOURCE) private readonly db:DataSource,
    @Inject(AssemblyService) private readonly assembly:AssemblyService,
    @Inject(AssemblyResourcesService) private readonly resources:AssemblyResourcesService,
    @Inject(TaskService) private readonly tasks:TaskService,
    @Inject(TaskInputService) private readonly inputs:TaskInputService) {}

  @Post('uploads')
  async upload(@Req() request:FastifyRequest) {
    requireTestRole();
    if (!request.isMultipart()) throw new BadRequestException('请用 multipart/form-data 上传样例附件。');
    const part=await request.file({limits:{files:1,fileSize:this.inputs.limits().maxFileBytes}});
    if (!part || part.fieldname!=='file') {
      part?.file.resume();
      throw new BadRequestException('附件字段必须命名为 file。');
    }
    return {upload:await this.inputs.stageUpload({ownerSubject:owner,originalFilename:part.filename,mediaType:part.mimetype,stream:part.file})};
  }

  @Post()
  async create(@Body() raw:unknown) {
    requireTestRole();
    const input=trialInput(raw);
    const root=join(this.assembly.root,'candidates');
    await mkdir(root,{recursive:true,mode:0o700});
    const temp=await mkdtemp(join(root,'.trial-import-')),staged=join(temp,'package');
    try {
      const pkg=await extractCandidateArchive(input.archive,staged,input.packageDigest);
      if (pkg.config.agentId!==input.agentId || pkg.config.version!==input.version)
        throw new BadRequestException('提交的智能体标识或版本与封包不符。');
      const [previous]=await this.db.query<Binding[]>(boundRequest,[input.requestId]);
      if (!previous) await checkPlatformPackageResources(pkg,this.resources,this.assembly);
      const binding=previous??await this.db.transaction(async tx=>{
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,8122))',[input.requestId]);
        const [duplicate]=await tx.query<Binding[]>(boundRequest,[input.requestId]);
        if (duplicate) return duplicate;
        const candidate=await this.bindCandidate(tx,root,staged,input.packageDigest,pkg);
        const internalRequestKey=randomUUID();
        await tx.query('INSERT INTO assembly_platform_trial_requests(request_key,fingerprint,candidate_id,internal_request_key) VALUES($1,$2,$3,$4)',
          [input.requestId,input.payloadHash,candidate.candidateId,internalRequestKey]);
        return {...candidate,internalRequestKey,fingerprint:input.payloadHash};
      });
      if (binding.fingerprint!==input.payloadHash) throw new ConflictException('此请求编号已用于不同的封包或样例。');
      const run=await this.assembly.trial(binding.draftId,{...input.trial,candidateId:binding.candidateId,requestId:binding.internalRequestKey},owner);
      return {trialId:run.id,taskId:run.taskId,state:run.state,trialMode:run.trialMode,transactionId:run.transactionId};
    } finally {
      await rm(temp,{force:true,recursive:true});
    }
  }

  private async bindCandidate(tx:EntityManager,root:string,staged:string,digest:string,pkg:PackageInfo) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,8123))',[digest]);
    const [existing]=await tx.query<{draftId:string;candidateId:string}[]>(`SELECT d.id AS "draftId",c.id AS "candidateId" FROM assembly_drafts d
      JOIN assembly_candidates c ON c.draft_id=d.id AND c.package_digest=d.external_package_digest WHERE d.external_package_digest=$1`,[digest]);
    if (existing) return existing;
    // A retry can adopt the verified directory if the process exited between rename and the SQL commit.
    const key=fingerprint(['assembly-platform-candidate',digest]);
    const candidateId=[key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20,32)].join('-');
    const destination=join(root,candidateId);
    const exists=await lstat(destination).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;return null;});
    if (exists) await verifyCandidate(destination,digest);
    else await rename(staged,destination);
    const draftId=randomUUID(),config=JSON.stringify(pkg.config);
    for (const skill of pkg.resources.skills) await lockedRow(tx,'skill',skill,true);
    for (const tool of pkg.resources.mcpTools) await lockedRow(tx,'mcp',tool,true);
    await tx.query('INSERT INTO assembly_drafts(id,description,config,external_package_digest) VALUES($1,$2,$3::jsonb,$4)',[draftId,pkg.config.description,config,digest]);
    await tx.query(`INSERT INTO assembly_candidates(id,draft_id,revision,config,package_path,package_digest,resource_lock,build_environment)
      VALUES($1,$2,1,$3::jsonb,$4,$5,$6::jsonb,$7)`,[candidateId,draftId,config,destination,digest,JSON.stringify(pkg.resources),pkg.buildEnvironment]);
    await tx.query('UPDATE assembly_drafts SET workspace_candidate_id=$2 WHERE id=$1',[draftId,candidateId]);
    return {draftId,candidateId};
  }

  private async owned(id:string):Promise<OwnedRun> {
    requireTestRole();
    const [row]=await this.db.query<OwnedRun[]>(`SELECT r.id AS "trialId",r.task_id AS "taskId",c.id AS "candidateId",c.draft_id AS "draftId",
      c.config->>'agentId' AS "agentId",c.config->>'version' AS version,c.package_digest AS "packageDigest",
      (SELECT max(occurred_at) FROM task_activity_events WHERE task_id=r.task_id AND kind='trial_user_accepted') AS "acceptedAt"
      FROM assembly_platform_trial_requests p JOIN assembly_runs r ON r.request_key=p.internal_request_key AND r.candidate_id=p.candidate_id
      JOIN assembly_candidates c ON c.id=r.candidate_id AND c.package_digest=r.package_digest WHERE r.id=$1`,[id]);
    if (!row) throw new NotFoundException('未找到装配平台提交的试跑。');
    return row;
  }

  @Get(':id')
  async detail(@Param('id') id:string) {
    const owned=await this.owned(id);
    const [row]=await this.db.query<TrialRow[]>(runView+' WHERE r.id=$1',[id]);
    const run=trialReport(row);
    let receipt;
    if (row.accepted && row.state==='accepted' && owned.acceptedAt) {
      assertPublishable({id:owned.candidateId,packageDigest:owned.packageDigest},row);
      verifyBusinessCriteria(row);
      receipt=signTrialReceipt({agentId:owned.agentId,version:owned.version,packageDigest:owned.packageDigest,
        trialId:id,taskId:owned.taskId,acceptedAt:owned.acceptedAt.toISOString()});
    }
    return {trialId:id,taskId:row.taskId,state:row.state,readyForPromotion:!!receipt,...(receipt && {receipt}),run};
  }

  @Post(':id/accept')
  async accept(@Param('id') id:string,@Body() raw:unknown) {
    const owned=await this.owned(id),body=record(raw??{});
    if (Object.keys(body).some(key=>key!=='feedback' && key!=='reviewId')) throw new BadRequestException('认可测试仅接受 reviewId 和 feedback。');
    await this.assembly.trials.accept(owned.draftId,id,{candidateId:owned.candidateId,packageDigest:owned.packageDigest,
      feedback:body.feedback,reviewId:body.reviewId});
    return this.detail(id);
  }

  @Get(':id/task')
  async task(@Param('id') id:string) {
    const {taskId}=await this.owned(id);
    return this.tasks.getTaskDetail(taskId);
  }

  @Get(':id/artifacts/:artifactId')
  async artifact(@Param('id') id:string,@Param('artifactId') artifactId:string,@Res() response:FastifyReply) {
    const {taskId}=await this.owned(id),file=await this.tasks.downloadArtifact(taskId,artifactId);
    return response.type(file.mediaType).header('content-disposition',contentDisposition(file.fileName)).header('x-content-type-options','nosniff').send(file.content);
  }

  @Post(':id/interactions/:interactionId/respond')
  async respond(@Param('id') id:string,@Param('interactionId') interactionId:string,@Headers('idempotency-key') key:string|undefined,@Body() raw:unknown) {
    const {taskId}=await this.owned(id);
    return this.tasks.respondToInteraction({taskId,interactionId,...interactionAnswer(record(raw),key)},owner);
  }

  @Post(':id/stop') @HttpCode(200)
  async stop(@Param('id') id:string) {
    const {taskId}=await this.owned(id);
    return this.tasks.stopTask(taskId);
  }
}
