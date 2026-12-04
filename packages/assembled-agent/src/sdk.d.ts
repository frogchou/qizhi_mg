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
/** The material the user will review. A file path is outputs/<exported name>. */
export type Delivery = { version: 1; items: (
  | { kind: 'text'; title?: string; body: string; format: 'text' | 'markdown' }
  | { kind: 'file'; path: string }
  | { kind: 'operation'; title?: string; summary: string; receipt?: string }
)[] };
export type NativeSkill = 'codex.imagegen';
export type RuntimeArtifact = { ref: string; name: string; mediaType: 'image/png'; sha256: string };
export type NativeFile = { ref: string; name: string; mediaType: string; sha256: string; sourceName?: string; nativeImage?: true };
/** Session-designated output. The host reads its exact bytes and binds any declared inspection and source. */
export type NativeDeliverable = NativeFile & {
  sizeBytes: number;
  dimensions?: { width: number; height: number };
  inspection?: { ref: string; name: string; sha256: string; caption?: string; layoutChecked?: true };
  declaredSource?: NativeFile;
  sourceEvidence?: { kind: 'handoff' | 'png_metadata' | 'session_report'; ref?: string; sha256: string };
};
/** The host starts the autonomous session before the first business step. File contents stay in host custody. */
export type NativeReply = { kind: 'native'; text: string; artifacts: NativeFile[]; deliverables?: NativeDeliverable[]; deliveryIssue?: string };
export type ImageRender = {
  width: number;
  height: number;
  caption?: { text: string; font: 'kai'; position?: 'left' | 'right' | 'bottom' };
};
/** Copy a ref issued to this job. Preserve the file extension. Omit render to deliver the original bytes. */
export type RuntimeExport = { ref: string; name: string; render?: ImageRender };
export type WorkNote = {id:string; text:string; nodeKey:string; revision:number; createdAt:string};
export type TransactionFile = {fileId:string; path:string; title:string; sizeBytes:number; sha256:string; source:string};
export type WorkFile = {path:string; sizeBytes:number; sha256:string};
export type WorkOrderContext = Readonly<{
  kind:'transaction'|'standalone'|'assembly_trial'; transactionId?:string; transactionName?:string;
  workNotes:boolean; guide:string;
  /** Present only when this work order has a transaction work-file grant. Business code uses the actions below. */
  workFiles?:{path:'transaction-work'|'/work/transaction-work';access:'read-write'};
}>;
export type Reply =
  | NativeReply
  | { kind: 'user'; value: Data }
  | { kind: 'model'; text: string }
  | { kind: 'append_work_note'; note: WorkNote }
  | { kind: 'list_work_notes'; notes: WorkNote[]; next?: string }
  | { kind: 'list_transaction_files'; items:TransactionFile[]; nextCursor:string|null }
  | { kind: 'list_transaction_memory'; items:Data[]; nextCursor:string|null }
  /** One requested archive file. Its path is relative to the transaction directory. */
  | { kind: 'read_transaction_file'; fileId:string; file:FileData }
  | { kind: 'list_work_files'; revision:number; items:WorkFile[] }
  | { kind: 'read_work_file'; revision:number; file:FileData }
  | { kind: 'write_work_file'; revision:number; path:string }
  | { kind: 'runtime'; skill: NativeSkill; artifacts: RuntimeArtifact[] }
  | { kind: 'mcp'; id: string; mode: 'real' | 'simulated' | 'unverified'; value: unknown; reason?: string }
  | { kind: 'capability'; capability: string; status: 'succeeded' | 'failed' | 'denied'; output: Data;
      evidence: unknown[]; risks: string[]; artifacts: {path: string; sha256: string}[] };
export type Job = {
  readonly workOrderContext?: WorkOrderContext;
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
  | { kind: 'finish'; output: Data; delivery?: Delivery; artifacts?: Artifact[]; runtimeArtifacts?: RuntimeExport[]; risks?: string[] }
  | { kind: 'fail'; message: string }
  | { kind: 'user'; question: string; title?: string; state?: unknown }
  | { kind: 'capability'; capability: string; reason: string; input: Data; state?: unknown;
      files?: {target: string; name: string; content: string; encoding?: 'utf8' | 'base64'}[] }
  | { kind: 'model'; prompt: string; state?: unknown }
  | { kind: 'append_work_note'; text:string; state?:unknown }
  | { kind: 'list_work_notes'; before?:string; state?:unknown }
  | { kind: 'list_transaction_files'; cursor?:string; state?:unknown }
  | { kind: 'list_transaction_memory'; cursor?:string; state?:unknown }
  | { kind: 'read_transaction_file'; fileId:string; state?:unknown }
  | { kind: 'list_work_files'; state?:unknown }
  | { kind: 'read_work_file'; path:string; state?:unknown }
  /** Use the revision observed by list/read. A null content deletes this file. */
  | { kind: 'write_work_file'; path:string; baseRevision:number; content:string|null; encoding?:'utf8'|'base64'; state?:unknown }
  | { kind: 'runtime'; skill: NativeSkill; prompt: string; state?: unknown }
  | { kind: 'mcp'; id: string; input: Data; state?: unknown };
