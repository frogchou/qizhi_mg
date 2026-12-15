import { Value } from '@sinclair/typebox/value';
import type { EntityManager } from 'typeorm';
import { AgentDeliverySchema } from '../../../../packages/agent-protocol/src/delivery.js';

/** The user-facing result projection. Full result bodies are never replaced by execution acknowledgements. */
export type DeliveryResultNode = {
  nodeKey: string; capability: string | null; output: Record<string, unknown> | null; dependsOn?: string[];
};
export type TaskDelivery = {
  revisionNumber: number;
  answers: Array<{ nodeKey: string; title: string; body: string; format: 'markdown' | 'text' }>;
  artifactIds: string[];
  supportingArtifactIds: string[];
  previousArtifactIds?: string[];
};
type Row = Record<string, unknown>;

/** Read the current user-facing deliverables for a locked channel order. */
export async function readChannelDelivery(db: Pick<EntityManager,'query'>, taskId: string) {
  const [task] = await db.query('SELECT state,revision_number,current_plan_version,planner_summary FROM tasks WHERE id=$1',[taskId]);
  const plans = await db.query('SELECT id,version FROM task_plans WHERE task_id=$1 ORDER BY version',[taskId]);
  const nodes = await db.query(`SELECT n.id,n.plan_id,n.state,n.node_key,n.capability,n.output,n.depends_on FROM task_nodes n
    JOIN task_plans p ON p.id=n.plan_id WHERE p.task_id=$1 AND NOT EXISTS
    (SELECT 1 FROM task_capability_calls c WHERE c.child_node_id=n.id) ORDER BY n.created_at,n.id`,[taskId]);
  const artifacts = await db.query<Array<Row & {id:string;file_name:string;size_bytes:string}>>(`SELECT id,task_node_id,original_path,file_name,sha256,revision,size_bytes
    FROM task_artifacts WHERE task_id=$1 ORDER BY created_at,id`,[taskId]);
  const revisions = await db.query('SELECT revision_number,plan_version FROM task_revisions WHERE task_id=$1',[taskId]);
  const acceptanceRounds = await db.query('SELECT revision_number,round,assessment FROM task_acceptance_rounds WHERE task_id=$1',[taskId]);
  const delivery = buildTaskDelivery({task,plans,nodes,artifacts,revisions,acceptanceRounds});
  const byId = new Map(artifacts.map(f=>[f.id,f]));
  return {answers:delivery.answers, files:delivery.artifactIds.map(id=>{
    const f=byId.get(id)!;
    return {id,filename:f.file_name,size:Number(f.size_bytes)};
  })};
}
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.map(object) : [];
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const strings = (v: unknown): string[] => Array.isArray(v) ? v.map(text).filter(Boolean) : [];
const quality = (node: DeliveryResultNode) => node.capability?.startsWith('quality.') === true;

function declaredDelivery(node: DeliveryResultNode) {
  const delivery = node.output?.delivery;
  return Value.Check(AgentDeliverySchema, delivery) ? delivery : undefined;
}

function legacyAnswer(node: DeliveryResultNode): string {
  if (node.output?.status === 'failed') return '';
  const data = object(node.output?.output);
  for (const key of ['answer', 'text']) if (text(data[key])) return text(data[key]);
  // Older review-only plans put the requested analysis in findings. Recover the
  // actual messages without rerunning the agent or changing historical results.
  const findings = rows(data.findings).filter(f => text(f.message));
  if (findings.length) return findings.map((f, i) => {
    const location = text(f.path) || text(f.title);
    return `### ${i + 1}. ${location || '分析结论'}\n\n${text(f.message)}`;
  }).join('\n\n');
  return text(data.summary) || text(data.message);
}

function nodeAnswers(node: DeliveryResultNode, fallbackTitle: string): TaskDelivery['answers'] {
  if (node.output?.status === 'failed') return [];
  const delivery = declaredDelivery(node);
  if (!delivery) {
    const body = legacyAnswer(node);
    return body ? [{ nodeKey: node.nodeKey, title: fallbackTitle, body, format: 'markdown' }] : [];
  }
  const answers: TaskDelivery['answers'] = [];
  for (const item of delivery.items) {
    if (item.kind === 'text') answers.push({nodeKey: node.nodeKey, title: item.title ?? fallbackTitle, body: item.body, format: item.format});
    if (item.kind === 'operation') answers.push({nodeKey: node.nodeKey, title: item.title ?? '操作结果',
      body: item.receipt ? item.summary+'\n\n回执编号　'+item.receipt : item.summary, format: 'text'});
  }
  return answers;
}

export function nodeAnswer(node: DeliveryResultNode): string {
  return nodeAnswers(node, node.nodeKey).map(answer => answer.body).join('\n\n');
}

