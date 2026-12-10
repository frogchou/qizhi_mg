import type { TaskEnvelope } from '../../agent-protocol/src/index.js';
import { knowledgeToolset } from '../../agent-protocol/src/knowledge-tools.js';
import type { NativeTaskTool } from '../../codex-runtime/src/native-task-types.js';

export function knowledgeTools(envelope: TaskEnvelope, signal?: AbortSignal): NativeTaskTool[] {
  if (!envelope.knowledgeTools) return [];
  return knowledgeToolset.map((tool) => ({
    ...tool,
    async invoke(args: Record<string, unknown>) {
      const callback = new URL(envelope.callback.url),
        base = '/internal/v1/instances/' + encodeURIComponent(envelope.instanceId) + '/';
      if (
        !['http:', 'https:'].includes(callback.protocol) ||
        callback.username ||
        callback.password ||
        callback.pathname !== base + 'events'
      )
        throw new Error('知识库回调与工单不符。');
      const timeout = AbortSignal.timeout(45000);
      try {
        const response = await fetch(new URL(base + 'knowledge', callback.origin), {
          method: 'POST',
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ leaseToken: envelope.leaseToken, tool: tool.name, args }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return {
            ok: false,
            retryable: response.status >= 500,
            code: 'knowledge_http_' + response.status,
            message:
              response.status === 400
                ? '请检查知识库工具参数。'
                : response.status === 403
                  ? '当前工单无权访问该资源或租约已结束。'
                  : '知识库暂不可用，请检查系统列表或换库重试。',
          };
        }
        return await response.json();
      } catch (error) {
        if (signal?.aborted) throw error;
        return {
          ok: false,
          code: 'knowledge_unreachable',
          retryable: true,
          message: '知识库响应超时或连接中断，可重试或换库查询。',
        };
      }
    },
  }));
}
