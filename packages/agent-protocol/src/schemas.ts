import { Type, type Static } from '@sinclair/typebox';
import { AgentDeliverySchema } from './delivery.js';
import { legacyTransactionWorkPath, transactionWorkPath } from './transaction-work-files.js';

const Identifier = Type.String({ minLength: 1, maxLength: 160 });
const JsonValue = Type.Unknown();

export const CapabilityDeclarationSchema = Type.Object({
  name: Identifier,
  description: Type.Optional(Type.String({ maxLength: 2_000 })),
  effect: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('compose'), Type.Literal('simulate'), Type.Literal('external_write')])),
});

const ResourceIds = Type.Array(Identifier, { uniqueItems: true, maxItems: 128 });
export const AgentResourcesSchema = Type.Object({
  connections: Type.Optional(Type.Array(Type.Literal('ragflow'), {uniqueItems:true,maxItems:1})),
  skills: Type.Optional(ResourceIds),
  mcpTools: Type.Optional(ResourceIds),
  preferredCapabilities: Type.Optional(ResourceIds),
}, { additionalProperties: false });

export const AgentManifestSchema = Type.Object({
  protocolVersion: Type.Literal('v1'),
  agentId: Identifier,
  displayName: Type.String({ minLength: 1, maxLength: 200 }),
  version: Type.String({ pattern: '^\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$' }),
  capabilities: Type.Array(CapabilityDeclarationSchema, { minItems: 1 }),
  resources: Type.Optional(AgentResourcesSchema),
  protocolFeatures: Type.Optional(Type.Array(Type.Union([Type.Literal('capability_calls'),Type.Literal('verified_files'),Type.Literal('work_order_context'),Type.Literal('transaction_work_files')]),{uniqueItems:true,maxItems:4})),
  runtime: Type.Optional(Type.Union([Type.Literal('codex'), Type.Literal('pi'), Type.Literal('native')])),
  entryCommand: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1 })),
  selfCheckCommand: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
}, { additionalProperties: false });

export const WorkspaceSchema = Type.Object({
  mode: Type.Union([Type.Literal('isolated'), Type.Literal('shared')]),
  sharingGroup: Type.Optional(Identifier),
}, { additionalProperties: false });

const PlanNodeBaseSchema = Type.Object({
  id: Identifier,
  dependsOn: Type.Optional(Type.Array(Identifier, { uniqueItems: true })),
});

const InteractionTarget = Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_.-]{0,159}$' });
const InteractionScalarSchema = Type.Union([
  Type.Literal('string'),
  Type.Literal('number'),
  Type.Literal('boolean'),
]);
const InteractionResponsePropertySchema = Type.Object({
  type: Type.Union([InteractionScalarSchema, Type.Literal('array')]),
  enum: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean()]), { minItems: 1, maxItems: 50, uniqueItems: true })),
  minLength: Type.Optional(Type.Integer({ minimum: 0, maximum: 4_000 })),
  maxLength: Type.Optional(Type.Integer({ minimum: 1, maximum: 4_000 })),
  minimum: Type.Optional(Type.Number()),
  maximum: Type.Optional(Type.Number()),
  minItems: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
  maxItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  items: Type.Optional(Type.Object({ type: InteractionScalarSchema }, { additionalProperties: false })),
}, { additionalProperties: false });

export const InteractionResponseSchema = Type.Object({
  type: Type.Literal('object'),
  properties: Type.Record(Identifier, InteractionResponsePropertySchema, { minProperties: 1, maxProperties: 30 }),
  required: Type.Optional(Type.Array(Identifier, { uniqueItems: true, maxItems: 30 })),
  additionalProperties: Type.Literal(false),
}, { additionalProperties: false });

export const InteractionRequestSchema = Type.Object({
  kind: Type.Union([Type.Literal('confirmation'), Type.Literal('clarification'), Type.Literal('form')]),
  title: Type.String({ minLength: 1, maxLength: 200 }),
  prompt: Type.String({ minLength: 1, maxLength: 4_000 }),
  responseSchema: InteractionResponseSchema,
  responseTarget: InteractionTarget,
}, { additionalProperties: false });

