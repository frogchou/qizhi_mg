import type {Assessment,Criterion} from '../tasks/delivery-acceptance.js';

export type ReviewDecision = 'accept'|'subjective'|'missing'|'uncertain'|'error';

// Only a standalone aesthetic preference may remain subjective. Mixed requirements
// (e.g. "美观且包括本月销售额") still need evidence for the whole requirement.
const preference=/^(?:要求|整体|画面|视觉|风格|排版|配色|设计|布局|整体风格|整体设计|整体视觉|整体画面|视频画面){0,3}(?:要|需要|应当|尽量|符合我的|符合个人)?(?:简洁美观|美观大方|美观|好看|有美感|高级感|大气|简约|协调|个人审美|审美偏好|审美)[。！!]?$/u;

export function reviewDecision(criteria:Criterion[],assessment:Assessment,hasResult:boolean):ReviewDecision {
  if (!Array.isArray(criteria) || !criteria.length || assessment?.error || !Array.isArray(assessment?.items) ||
      !Array.isArray(assessment.evidence)) return 'error';
  if (!hasResult) return 'missing';
  const evidence=new Set(assessment.evidence.map(e=>e.id));
  let subjective=false;
  for (const c of criteria) {
    if (c.priority==='optional') continue;
    const item=assessment.items.find(i=>i.id===c.id);
    if (!item) return 'error';
    if (item.status==='missing') return 'missing';
    if (item.status==='uncertain' && preference.test(c.basis?.trim()) && (!c.artifactKind || c.artifactKind==='none')) {
      subjective=true;
      continue;
    }
    if (item.status!=='met' || !item.evidenceIds?.length || !item.evidenceIds.every(id=>evidence.has(id))) return 'uncertain';
  }
  if (subjective) return 'subjective';
  return assessment.review?'uncertain':'accept';
}