export function selectDeliveryNodes<T extends DeliveryResultNode>(nodes: T[]): T[] {
  const available = nodes.filter(n => n.output?.status !== 'failed' && (nodeAnswer(n) || rows(n.output?.artifacts).length));
  const hasReviewAnalysis = available.some(n => quality(n) && rows(object(n.output?.output).findings).length > 0);
  const producers = available.filter(n => !quality(n) && !(hasReviewAnalysis && n.capability === 'knowledge.retrieve'));
  const candidates = producers.length ? producers : available;
  const byKey = new Map(nodes.map(n => [n.nodeKey, n]));
  const consumed = new Set<string>();
  const visit = (key: string, seen: Set<string>) => {
    if (seen.has(key)) return;
    seen.add(key);
    for (const parent of byKey.get(key)?.dependsOn ?? []) { consumed.add(parent); visit(parent, seen); }
  };
  for (const node of candidates) visit(node.nodeKey, new Set());
  return candidates.filter(n => !consumed.has(n.nodeKey));
}

export function primaryArtifactPaths(node: DeliveryResultNode): string[] {
  const data = object(node.output?.output);
  const declared = rows(node.output?.artifacts).map(a => text(a.path)).filter(Boolean);
  const delivery = declaredDelivery(node);
  if (delivery) return delivery.items.flatMap(item => item.kind === 'file' && declared.includes(item.path) ? [item.path] : []);
  if (Array.isArray(data.deliveryArtifactPaths)) return strings(data.deliveryArtifactPaths).filter(p => declared.includes(p));
  return declared.filter(p => !(quality(node) && ['acceptance-criteria.json', 'quality-assessment.json'].includes(p.replaceAll('\\', '/').split('/').at(-1)!)));
}

/** Attach only a separately requested public research answer, never intermediate source files. */
export function researchBriefs(nodes:DeliveryResultNode[],goal:string,criteria:{basis:string;artifactKind?:string}[]){
  const brief=/简报|摘要|总结|综述|快报|报告|\b(?:briefing|digest|summary)\b/i;
  const fileOnly=/(?:只|仅)(?:需|要|用|交付|发送|提供|输出|给我|一个|一份|生成|保存|成|为|\s){0,6}[^，。；\n]{0,24}pdf|不(?:需要|要|用)(?:另行|另|单独)?(?:发送|提供|生成)?(?:简报|摘要|正文)|\bpdf\s+only\b/i;
  if(!brief.test(goal)||fileOnly.test(goal))return [];
  const standalone=criteria.some(c=>c.artifactKind==='none' && brief.test(c.basis) && !/pdf/i.test(c.basis));
  const explicit=goal.split(/[，,。；;\n]|并且?|同时|以及|另外|\band\b/i).some(part=>brief.test(part)&&!/pdf/i.test(part));
  if(!standalone && !explicit)return [];
  const parents=new Set(selectDeliveryNodes(nodes).filter(n=>primaryArtifactPaths(n).some(p=>/\.pdf$/i.test(p)))
    .flatMap(n=>n.dependsOn??[]));
  return nodes.filter(n=>parents.has(n.nodeKey)).flatMap(n=>{
    const answer=webBrief(n);
    return answer?[{node:n.nodeKey,answer,files:[] as string[],kind:'research_brief' as const}]:[];
  });
}

function webBrief(node:DeliveryResultNode){
  if(node.capability!=='research.web'||node.output?.status!=='succeeded'||!rows(node.output.evidence).length)return '';
  const body=nodeAnswer(node);
  if(!body)return '';
  const sources=rows(object(node.output.output).sources).flatMap(s=>{
    const url=text(s.url);
    if(!/^https?:\/\/[^\s]+$/i.test(url))return [];
    return ['['+text(s.id)+'] '+text(s.title)+' '+url];
  });
  return ['## 检索简报',body,...(sources.length?['### 来源',sources.join('\n')]:[])].join('\n\n');
}