export const AgentCallNodeSchema = Type.Composite([
  PlanNodeBaseSchema,
  Type.Object({
    type: Type.Literal('agent_call'),
    capability: Identifier,
    input: Type.Record(Type.String(), JsonValue),
    inputBindings: Type.Optional(Type.Array(Type.Object({
      target: Identifier,
      fromNode: Identifier,
      source: Type.Union([Type.Literal('evidence'), Type.Literal('artifact')]),
      artifactPath: Type.Optional(Type.String({ minLength: 1, maxLength: 1_024 })),
      format: Type.Union([Type.Literal('evidence_markdown'), Type.Literal('artifact_paths')]),
    }, { additionalProperties: false }))),
    taskInputBindings: Type.Optional(Type.Array(Type.Object({
      target: Identifier,
      inputId: Identifier,
      format: Type.Literal('task_input_paths'),
    }, { additionalProperties: false }))),
    workspace: WorkspaceSchema,
  }),
], { additionalProperties: false });

export const ConditionNodeSchema = Type.Composite([
  PlanNodeBaseSchema,
  Type.Object({
    type: Type.Literal('condition'),
    expression: Type.String({ minLength: 1, maxLength: 2_000 }),
  }),
]);

export const ApprovalNodeSchema = Type.Composite([
  PlanNodeBaseSchema,
  Type.Object({
    type: Type.Literal('approval'),
    reason: Type.String({ minLength: 1, maxLength: 2_000 }),
  }),
]);

export const HumanInteractionNodeSchema = Type.Composite([
  PlanNodeBaseSchema,
  Type.Object({
    type: Type.Literal('human_interaction'),
    interaction: InteractionRequestSchema,
  }),
], { additionalProperties: false });

export const EndNodeSchema = Type.Composite([
  PlanNodeBaseSchema,
  Type.Object({ type: Type.Literal('end') }),
]);

export const TaskPlanNodeSchema = Type.Union([
  AgentCallNodeSchema,
  ConditionNodeSchema,
  ApprovalNodeSchema,
  HumanInteractionNodeSchema,
  EndNodeSchema,
]);

export const TaskPlanSchema = Type.Object({
  version: Type.Literal('v1'),
  nodes: Type.Array(TaskPlanNodeSchema, { minItems: 1 }),
}, { additionalProperties: false });

export const InteractionCheckpointSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  resumeKey: Identifier,
  workspaceRelativePath: Type.String({ minLength: 1, maxLength: 2_000 }),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
}, { additionalProperties: false });

export const TaskResumeSchema = Type.Object({
  fromInteractionId: Identifier,
  checkpoint: InteractionCheckpointSchema,
  answers: Type.Array(Type.Object({
    interactionId: Identifier,
    response: Type.Record(Type.String(), JsonValue),
  }, { additionalProperties: false }), { maxItems: 50 }),
}, { additionalProperties: false });

export const EvidenceSchema = Type.Object({
  source: Type.String({ minLength: 1 }),
  datasetId: Type.Optional(Identifier),
  documentId: Type.Optional(Identifier),
  title: Type.Optional(Type.String()),
  excerpt: Type.String(),
  similarity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
}, { additionalProperties: false });

export const ReturnedArtifactSchema = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 1024 }),
  sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
}, { additionalProperties: false });

export const CapabilityRequestSchema = Type.Object({
  requestKey: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$' }),
  capability: Identifier,
  reason: Type.String({ minLength: 1, maxLength: 1000 }),
  input: Type.Record(Type.String(), JsonValue),
  files: Type.Optional(Type.Array(Type.Composite([ReturnedArtifactSchema,Type.Object({target:InteractionTarget})]),{minItems:1,maxItems:8})),
}, { additionalProperties: false });

