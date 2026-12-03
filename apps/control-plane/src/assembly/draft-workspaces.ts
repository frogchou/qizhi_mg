import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DataSource, EntityManager } from 'typeorm';
import type { AssemblyWorkspaceContext } from '../../../../packages/assembled-agent/src/draft-workspace-context.js';
import { DraftWorkspaceFiles, type WorkspaceInputRef } from './draft-workspace-files.js';
import { candidateSource } from './upgrade.js';
import { record } from './rules.js';

export type WorkspaceSelection = {candidateId:string|null; packageDigest:string|null; inputs:WorkspaceInputRef[]};
type WorkspaceRow = WorkspaceSelection & {revision:number};
type TextFile = {path:string;content:string};
const visiblePaths = new Set(['agent.yaml','src/business.ts','schemas/input.schema.json','schemas/result.schema.json','tests/cases.json']);

/** A released version can be the initial source of an upgrade before this draft has its own candidate. */
export async function workspaceSelection(db:EntityManager,id:string,lock=false):Promise<WorkspaceRow> {
  const [row]=await db.query<WorkspaceRow[]>(`SELECT d.revision,d.workspace_inputs AS inputs,c.id AS "candidateId",
    c.package_digest AS "packageDigest" FROM assembly_drafts d
    LEFT JOIN assembly_releases r ON r.agent_id=d.base_release->>'agentId' AND r.version=d.base_release->>'version' AND r.state='registered'
    LEFT JOIN assembly_candidates c ON c.id=coalesce(d.workspace_candidate_id,r.candidate_id)
    WHERE d.id=$1 AND d.deleted_at IS NULL`+(lock?' FOR UPDATE OF d':''),[id]);
  if(!row) throw new NotFoundException('未找到可编辑的装配草稿。');
  return row;
}

export function frozenWorkspace({inputs,candidateId,packageDigest}:WorkspaceSelection):WorkspaceSelection {
  return {inputs,candidateId,packageDigest};
}

/** Expose the editable project, without the resource bundle, compiled output or internal runtime metadata. */
function projectSource(files:TextFile[]):TextFile[] {
  const result=files.filter(f=>visiblePaths.has(f.path)||f.path.startsWith('scripts/')).map(f=>({path:'agent/'+f.path,content:f.content}));
  const build=files.find(f=>f.path==='build.json');
  const directions=build && JSON.parse(build.content).nativeInstructions;
  if(typeof directions==='string' && directions.length) result.push({path:'agent/native-instructions.md',content:directions});
  return result.sort((a,b)=>a.path.localeCompare(b.path,'en'));
}

async function sources(db:EntityManager,state:Pick<WorkspaceSelection,'candidateId'|'packageDigest'>) {
  if(!state.candidateId) return [];
  return projectSource(await candidateSource(db,state.candidateId,state.packageDigest??undefined));
}

/** Only classified public errors cross the desktop bridge; OS and database errors stay in the server log. */
export async function workspaceResponse<T>(read:()=>Promise<T>):Promise<T> {
  try {return await read();}
  catch(error) {
    if(!(error instanceof HttpException)) throw error;
    const status=error.getStatus();
    const code=status===404?'assembly_workspace_not_found':status===409?'assembly_workspace_conflict':'assembly_workspace_invalid';
    throw new HttpException({statusCode:status,code,message:error.message},status);
  }
}

export class DraftWorkspaces {
  readonly disk:DraftWorkspaceFiles;
  constructor(private readonly db:DataSource,root:string) {this.disk=new DraftWorkspaceFiles(root);}

  private describe(id:string,row:WorkspaceRow,files:TextFile[]) {
    return {draftId:id,revision:row.revision,location:this.disk.location(id),candidateId:row.candidateId,importRoots:this.disk.importRoots,
      files:[...row.inputs.map(f=>({...f,kind:'input' as const})),...files.map(f=>({path:f.path,bytes:Buffer.byteLength(f.content),
        sha256:createHash('sha256').update(f.content).digest('hex'),kind:'source' as const}))]};
  }

  async view(id:string) {
    // Get the latest committed selection and hold the row lock until its stable directory is up to date.
    return this.db.transaction(async m=>{
      const row=await workspaceSelection(m,id,true), files=await sources(m,row);
      await this.disk.materialize(id,row.inputs,row.candidateId,files);
      return this.describe(id,row,files);
    });
  }

  async import(id:string,raw:unknown) {
    const body=record(raw);
    const receipt=await this.db.transaction(async m=>{
      const row=await workspaceSelection(m,id,true);
      if(!Number.isInteger(body.revision)) throw new BadRequestException('需要草稿修订号。');
      if(row.revision!==body.revision) throw new ConflictException('草稿已有更新，请刷新工作区后重试。');
      const result=await this.disk.prepareImport(id,{files:body.files,serverPath:body.serverPath},row.inputs);
      if(!isDeepStrictEqual(result.files,row.inputs)) {
        await m.query('UPDATE assembly_drafts SET workspace_inputs=$2::jsonb,revision=revision+1,updated_at=now() WHERE id=$1',[id,JSON.stringify(result.files)]);
        row.inputs=result.files;row.revision++;
      }
      // The editor may rebase *its own* pending edits only on this receipt, never on a subsequent editor's revision.
      return {...this.describe(id,row,await sources(m,row)),skipped:result.skipped};
    });
    await this.view(id);
    return receipt;
  }

  async read(id:string,raw:unknown) {
    const {path}=record(raw);
    if(typeof path!=='string' || path.length>2048) throw new BadRequestException('请选择工作区清单中的文件。');
    const row=await workspaceSelection(this.db.manager,id);
    const input=row.inputs.find(f=>f.path===path);
    if(input) return {path,content:await this.disk.readInput(id,input)};
    const source=(await sources(this.db.manager,row)).find(f=>f.path===path);
    if(!source) throw new NotFoundException('该文件未列入这份草稿的工作区。');
    return source;
  }

  async modelContext(id:string,selection:WorkspaceSelection,priorFiles?:TextFile[]):Promise<AssemblyWorkspaceContext> {
    const files=priorFiles?projectSource(priorFiles):await sources(this.db.manager,selection);
    for(const ref of selection.inputs) files.push({path:ref.path,content:await this.disk.readInput(id,ref)});
    return {location:this.disk.location(id),baseCandidateId:selection.candidateId,files};
  }

  async inheritInputs(db:EntityManager,draftId:string,baseCandidateId:string) {
    const [source]=await db.query<{draftId:string;inputs:WorkspaceInputRef[]|null}[]>(`SELECT c.draft_id AS "draftId",
      op.snapshot->'workspace'->'inputs' AS inputs FROM assembly_candidates c LEFT JOIN assembly_operations op
      ON op.id=c.id AND op.draft_id=c.draft_id AND op.kind='generate' WHERE c.id=$1`,[baseCandidateId]);
    if(!source?.inputs?.length) return;
    const files=[];
    for(const ref of source.inputs) files.push({path:ref.path.slice('inputs/'.length),content:await this.disk.readInput(source.draftId,ref)});
    const imported=await this.disk.prepareImport(draftId,{files},[]);
    if(!isDeepStrictEqual(imported.files,source.inputs)) throw new ConflictException('来源版本的工作区资料未能完整还原。');
    await db.query('UPDATE assembly_drafts SET workspace_inputs=$2::jsonb WHERE id=$1',[draftId,JSON.stringify(imported.files)]);
  }
}
