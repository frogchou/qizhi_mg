import type { EntityManager } from 'typeorm';
import type { AssistantResponse } from '../../../../packages/assembled-agent/src/generator.js';
import { confirmedProposal, fingerprint, selections, type DraftConfig } from './rules.js';
import { enqueue, type Operation, type Snapshot } from './operations.js';
import { checkAssemblyTarget } from './upgrade.js';
import { generationHistory } from './generation-history.js';

type Draft = {
  revision: number;
  description: string;
  config: DraftConfig;
  messages: Snapshot['messages'];
  baseRelease: Pick<DraftConfig,'agentId'|'version'> | null;
};
const userTurns = (messages:Snapshot['messages']) => messages.filter(m => m.role === 'user');

export async function completeAssistantTurn(db:EntityManager,op:Operation,draft:Draft,result:AssistantResponse) {
  const stale = draft.revision !== op.revision || fingerprint(userTurns(draft.messages)) !== fingerprint(userTurns(op.snapshot.messages));
  const oneClick = op.snapshot.generateWhenReady === true;
  let content: string;
  let generationId: string | undefined;
  if (result.kind === 'clarification') content = result.question;
  else if (result.kind === 'answer') content = result.reply;
  else if (stale) content = '这份建议基于较早的编辑内容。你可以继续补充当前版本。';
  else {
    const {config,suggestions} = confirmedProposal(draft.config,result.config,!!draft.baseRelease);
    await checkAssemblyTarget(db,config,draft.baseRelease);
    const changed = fingerprint(draft.config) !== fingerprint(config);
    const revision = draft.revision + Number(changed);
    await db.query('UPDATE assembly_drafts SET config=$2::jsonb,suggestions=$3::jsonb,revision=$4,updated_at=now() WHERE id=$1',
      [op.draft_id,JSON.stringify(config),JSON.stringify(suggestions),revision]);
    content = result.reply || `已整理《${config.displayName}》的业务流程和验收条件。`;
    const needsSelection = selections.some(key => suggestions[key].some((id:string) => !config[key].includes(id)));
    if (oneClick && needsSelection) {
      content += ' 请在「资源与权限」核对建议并勾选需要的资源，再点击「生成智能体」使用当前选择。';
    } else if (oneClick) {
      await checkAssemblyTarget(db,config,draft.baseRelease,true);
      const snapshot = {config,description:draft.description,messages:draft.messages,assistantTurnId:op.id,
        ...await generationHistory(db,op.draft_id,config,draft.baseRelease)};
      const next=await enqueue(db,op.draft_id,revision,'generate','assistant-turn:'+op.id,{assistantTurnId:op.id,revision},snapshot);
      generationId=next.id;
      content += ' 已开始生成该版本的程序和测试用例。';
    }
  }
  const entry = {role:'assistant',content,operationId:op.id,...(generationId && {generationId}),
    ...(stale && result.kind==='draft' && {proposal:result.config})};
  await db.query('UPDATE assembly_drafts SET messages=messages||$2::jsonb,updated_at=now() WHERE id=$1',[op.draft_id,JSON.stringify([entry])]);
  await db.query("UPDATE assembly_operations SET state='completed',message=$2,updated_at=now() WHERE id=$1",[op.id,content.slice(0,1400)]);
}