export const CapabilityResumeSchema = Type.Object({
  requestKey: Identifier, capability: Identifier, checkpoint: InteractionCheckpointSchema,
  result: Type.Object({
    status: Type.Union([Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('denied')]),
    output: Type.Record(Type.String(), JsonValue), evidence: Type.Array(EvidenceSchema),
    risks: Type.Array(Type.String()), artifacts: Type.Array(ReturnedArtifactSchema),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export const TaskEnvelopeSchema = Type.Object({
  protocolVersion: Type.Literal('v1'),
  taskId: Identifier,
  taskNodeId: Identifier,
  instanceId: Identifier,
  attemptNumber: Type.Integer({ minimum: 1 }),
  leaseToken: Type.String({ minLength: 24 }),
  workspacePath: Type.String({ minLength: 1 }),
  taskRoot: Type.Optional(Type.String({ minLength: 1 })),
  nodeWorkspacePath: Type.Optional(Type.String({ minLength: 1 })),
  /** Original user request for a version using a native runtime. input holds this node's assignment. */
  knowledgeTools: Type.Optional(Type.Boolean()),
  originalGoal: Type.Optional(Type.String({minLength:1})),
  workOrderContext: Type.Optional(Type.Object({
    kind:Type.Union([Type.Literal('transaction'),Type.Literal('assembly_trial'),Type.Literal('standalone')]),
    isAssemblyTrial:Type.Optional(Type.Boolean()),
    transactionId:Type.Optional(Identifier), transactionName:Type.Optional(Type.String()),
    guidePath:Type.Optional(Type.String()), memoryPath:Type.Optional(Type.String()), workNotes:Type.Optional(Type.Boolean()),
    workFiles:Type.Optional(Type.Object({path:Type.Union([Type.Literal(transactionWorkPath),Type.Literal(legacyTransactionWorkPath)]),access:Type.Literal('read-write')},{additionalProperties:false})),
  },{additionalProperties:false})),
  sharingGroup: Type.Optional(Identifier),
  input: Type.Record(Type.String(), JsonValue),
  /** Task-private materials explicitly granted to this node, with node-relative paths only. */
  artifactInputs: Type.Optional(Type.Array(Type.Composite([ReturnedArtifactSchema, Type.Object({target: Identifier})]))),
  taskInputs: Type.Optional(Type.Array(Type.Object({
    id: Identifier,
    displayName: Type.String({ minLength: 1, maxLength: 255 }),
    sourceType: Identifier,
    mediaType: Type.String({ minLength: 1, maxLength: 255 }),
    sizeBytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    path: Type.String({ minLength: 1, maxLength: 2_000 }),
  }, { additionalProperties: false }))),
  // Node agents call a control-plane address that can legitimately be a
  // loopback IP. TypeBox's URI format rejects that operationally valid form;
  // the scheduler, not agent-supplied data, owns the callback address.
  callback: Type.Object({ url: Type.String({ minLength: 1, maxLength: 2_000 }) }, { additionalProperties: false }),
  resultCallback: Type.Optional(Type.Object({ url: Type.String({ minLength: 1, maxLength: 2_000 }) }, { additionalProperties: false })),
  // JavaScript's ISO serialisation includes milliseconds.  TypeBox's
  // built-in `date-time` format rejects that valid RFC 3339 form in some
  // runtime versions, so semantic date validation belongs to the shared
  // runtime after the envelope shape has been checked.
  deadlineAt: Type.Optional(Type.String({ minLength: 20, maxLength: 64 })),
  checkpointRef: Type.Optional(Identifier),
  resume: Type.Optional(TaskResumeSchema),
  delegation: Type.Optional(Type.Object({
    capabilities: ResourceIds, remainingCalls: Type.Integer({ minimum: 0 }),
    catalog: Type.Optional(Type.Array(Type.Object({capability: Identifier, description: Type.Optional(Type.String()), inputSchema: JsonValue}, {additionalProperties: false}))),
  }, { additionalProperties: false })),
  capabilityResume: Type.Optional(CapabilityResumeSchema),
}, { additionalProperties: false });

const AgentResultIdentitySchema = Type.Object({
  protocolVersion: Type.Literal('v1'),
  taskId: Identifier,
  taskNodeId: Identifier,
  instanceId: Identifier,
}, { additionalProperties: false });

const AgentTerminalResultSchema = Type.Composite([AgentResultIdentitySchema, Type.Object({
  status: Type.Union([Type.Literal('succeeded'), Type.Literal('failed')]),
  delivery: Type.Optional(AgentDeliverySchema),
  output: Type.Record(Type.String(), JsonValue),
  evidence: Type.Array(EvidenceSchema),
  risks: Type.Array(Type.String()),
  artifacts: Type.Array(Type.Object({ path: Type.String(), sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }) })),
}, { additionalProperties: false })], { additionalProperties: false });

export const AgentNeedsUserInputResultSchema = Type.Composite([AgentResultIdentitySchema, Type.Object({
  status: Type.Literal('needs_user_input'),
  artifacts: Type.Optional(Type.Array(Type.Object({
    path: Type.String({pattern:'^outputs/review-[1-9][0-9]*/[^/\\\\]+$',maxLength:240}),
    sha256: Type.String({pattern:'^[a-f0-9]{64}$'}),
  },{additionalProperties:false}),{maxItems:32})),
  summary: Type.String({ minLength: 1, maxLength: 4_000 }),
  interaction: InteractionRequestSchema,
  checkpoint: InteractionCheckpointSchema,
}, { additionalProperties: false })], { additionalProperties: false });

const AgentNeedsCapabilityResultSchema = Type.Composite([AgentResultIdentitySchema, Type.Object({
  status: Type.Literal('needs_capability'), request: CapabilityRequestSchema, checkpoint: InteractionCheckpointSchema,
}, { additionalProperties: false })], { additionalProperties: false });

export const AgentResultSchema = Type.Union([AgentTerminalResultSchema, AgentNeedsUserInputResultSchema, AgentNeedsCapabilityResultSchema]);

export const AgentEventSchema = Type.Object({
  protocolVersion: Type.Literal('v1'),
  taskId: Identifier,
  taskNodeId: Identifier,
  instanceId: Identifier,
  leaseToken: Type.String({ minLength: 24 }),
  sequence: Type.Integer({ minimum: 1 }),
  type: Type.Union([
    Type.Literal('started'),
    Type.Literal('progress'),
    Type.Literal('checkpoint'),
    Type.Literal('completed'),
    Type.Literal('failed'),
    Type.Literal('heartbeat'),
    Type.Literal('output'),
  ]),
  payload: Type.Record(Type.String(), JsonValue),
}, { additionalProperties: false });

export const ControlCommandSchema = Type.Object({
  protocolVersion: Type.Literal('v1'),
  commandId: Identifier,
  type: Type.Union([Type.Literal('launch'), Type.Literal('stop'), Type.Literal('recover')]),
  instanceId: Identifier,
  leaseToken: Type.Optional(Type.String({ minLength: 24 })),
  envelope: Type.Optional(TaskEnvelopeSchema),
}, { additionalProperties: false });

export type AgentManifest = Static<typeof AgentManifestSchema>;
export type TaskEnvelope = Static<typeof TaskEnvelopeSchema>;
export type TaskPlan = Static<typeof TaskPlanSchema>;
export type AgentEvent = Static<typeof AgentEventSchema>;
export type AgentResult = Static<typeof AgentResultSchema>;
export type AgentTerminalResult = Static<typeof AgentTerminalResultSchema>;
export type ControlCommand = Static<typeof ControlCommandSchema>;
export type Evidence = Static<typeof EvidenceSchema>;
export type InteractionRequest = Static<typeof InteractionRequestSchema>;
export type InteractionCheckpoint = Static<typeof InteractionCheckpointSchema>;
export type TaskResume = Static<typeof TaskResumeSchema>;
