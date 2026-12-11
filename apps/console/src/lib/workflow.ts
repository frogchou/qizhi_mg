export type WorkflowStage = { key: string; label: string; state: string; startedAt: string; endedAt?: string; durationMs?: number; details: string[] };

export function taskReviewRequest(detail: {
  task: {id: string; source_system?: unknown; revision_number?: unknown};
  currentReviewId?: string | null; acceptanceRounds?: Array<{id: string}>; intakeChatType?: 'group' | 'p2p';
}, decision: 'accept' | 'rework' | 'supplement'): RequestInit {
  const channel = detail.task.source_system === 'feishu' || detail.task.source_system === 'email';
  const reviewId = channel ? detail.currentReviewId ?? null : detail.acceptanceRounds?.at(-1)?.id;
  const revisionNumber = detail.task.revision_number;
  const releaseToGroup = detail.intakeChatType === 'group' && decision === 'accept';
  return {
    method: 'POST',
    ...(channel ? { headers: { 'Idempotency-Key': `console-${detail.task.id}-${revisionNumber}-${reviewId ?? 'direct'}-${decision}` } } : {}),
    body: JSON.stringify({ decision, reviewId, ...(channel ? { revisionNumber, releaseToGroup } : {}) }),
  };
}

export function buildApiHeaders(token: string, hasJsonBody = false): Record<string, string> {
  return {
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function toTimelineRows(detail: { workflow?: WorkflowStage[] }): Array<WorkflowStage & { duration: string }> {
  return (detail.workflow ?? []).map((stage) => ({ ...stage, duration: stage.durationMs === undefined ? '进行中' : stage.durationMs < 1000 ? `${stage.durationMs}ms` : `${(stage.durationMs / 1000).toFixed(1)}s` }));
}
