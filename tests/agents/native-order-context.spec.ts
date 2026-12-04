import { expect, it } from 'vitest';
import { describeNativeOrder } from '../../packages/assembled-agent/src/native-order-context.js';
import type { TaskEnvelope } from '../../packages/agent-protocol/src/index.js';

const directory={path:'/work/transaction-work',access:'read-write'} as const;
const transaction:TaskEnvelope['workOrderContext']={kind:'transaction',transactionId:'monthly',workFiles:directory};
const all={archive:true,workingFiles:true,notes:true,memoryPath:'history.md'};

it('only presents resources usable by this type of order',()=>{
  for(const kind of ['standalone','assembly_trial'] as const){
    const guide=describeNativeOrder({kind,workFiles:directory},all);
    expect(guide).toContain('outputs/final/');
    expect(guide).not.toContain('/work/');
    expect(guide).not.toMatch(/事务|transaction|history\.md/);
  }
  const guide=describeNativeOrder(transaction,all);
  expect(guide).not.toContain('/work/');
  for(const label of ['monthly','transaction-work','inputs/history.md','list_transaction_memory','append_work_note'])
    expect(guide).toContain(label);
  const noHandles=describeNativeOrder(transaction,{archive:false,workingFiles:false,notes:false});
  expect(noHandles).toContain('monthly');
  expect(noHandles).not.toMatch(/transaction-work|list_transaction_memory|append_work_note/);
});
