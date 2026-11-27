/** The complete in-container SDK. run receives data and returns one decision per turn. */
export type Data = Record<string, unknown>;
export type FileData = {
  name: string;
  content: string;
  encoding: 'utf8' | 'base64';
  path: string;
  sha256: string;
  mediaType?: string;
  target?: string;
};
export type Artifact = { name: string; content: string; encoding?: 'utf8' | 'base64' };
export type NativeSkill = 'codex.imagegen';
export type RuntimeArtifact = { ref: string; name: string; mediaType: 'image/png'; sha256: string };
export type ImageRender = {
  width: number;
  height: number;
  caption?: { text: string; font: 'kai'; position?: 'left' | 'right' | 'bottom' };
};
/** Copy ref from this execution's runtime reply. Omit render to deliver the original PNG. */
export type RuntimeExport = { ref: string; name: string; render?: ImageRender };
export type Reply =
  | { kind: 'user'; value: Data }
  | { kind: 'model'; text: string }
  | { kind: 'runtime'; skill: NativeSkill; artifacts: RuntimeArtifact[] }
  | { kind: 'mcp'; id: string; mode: 'real' | 'simulated' | 'unverified'; value: unknown; reason?: string }
  | { kind: 'capability'; capability: string; status: 'succeeded' | 'failed' | 'denied'; output: Data;
      evidence: unknown[]; risks: string[]; artifacts: {path: string; sha256: string}[] };
export type Job = {
  input: Data;
  files: FileData[];
  state: unknown;
  reply: Reply | null;
  trial: boolean;
  resources: {
    skills: {id: string; version: string; content: string;
      files?: {path: string; sha256: string; contentBase64: string}[]}[];
    mcpTools: {id: string; version: string; effect: string}[];
    datasetIds: string[];
    capabilities: string[];
    nativeSkills?: NativeSkill[];
    catalog: {capability: string; description?: string; effect?: string; inputSchema?: unknown; resultSchema?: unknown}[];
  };
};
export type Action =
  | { kind: 'finish'; output: Data; artifacts?: Artifact[]; runtimeArtifacts?: RuntimeExport[]; risks?: string[] }
  | { kind: 'fail'; message: string }
  | { kind: 'user'; question: string; title?: string; state?: unknown }
  | { kind: 'capability'; capability: string; reason: string; input: Data; state?: unknown;
      files?: {target: string; name: string; content: string; encoding?: 'utf8' | 'base64'}[] }
  | { kind: 'model'; prompt: string; state?: unknown }
  | { kind: 'runtime'; skill: NativeSkill; prompt: string; state?: unknown }
  | { kind: 'mcp'; id: string; input: Data; state?: unknown };
