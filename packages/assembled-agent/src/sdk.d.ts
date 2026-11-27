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
export type NativeFile = { ref: string; name: string; mediaType: string; sha256: string; nativeImage?: true };
/** The host starts the autonomous session before the first business step. File contents stay in host custody. */
export type NativeReply = { kind: 'native'; text: string; artifacts: NativeFile[] };
export type ImageRender = {
  width: number;
  height: number;
  caption?: { text: string; font: 'kai'; position?: 'left' | 'right' | 'bottom' };
};
/** Copy a ref issued to this job. Preserve the file extension. Omit render to deliver the original bytes. */
export type RuntimeExport = { ref: string; name: string; render?: ImageRender };
export type Reply =
  | NativeReply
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
  /** Latest completed native reply and available files, also after a user or capability checkpoint. */
  native?: NativeReply;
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
