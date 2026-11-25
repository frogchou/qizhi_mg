/** Read during a leased run. An omitted or empty allowlist always means zero grants. */
export function readScopedRagflowConfig(env: NodeJS.ProcessEnv = process.env) {
  let url: URL;
  try {
    url = new URL(env.RAGFLOW_BASE_URL ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
  } catch {
    throw new Error('RAGFLOW_BASE_URL must be an HTTP(S) service URL without credentials, query or fragment.');
  }
  const apiKey = env.RAGFLOW_API_KEY?.trim();
  if (!apiKey) throw new Error('RAGFLOW_API_KEY must be configured for a leased RAGFlow provider.');
  const datasetIds = [...new Set((env.RAGFLOW_DATASET_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean))];
  if (!datasetIds.every(validDatasetId)) throw new Error('RAGFLOW_DATASET_IDS contains an invalid dataset ID.');
  return { baseUrl: url.toString().replace(/\/$/, ''), apiKey, datasetIds };
}

export function validDatasetId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 160 && id === id.trim() && !/[,\x00-\x1f\x7f]/.test(id);
}

/** Administrator approval runs without a task, enterprise data or service credentials. */
export function checkRagflowRuntime(): { ok: true } {
  if (typeof fetch !== 'function' || typeof AbortSignal.timeout !== 'function') throw new Error('RAGFlow provider requires Node.js fetch and AbortSignal.timeout.');
  return { ok: true };
}