export function buildTaskDelivery(input: { task: Row; plans: Row[]; nodes: Row[]; artifacts: Row[]; revisions?: Row[]; acceptanceRounds?: Row[]; interactions?: {state:string;title:string;prompt:string;previewArtifactIds?:string[]}[] }): TaskDelivery {
  const { task } = input;
  const revisionNumber = Number(task.revision_number ?? task.revisionNumber ?? 0);
  const delivery: TaskDelivery = { revisionNumber, answers: [], artifactIds: [], supportingArtifactIds: [] };
  const revision = input.revisions?.find(r => Number(r.revisionNumber ?? r.revision_number) === revisionNumber);
  if(revisionNumber>0 && revision){
    const current=revision.planVersion??revision.plan_version;
    const oldPlanIds=new Set(input.plans.filter(p=>current==null || Number(p.version)<Number(current)).map(p=>p.id));
    const oldNodes=new Map(input.nodes.filter(n=>oldPlanIds.has(n.plan_id??n.planId)).map(n=>[n.id,n]));
    const previous=input.artifacts.filter(f=>{
      const node=oldNodes.get(f.taskNodeId??f.task_node_id), path=text(f.originalPath??f.original_path);
      if(!node)return false;
      const result=object(node.output);
      return primaryArtifactPaths({nodeKey:text(node.node_key),capability:text(node.capability),output:result}).includes(path) &&
        rows(result.artifacts).some(a=>a.path===path && a.sha256===f.sha256);
    }).map(f=>text(f.id)).filter(Boolean);
    if(previous.length)delivery.previousArtifactIds=previous;
  }
  // An amendment retains the old plan pointer until compilation commits. Never
  // serve that previous delivery as the result of the new pending revision.
  if (revisionNumber > 0 && (!revision || (revision.planVersion ?? revision.plan_version) == null)) return delivery;
  const version = revisionNumber > 0 ? Number(revision!.planVersion ?? revision!.plan_version)
    : Number(task.current_plan_version ?? task.planVersion ?? Math.max(0, ...input.plans.map(p => Number(p.version))));
  const plan = input.plans.find(p => Number(p.version) === version);
  const current = input.nodes.filter(n => plan && (n.plan_id ?? n.planId) === plan.id)
    .filter(n => (!n.state || n.state === 'completed') && object(n.output).status !== 'failed');
  const normalized = current.map(n => ({ id: text(n.id), nodeKey: text(n.node_key ?? n.nodeKey),
    capability: text(n.capability) || null, output: object(n.output), dependsOn: strings(n.depends_on ?? n.dependsOn) }));
  for (const node of input.nodes) {
    if (!plan || (node.plan_id ?? node.planId) !== plan.id || node.state !== 'failed') continue;
    const result = object(object(node.output).output);
    if (result.failureStage === 'artifact_archive' && text(result.completedText)) {
      delivery.answers.push({nodeKey:text(node.node_key ?? node.nodeKey),title:'智能体执行回报（文件归档失败）',body:text(result.completedText),format:'markdown'});
    }
  }
  const selected = selectDeliveryNodes(normalized);
  // Replay only the exact answer included in the current assessment. Old orders stay unchanged.
  const round = input.acceptanceRounds?.filter(r => Number(r.revision_number ?? r.revisionNumber ?? 0) === revisionNumber)
    .sort((a,b)=>Number(a.round)-Number(b.round)).at(-1);
  for(const entry of rows(object(round?.assessment).deliveries)){
    if(entry.kind!=='research_brief')continue;
    const source=normalized.find(n=>n.nodeKey===entry.node);
    if(!source || selected.includes(source))continue;
    const body=webBrief(source);
    if(body && body===entry.answer)
      delivery.answers.push({nodeKey:source.nodeKey,title:'检索简报',body,format:'markdown'});
  }
  const titles: Record<string, string> = { 'document.analyze': '文件分析与用途说明', 'quality.define_and_verify': '文档分析与审阅结论',
    'presentation.create': '演示文稿', 'web.research': '资料研究', 'knowledge.retrieve': '知识检索结果' };
  for (const node of selected) {
    delivery.answers.push(...nodeAnswers(node, titles[node.capability ?? ''] ?? node.nodeKey));
  }
  const latestFiles = new Map<string, Row>();
  for (const file of input.artifacts) {
    const nodeId = text(file.taskNodeId ?? file.task_node_id);
    const node = normalized.find(n => n.id === nodeId);
    if (!node) continue;
    const path = text(file.originalPath ?? file.original_path);
    const declarations = rows(node.output.artifacts);
    if (!declarations.some(a => text(a.path) === path && text(a.sha256) === text(file.sha256))) continue;
    const key = nodeId + '\0' + path;
    const previous = latestFiles.get(key);
    if (!previous || Number(file.revision) > Number(previous.revision)) latestFiles.set(key, file);
  }
  for (const file of latestFiles.values()) {
    const node = selected.find(n => n.id === (file.taskNodeId ?? file.task_node_id));
    const primary = node && primaryArtifactPaths(node).includes(text(file.originalPath ?? file.original_path));
    (primary ? delivery.artifactIds : delivery.supportingArtifactIds).push(text(file.id));
  }
  for(const interaction of input.interactions??[]){
    if(interaction.state!=='pending')continue;
    for(const id of interaction.previewArtifactIds??[]) {
      if(input.artifacts.some(file=>file.id===id)&&!delivery.artifactIds.includes(id))delivery.artifactIds.push(id);
    }
    // Older publisher versions associated files by digest instead of attempt.
    if(interaction.previewArtifactIds?.length || interaction.title!=='确认发布语录')continue;
    const sha=/^图片 SHA-256　([0-9a-f]{64})$/m.exec(interaction.prompt)?.[1];
    const file=sha && input.artifacts.find(f=>f.sha256===sha);
    if(file && !delivery.artifactIds.includes(text(file.id)))delivery.artifactIds.push(text(file.id));
  }
  const planner = object(task.planner_summary ?? task.planSummary);
  if (!delivery.answers.length && !normalized.length && planner.mode === 'direct_answer' && text(planner.summary)) {
    delivery.answers.push({ nodeKey: 'control_plane.answer', title: '任务答复', body: text(planner.summary), format: 'markdown' });
  }
  // Compatibility for old direct deliveries with only a persisted acceptance
  // snapshot. Current node results always take precedence over this snapshot.
  if (!delivery.answers.length && !normalized.length && ['accepted', 'awaiting_review'].includes(text(task.state))) {
    for (const item of rows(object(round?.assessment).deliveries)) if (text(item.answer))
      delivery.answers.push({ nodeKey: text(item.node) || 'answer', title: '任务成果', body: text(item.answer), format: 'markdown' });
  }
  return delivery;
}
