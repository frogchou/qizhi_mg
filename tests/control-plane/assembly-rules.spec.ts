import { describe, expect, it } from 'vitest';
import { normalizeDraft, newDraft, editedDraft, confirmedProposal, assertPublishable, intersectDatasets } from '../../apps/control-plane/src/assembly/rules.js';
import { optimizationNeedsFeedback, verifyBusinessCriteria } from '../../apps/control-plane/src/assembly/trials.js';
import { nativeScope, runtimeNativeScope } from '../../apps/control-plane/src/assembly/scopes.js';

describe('装配快照与权限', () => {
  it('defaults only new versions to an autonomous runtime and preserves the user decision across clients and assistant turns',()=>{
    expect(newDraft({}).useRuntimeNative).toBe(true);
    expect(newDraft({useRuntimeNative:false}).useRuntimeNative).toBe(false);
    expect(newDraft({nativeSkills:['codex.imagegen']})).not.toHaveProperty('useRuntimeNative');
    const on=normalizeDraft({useRuntimeNative:true,nativeSkills:['codex.imagegen']});
    expect(on).not.toHaveProperty('nativeSkills');
    const off=editedDraft({useRuntimeNative:false},on);
    expect(editedDraft({displayName:'新说明'},off).useRuntimeNative).toBe(false);
    expect(confirmedProposal(off,{useRuntimeNative:true,nativeSkills:['codex.imagegen']}).config.useRuntimeNative).toBe(false);
    const legacy=normalizeDraft({nativeSkills:['codex.imagegen']});
    expect(editedDraft({},legacy)).toEqual(legacy);
    expect(confirmedProposal(legacy,{useRuntimeNative:true}).config).not.toHaveProperty('useRuntimeNative');
    expect(editedDraft({useRuntimeNative:false},legacy)).not.toHaveProperty('nativeSkills');
    expect(()=>normalizeDraft({useRuntimeNative:'false'})).toThrow();
  });
  it('intersects general native execution independently of optional image capability across assembled parents',()=>{
    const auto={config:newDraft({}),current:true};
    const off={config:newDraft({useRuntimeNative:false}),current:false};
    const legacy={config:normalizeDraft({nativeSkills:['codex.imagegen']}),current:false};
    expect(runtimeNativeScope([],true)).toBeUndefined();
    expect(runtimeNativeScope([auto],true)).toBe(true);
    expect(runtimeNativeScope([auto],false)).toBe(false);
    expect(runtimeNativeScope([auto,off],true)).toBe(false);
    expect(runtimeNativeScope([auto,legacy],true)).toBe(false);
    expect(runtimeNativeScope([{...legacy,current:true}],true)).toBeUndefined();
    expect(nativeScope([auto],false)).toEqual([]);
    expect(nativeScope([{...legacy,current:true},{...auto,current:false}],true)).toEqual(['codex.imagegen']);
  });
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
    expect(() => verifyBusinessCriteria({...run,hasRequiredNativeSession:false})).toThrow(/原生会话/);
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
