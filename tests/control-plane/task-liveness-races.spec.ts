import type { DataSource } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { OperationalLogger } from '../../apps/control-plane/src/observability/operational-logger';
import { reconcileLostAttempts } from '../../apps/control-plane/src/tasks/task-liveness.service';
import type { TaskSessionService } from '../../apps/control-plane/src/tasks/task-session.service';

const snapshot = {
  taskId: 'task', nodeId: 'writer', nodeKey: 'writer', attemptId: 'first', instanceId: 'old-unit',
  attemptNumber: 1, state: 'leased', lastHeartbeatAt: null, leaseExpiresAt: '2026-01-01T00:00:00.000000Z',
};
const now = Date.parse('2026-01-01T00:01:00Z');
const logger = new OperationalLogger({ write: () => {} });

describe('attempt reconciliation at the PostgreSQL driver boundary', () => {
  it('does no work when a conditional update returns the empty [rows,count] tuple', async () => {
    const db = { query: vi.fn().mockResolvedValueOnce([snapshot]).mockResolvedValueOnce([[],0]), transaction: vi.fn() };
    const stopInstance = vi.fn();
    const sessions = { append: vi.fn() };
    expect(await reconcileLostAttempts({ db: db as unknown as DataSource, sessions: sessions as unknown as TaskSessionService, logger, stopInstance }, now)).toEqual(new Set());
    expect(stopInstance).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(sessions.append).not.toHaveBeenCalled();
  });

  it('publishes a pending stop and keeps the node fenced when the instance manager cannot confirm termination', async () => {
    const db = { query: vi.fn().mockResolvedValueOnce([snapshot]).mockResolvedValueOnce([[],1]).mockResolvedValueOnce([]), transaction: vi.fn() };
    const stopInstance = vi.fn().mockRejectedValue(new Error('unavailable'));
    const activities = { append: vi.fn() };
    const sessions = { append: vi.fn() };
    expect(await reconcileLostAttempts({ db: db as unknown as DataSource, sessions: sessions as unknown as TaskSessionService, logger, stopInstance, activities }, now)).toEqual(new Set());
    expect(stopInstance).toHaveBeenCalledWith(snapshot.instanceId);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(activities.append).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent_liveness_stop_pending', state: 'stopping' }));
  });
});
