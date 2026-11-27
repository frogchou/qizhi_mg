import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { archivedDeliverables } from '../../apps/control-plane/src/assembly/archived-deliverables.js';
import { TaskWorkspaceService } from '../../apps/control-plane/src/tasks/task-workspace.service.js';
import type { ExecutionProof } from '../../apps/control-plane/src/tasks/delivery-acceptance.js';
import { trialOutputProofs } from '../../apps/control-plane/src/assembly/trial-evidence.js';

describe('structured outputs from the completed assembly sample', () => {
  it('supplies the same download the user receives as evidence, including an attachment-only delivery, and drops corrupt bytes',async()=>{
    const root=await mkdtemp(join(tmpdir(),'mg-app-download-proof-')),workspaces=new TaskWorkspaceService({root});
    const workspace=await workspaces.create({id:'task-1',goal:'交付文档',acceptanceMode:'platform_auto'});
    const bytes=Buffer.from('only in this file'),sha256=createHash('sha256').update(bytes).digest('hex');
    const row={node:'candidate',id:'artifact-1',task_id:'task-1',task_node_id:'node-1',task_attempt_id:'attempt-1',revision:1,
      original_path:'memo.txt',storage_path:'artifacts/memo.txt',file_name:'memo.txt',media_type:'text/plain',size_bytes:bytes.length,sha256,created_at:new Date()};
    const db={query:async()=>[row]} as unknown as DataSource;
    const nodes=[{nodeKey:'candidate',capability:'platform.assembly.trial',output:{status:'succeeded',output:{answer:''},artifacts:[{path:'memo.txt',sha256}]}}];
    const proofs:ExecutionProof[]=[],file=join(workspace.artifactsPath,'memo.txt');
    try {
      await writeFile(file,bytes);
      expect(await archivedDeliverables(db,workspaces,'task-1',nodes,[],new Map(),proofs)).toEqual({file:true,image:false,nativeImage:false});
      expect(proofs[0]).toMatchObject({source:'download:artifact-1',text:expect.stringContaining('/v1/tasks/task-1/artifacts/artifact-1')});
      await writeFile(file,'other file');
      expect((await archivedDeliverables(db,workspaces,'task-1',nodes,[],new Map(),[])).file).toBe(false);
    } finally {await rm(root,{recursive:true,force:true});}
  });
  it('retains explicit empty and nested business fields independently from the human-readable answer', () => {
    const result = trialOutputProofs({ agenda: '1. 安排', answer: '', items: [{ count: 0 }], approved: false });
    expect(result.map(row => row.source)).toEqual(['trial-output:agenda', 'trial-output:answer', 'trial-output:items', 'trial-output:approved']);
    expect(result[1].text).toContain('""');
    expect(result[2].text).toContain('"count":0');
    expect(result[3].text).toContain('false');
    expect(trialOutputProofs(null)).toEqual([]);
    expect(trialOutputProofs(['not a business object'])).toEqual([]);
  });
  it('labels excerpts and limits the proof material supplied to acceptance', () => {
    const sample = Object.fromEntries(Array.from({length:40},(_,i)=>['field'+i,'x'.repeat(900)]));
    const proofs = trialOutputProofs(sample);
    expect(proofs.length).toBeLessThanOrEqual(24);
    expect(proofs.every(p => p.node==='candidate' && p.text.includes('节选') && p.text.length<700)).toBe(true);
  });
});
