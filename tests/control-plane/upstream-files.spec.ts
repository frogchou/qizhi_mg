import { describe, expect, it } from 'vitest';
import { selectArtifacts } from '../../apps/control-plane/src/tasks/upstream-files';

const grant = {target:'referenceMaterials',fromNode:'knowledge_research',source:'artifact',format:'artifact_paths'} as const;
const manifest = ['brief/动画参考.md','source/原文.txt','other/原文.txt'].map((path,i) => ({path,sha256:String(i).repeat(64)}));

describe('upstream file selection', () => {
  it('binds all delivered files in order without a selector', () => {
    expect(selectArtifacts(grant,manifest)).toEqual(manifest);
  });
  it('does not automatically pass internal artifacts when public delivery is declared', () => {
    const items = [manifest[2],manifest[0]].map(file => ({kind:'file',path:file.path}));
    expect(selectArtifacts(grant,manifest,{version:1,items})).toEqual([manifest[2],manifest[0]]);
    expect(() => selectArtifacts(grant,manifest,{version:1,items:[{kind:'file',path:'hidden'}]})).toThrow(/清单/);
    expect(() => selectArtifacts(grant,manifest,{version:1,items:[{kind:'text',format:'text',body:'ok'}]})).toThrow(/仅交付/);
  });
  it('selects one exact path or unambiguous basename and never falls back to all', () => {
    expect(selectArtifacts({...grant,artifactPath:'other/原文.txt'},manifest)).toEqual([manifest[2]]);
    expect(selectArtifacts({...grant,artifactPath:'动画参考.md'},manifest)).toEqual([manifest[0]]);
    expect(() => selectArtifacts({...grant,artifactPath:'原文.txt'},manifest)).toThrow(/多个文件/);
    expect(() => selectArtifacts({...grant,artifactPath:'missing.md'},manifest)).toThrow(/未交付指定文件/);
  });
  it('requires at least one file and a unique, verifiable list', () => {
    expect(() => selectArtifacts(grant,[])).toThrow(/没有交付文件/);
    expect(() => selectArtifacts(grant,[...manifest,manifest[1]])).toThrow(/重复路径/);
    expect(() => selectArtifacts(grant,[...manifest,{path:'missing.md'}])).toThrow(/校验值/);
  });
  it.each(['../outside.txt','/etc/passwd','C:/outside.txt','nested/../outside.txt'])('rejects %s',path => {
    expect(() => selectArtifacts(grant,[...manifest,{...manifest[0],path}])).toThrow(/路径无效/);
  });
});
