import type { EntityManager } from 'typeorm';
import type { AssistantResponse } from '../../../../packages/assembled-agent/src/generator.js';
import { confirmedProposal, field, fingerprint, selections, type DraftConfig } from './rules.js';
import { enqueue, type Operation, type Snapshot } from './operations.js';
import { checkAssemblyTarget } from './upgrade.js';
import { generationHistory } from './generation-history.js';
import { frozenWorkspace, workspaceSelection } from './draft-workspaces.js';

type Draft = {
  revision: number;
  description: string;
  config: DraftConfig;
  messages: Snapshot['messages'];
  baseRelease: Pick<DraftConfig,'agentId'|'version'> | null;
  workspaceEditRequest:string;
  suggestions?:{autoSelect?:string[];pendingRequirement?:Snapshot['pendingRequirement']};
};
const userTurns = (messages:Snapshot['messages']) => messages.filter(m => m.role === 'user'&&!m.sourceRunId);

export async function completeAssistantTurn(db:EntityManager,op:Operation,draft:Draft,result:AssistantResponse) {
  const workspace=frozenWorkspace(await workspaceSelection(db,op.draft_id));
  const stale = draft.revision !== op.revision || fingerprint(userTurns(draft.messages)) !== fingerprint(userTurns(op.snapshot.messages))
    || (op.snapshot.workspace!==undefined && (workspace.candidateId!==op.snapshot.workspace.candidateId || workspace.packageDigest!==op.snapshot.workspace.packageDigest));
  const oneClick = op.snapshot.generateWhenReady === true;
  let content: string;
  let generationId: string | undefined;
  if (result.kind === 'clarification') content = result.question;
  else if (result.kind === 'answer') content = result.reply;
  else if (stale) content = '这份建议基于较早的编辑内容。你可以继续补充当前版本。';
  else if (result.kind === 'partial') {
    const config={...draft.config,displayName:draft.config.displayName||field(result.basics.displayName,'名称',160),
      description:draft.config.description||field(result.basics.description,'用途')};
    const suggestions={...draft.suggestions,pendingRequirement:result.blocker};
    if(fingerprint(config)!==fingerprint(draft.config)||fingerprint(suggestions)!==fingerprint(draft.suggestions??{})) {
      await db.query('UPDATE assembly_drafts SET config=$2::jsonb,suggestions=$3::jsonb,revision=revision+1,updated_at=now() WHERE id=$1',
        [op.draft_id,JSON.stringify(config),JSON.stringify(suggestions)]);
      // A manual generation can be queued while this revision is still being assessed.
      await db.query(`UPDATE assembly_operations SET state='cancelled',message=$3,updated_at=now()
        WHERE draft_id=$1 AND revision=$2 AND kind='generate' AND state IN ('queued','running')`,
        [op.draft_id,draft.revision,'生成已停止，当前草稿仍有待处理的要求：'+result.blocker.requirement]);
    }
    content=`已保存${config.displayName?'《'+config.displayName+'》':''}的装配草稿。\n待处理的要求：${result.blocker.requirement}\n原因：${result.blocker.reason}\n${result.reply}`;
  }
  else {
    const {config,suggestions} = confirmedProposal(draft.config,result.config,!!draft.baseRelease);
    if(!draft.baseRelease&&Array.isArray(draft.suggestions?.autoSelect)){
      for(const key of selections){
        if(draft.suggestions.autoSelect.includes(key))config[key]=suggestions[key];
        else suggestions[key]=config[key];
      }
    }
    await checkAssemblyTarget(db,config,draft.baseRelease);
    const requestedChange=userTurns(op.snapshot.messages).at(-1)?.content??draft.description;
    const changed = !!draft.suggestions?.pendingRequirement || fingerprint(draft.config) !== fingerprint(config) ||
      (workspace.candidateId!==null && draft.workspaceEditRequest!==requestedChange);
    const revision = draft.revision + Number(changed);
    await db.query('UPDATE assembly_drafts SET config=$2::jsonb,suggestions=$3::jsonb,revision=$4,workspace_edit_request=$5,updated_at=now() WHERE id=$1',
      [op.draft_id,JSON.stringify(config),JSON.stringify(suggestions),revision,requestedChange]);
    content = result.reply || `已整理《${config.displayName}》的工作步骤和用户期望。`;
    const needsSelection = selections.some(key => suggestions[key].some((id:string) => !config[key].includes(id)));
    if (oneClick && needsSelection) {
      content += ' 请在「资源与权限」核对建议并勾选需要的资源，再点击「生成智能体」使用当前选择。';
    } else if (oneClick) {
      await checkAssemblyTarget(db,config,draft.baseRelease,true);
      const snapshot = {config,description:draft.description,messages:draft.messages,assistantTurnId:op.id,workspace,requestedChange,
        ...(op.snapshot.fixedCaseSelection&&{fixedCaseSelection:op.snapshot.fixedCaseSelection}),
        ...await generationHistory(db,op.draft_id,config,draft.baseRelease,workspace.candidateId)};
      const next=await enqueue(db,op.draft_id,revision,'generate','assistant-turn:'+op.id,{assistantTurnId:op.id,revision},snapshot);
      generationId=next.id;
      content += ' 已开始生成该版本的程序和测试用例。';
    }
  }
  if(stale && (result.kind==='clarification'||result.kind==='answer')) content+='（此回复依据提问时的草稿，当前草稿已有更新。）';
  const entry = {role:'assistant',content,operationId:op.id,...(generationId && {generationId}),
    ...(!stale && result.kind==='partial' && {outcome:'partial'}),
    ...(stale && result.kind==='draft' && {proposal:result.config})};
  await db.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify([entry])]);
  await db.query("UPDATE assembly_operations SET state='completed',message=$2,updated_at=now() WHERE id=$1",[op.id,content.slice(0,1400)]);
}
