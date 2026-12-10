import { describe, expect, it } from 'vitest';
import { missingRevisionFiles } from '../../apps/control-plane/src/planning/planning.service';

const original = { id: 'first', displayName: 'film.mp4', sourceType: 'agent_artifact', previousArtifact: true,
  artifactSourceNodeId: 'producer', sha256: 'a'.repeat(64), sizeBytes: 1024, mediaType: 'video/mp4' };
const copy = { ...original, id: 'second', displayName: 'film-2.mp4' };

describe('revision artifact bindings', () => {
  it.each(['first', 'second'])('accepts either archive of the same source and content (%s)', id => {
    expect(missingRevisionFiles([original, copy], new Set([id]))).toEqual([]);
  });
  it.each([
    { artifactSourceNodeId: 'another-producer' },
    { artifactSourceNodeId: null },
    { sha256: 'b'.repeat(64) },
    { sizeBytes: 2048 },
  ])('requires a separate binding when identity differs (%o)', change => {
    expect(missingRevisionFiles([original, { ...copy, ...change }], new Set(['first']))).toEqual(['film-2.mp4']);
  });
  it('reports the missing source once when neither copy was bound', () => {
    expect(missingRevisionFiles([original, copy], new Set())).toHaveLength(1);
  });
});
