import { describe, expect, it } from 'vitest';
import { trialOutputProofs } from '../../apps/control-plane/src/assembly/trial-evidence.js';

describe('structured outputs from the completed assembly sample', () => {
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
