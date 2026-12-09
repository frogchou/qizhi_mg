import { describe, expect, it, vi } from 'vitest';

import { OperationalLogger } from '../../apps/control-plane/src/observability/operational-logger';

describe('OperationalLogger', () => {
  it('emits a structured correlated record while redacting secrets from nested detail', () => {
    const write = vi.fn();
    const logger = new OperationalLogger({ write, now: () => new Date('2026-11-11T10:00:00.000Z') });

    logger.error('task_orchestration', 'planning_failed', {
      taskId: 'task-438c',
      detail: { apiKey: 'never-log', nested: { authorization: 'never-log' }, reason: 'Codex exited with code 1' },
    });

    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0][0])).toEqual(expect.objectContaining({
      timestamp: '2026-11-11T10:00:00.000Z',
      level: 'error',
      component: 'task_orchestration',
      event: 'planning_failed',
      taskId: 'task-438c',
      detail: { apiKey: '[REDACTED]', nested: { authorization: '[REDACTED]' }, reason: 'Codex exited with code 1' },
    }));
  });
});
it('redacts password syntax and argument lists without changing the delivery',()=>{
  const write=vi.fn(), logger=new OperationalLogger({write});
  const detail={line:'服务器 密码：Demo@_07! 端口：22',command:'run --password "two words!" --host x',
    nested:[{密码:'nested-value',args:['--password','pa$$ with spaces','--flag']}],json:'{"password":"json-value"}'};
  logger.info('deployment','check',{detail});
  const out=write.mock.calls[0][0];
  expect(out).not.toMatch(/Demo@|two words|nested-value|pa\$\$|json-value/);
  expect(out).toContain('端口');
  expect(detail.nested[0].args[1]).toBe('pa$$ with spaces');
});
