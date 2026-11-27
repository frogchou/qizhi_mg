import { describe, expect, it } from 'vitest';
import { normalizeDraft, confirmedProposal, assertPublishable, intersectDatasets } from '../../apps/control-plane/src/assembly/rules.js';
import { optimizationNeedsFeedback, verifyBusinessCriteria } from '../../apps/control-plane/src/assembly/trials.js';
import { nativeScope } from '../../apps/control-plane/src/assembly/scopes.js';

describe('装配快照与权限', () => {
  it('infers supported native skills independently of enterprise selections and bounds them across the call chain',()=>{
    const previous=normalizeDraft({skills:['editorial@1']});
    const {config}=confirmedProposal(previous,{nativeSkills:['codex.imagegen'],skills:['other@2']});
    expect(config.skills).toEqual(previous.skills);expect(config.nativeSkills).toEqual(['codex.imagegen']);
    expect(confirmedProposal(config,{}).config.nativeSkills).toEqual(config.nativeSkills);
    expect(()=>normalizeDraft({nativeSkills:['codex.unimplemented']})).toThrow();
    expect(nativeScope([],true)).toBeUndefined();
    expect(nativeScope([{config,current:true}],true)).toEqual(['codex.imagegen']);
    expect(nativeScope([{config,current:true}],false)).toEqual([]);
    expect(nativeScope([{config,current:true},{config:previous,current:false}],true)).toEqual([]);
  });
  it('keeps human selections when a model proposes different resources', () => {
    const existing = normalizeDraft({ datasetIds:['a'], skills:['style@1.0.0'] });
    const {config,suggestions} = confirmedProposal(existing,{...existing,displayName:'报价核对',datasetIds:['b'],skills:[]});
    expect(config).toMatchObject({displayName:'报价核对',datasetIds:['a'],skills:['style@1.0.0']});
    expect(suggestions.datasetIds).toEqual(['b']);
  });
  it('retains the selected agent and target version when a model revises an upgrade', () => {
    const existing = normalizeDraft({agentId:'quote-check', version:'2.1.4', workflow:'核对金额'});
    const {config} = confirmedProposal(existing, {...existing, agentId:'another-agent', version:'1.0.0', workflow:'核对税额'}, true);
    expect(config).toMatchObject({agentId:'quote-check', version:'2.1.4', workflow:'核对税额'});
  });
  it('requires a test of precisely this digest and blocking assertions plus human acceptance', () => {
    const run={candidateId:'c',packageDigest:'hash',state:'accepted',accepted:true,assertions:[{required:true,passed:true}]};
    expect(()=>assertPublishable({id:'c',packageDigest:'hash'},run)).not.toThrow();
    for(const change of [{packageDigest:'old'},{candidateId:'previous'},{state:'failed'},{accepted:false},{assertions:[]},{assertions:[{required:true,passed:false}]}])
      expect(()=>assertPublishable({id:'c',packageDigest:'hash'},{...run,...change})).toThrow();
  });
  it('honors the operator decision on a reviewable uncertain finding, retaining the automatic assessment', () => {
    const run = {
      state:'accepted', candidateCompleted:true, reviewDecision:'accept', hasReviewableDelivery:false,
      reviewEvidenceIds:['E12'], criteria:[{id:'R1',priority:'required'}],
      findings:[{id:'R1',status:'uncertain',evidenceIds:['E12']}],
    };
    expect(() => verifyBusinessCriteria(run)).not.toThrow();
    expect(() => verifyBusinessCriteria({...run,hasRequiredNativeImage:false})).toThrow(/PNG/);
    expect(run.findings[0].status).toBe('uncertain');
    expect(() => verifyBusinessCriteria({...run,reviewEvidenceIds:[],hasReviewableDelivery:true})).not.toThrow();
    for (const change of [
      {candidateCompleted:false}, {reviewDecision:null}, {state:'awaiting_review'},
      {reviewEvidenceIds:['unrelated']}, {criteria:[]}, {findings:[]},
      {findings:[{id:'R1',status:'missing',evidenceIds:['E12']}]},
    ]) expect(() => verifyBusinessCriteria({...run,...change})).toThrow();
  });
  it('intersects factory, task and every declaring ancestor; omitted task scope grants nothing to generated code',()=>{
    expect(intersectDatasets(['a','b'],['a','b'],[['a','b'],['b']])).toEqual(['b']);
    expect(intersectDatasets(['a'],null,[['a']])).toEqual([]);
    expect(intersectDatasets(['a'],['a'],[[]])).toEqual([]);
  });
  it('can optimize a diagnosed test without a comment, and asks for direction on a clean or cancelled test',()=>{
    const passed={state:'accepted',assertions:[{passed:true}],findings:[{status:'met'}]};
    expect(optimizationNeedsFeedback(passed)).toBe(true);
    expect(optimizationNeedsFeedback({...passed,state:'cancelled'})).toBe(true);
    expect(optimizationNeedsFeedback({...passed,state:'failed'})).toBe(false);
    expect(optimizationNeedsFeedback({...passed,assertions:[{passed:false}]})).toBe(false);
    for(const status of ['missing','uncertain'])
      expect(optimizationNeedsFeedback({...passed,state:'awaiting_review',findings:[{status}]})).toBe(false);
  });
});
