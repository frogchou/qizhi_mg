import type { AgentTerminalResult, Evidence, TaskEnvelope } from '../../../packages/agent-protocol/src/index.js';

// Leave 256 KiB below Fastify's default 1 MiB request-body limit for transport compatibility.
const callbackBytes = 768 * 1024;
// Up to ~2,700 Chinese characters per original quotation, before it is repeated in the Markdown.
const excerptBytes = 8 * 1024;
const summaryAllowance = 2048;

type Quotation = { item: Evidence; truncated: boolean };
type ResultContext = { envelope: TaskEnvelope; query: string; datasetIds: string[] };

export function boundQuotation(item: Evidence): Quotation {
  if (Buffer.byteLength(item.excerpt) <= excerptBytes) return { item, truncated: false };
  const source = item.excerpt.trimStart();
  const { read } = new TextEncoder().encodeInto(source, new Uint8Array(excerptBytes));
  // Copy only the selected code points so the group cannot keep the full upstream string alive.
  const excerpt = Buffer.from(source.slice(0, read), 'utf16le').toString('utf16le');
  return { item: { ...item, excerpt }, truncated: true };
}

function section({ item, truncated }: Quotation, index: number): string {
  const title = item.title || item.documentId || '检索片段';
  return `\n\n### ${index}. ${title}${truncated ? '（截短摘录）' : ''}\n\n${item.excerpt}\n\n数据集 ${item.datasetId} · 来源 ${item.source}`;
}

function makeResult({ envelope, query, datasetIds }: ResultContext, matchedCount: number, quotes: Quotation[]): AgentTerminalResult {
  const evidence = quotes.map(quote => quote.item);
  const truncatedEvidenceIndexes = quotes.flatMap((quote, index) => quote.truncated ? [index + 1] : []);
  const omittedCount = matchedCount - evidence.length;
  const gap = evidence.length === 0;
  let summary = `已查询 ${datasetIds.length} 个授权数据集，命中 ${matchedCount} 条可核验片段，收录 ${evidence.length} 条。`;
  if (truncatedEvidenceIndexes.length) summary += `其中 ${truncatedEvidenceIndexes.length} 条摘录已截短。`;
  if (omittedCount) summary += `另有 ${omittedCount} 条因回执字节限制省略。`;
  const answer = gap ? `## 证据缺口\n\n${summary} 当前材料不足以回答“${query}”。`
    : `## ${query}\n\n${summary}${quotes.map((quote, index) => section(quote, index + 1)).join('')}`;
  const risks: string[] = [];
  if (matchedCount === 0) risks.push('no_evidence');
  if (truncatedEvidenceIndexes.length) risks.push('evidence_truncated');
  if (omittedCount) risks.push('evidence_omitted');
  return {
    protocolVersion: 'v1', taskId: envelope.taskId, taskNodeId: envelope.taskNodeId, instanceId: envelope.instanceId,
    status: 'succeeded', output: { query, datasetIds, evidenceCount: evidence.length, matchedCount, omittedCount, truncatedEvidenceIndexes, gap, answer, summary },
    evidence, risks, artifacts: [],
  };
}

function wireBytes(context: ResultContext, result: AgentTerminalResult): number {
  return Buffer.byteLength(JSON.stringify({ leaseToken: context.envelope.leaseToken, result }));
}

export function quotationBudget(context: ResultContext): number {
  // Counts, status labels and the human-readable summary have bounded size independent of quote content.
  const available = callbackBytes - wireBytes(context, makeResult(context, 0, [])) - summaryAllowance;
  if (available <= 0) throw new Error('查询和数据集标识已超出检索回执预算，请缩短查询或减少所选数据集。');
  return available;
}

const jsonStringBytes = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2;

function fitQuotation(quote: Quotation, index: number, budget: number): { quote: Quotation; bytes: number } | undefined {
  const objectBytes = Buffer.byteLength(JSON.stringify({ ...quote.item, excerpt: '' }));
  const overhead = (truncated: boolean) => objectBytes + 1
    + jsonStringBytes(section({ item: { ...quote.item, excerpt: '' }, truncated }, index))
    + (truncated ? String(index).length + 1 : 0);
  // Each excerpt is encoded once in evidence and once in the readable answer.
  const size = overhead(quote.truncated) + 2 * jsonStringBytes(quote.item.excerpt);
  if (size <= budget) return { quote, bytes: size };
  const fixedBytes = overhead(true);
  const available = Math.floor((budget - fixedBytes) / 2);
  if (available <= 0) return;
  let used = 0;
  let end = 0;
  for (const character of quote.item.excerpt) {
    const bytes = jsonStringBytes(character);
    if (used + bytes > available) break;
    used += bytes;
    end += character.length;
  }
  const excerpt = quote.item.excerpt.slice(0, end);
  if (!excerpt.trim()) return;
  return { quote: { item: { ...quote.item, excerpt }, truncated: true }, bytes: fixedBytes + 2 * used };
}

export function assembleResult(context: ResultContext, groups: Quotation[][], budget: number): AgentTerminalResult {
  const selected: Quotation[] = [];
  const deferred: Quotation[] = [];
  const matchedCount = groups.reduce((total, group) => total + group.length, 0);
  const ranks = groups.reduce((highest, group) => Math.max(highest, group.length), 0);
  let remaining = budget;
  function add(quote: Quotation, allowance: number): boolean {
    const fitted = fitQuotation(quote, selected.length + 1, allowance);
    if (!fitted) return false;
    selected.push(fitted.quote);
    remaining -= fitted.bytes;
    return true;
  }
  for (let rank = 0; rank < ranks && remaining > 0; rank++) {
    const round = groups.flatMap(group => group[rank] ? [group[rank]] : []);
    for (const [position, quote] of round.entries()) {
      const share = Math.floor(remaining / (round.length - position));
      if (!add(quote, share)) deferred.push(quote);
    }
  }
  // A large source identifier may fit after shorter hits in other datasets have had their turn.
  for (const quote of deferred) {
    if (remaining <= 0) break;
    add(quote, remaining);
  }
  const result = makeResult(context, matchedCount, selected);
  if (wireBytes(context, result) > callbackBytes) throw new Error('检索回执超过可交付字节上限。');
  return result;
}
