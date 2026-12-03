# Agent Protocol v1

This package is the language-neutral contract between the control plane, node
manager and independently deployed agent services.  Its JSON Schema artifacts
are generated into `generated/` and contain no runtime-specific Codex or Pi
configuration.

## Contract messages

- `AgentManifest`: static, untrusted package declaration read before approval.
  It identifies an agent version and its named capabilities, but cannot start
  the package.
- `TaskEnvelope`: a leased invocation.  `taskId`, `taskNodeId`, `instanceId`,
  `attemptNumber` and `leaseToken` make callbacks attributable and rejectable.
- `TaskPlan`: a planner proposal made of `agent_call`, `condition`, `approval`
  and `end` nodes.  It is not executable until compiled against ready
  capabilities.
- `AgentEvent`: ordered lifecycle callback.  `(instanceId, sequence)` is
  persisted uniquely by the control plane.
- `AgentResult`: terminal output, cited evidence, risks, and artifact hashes.
- `ControlCommand`: node-manager-only launch, stop, or recovery instruction.

## Compiler boundary

### Negotiated capability calls

An approved manifest can opt in to `protocolFeatures`. A `capability_calls` client receives a task-scoped `delegation` catalog with input schemas and a remaining call count. It returns `needs_capability` with a logical request key, capability, reason, structured input and a checkpoint with a SHA-256 digest. A resumed invocation receives `capabilityResume` with the verified checkpoint and a succeeded, failed or denied result. A `verified_files` client can receive SHA-256 file bindings in `artifactInputs`. The platform sends these optional envelope fields only to versions that declared support. [Payload examples and recovery](../../docs/runbooks/task-capability-calls.md)

`validateTaskPlan` receives untrusted planner JSON and the control plane's
reviewed ready-capability catalog. It rejects malformed graphs, unknown
capabilities, invalid agent-call input, duplicate or cyclic dependencies, and
shared workspaces without an explicit `sharingGroup`. Every accepted graph has
exactly one terminal `end` node, and every non-end node must feed that terminal
node, so a task cannot be marked complete while a disconnected branch remains.
For each admitted agent
node it binds the exact reviewed `agentId` and `agentVersion`; planners do not
choose executable binaries directly.

Run `corepack pnpm protocol:export` after a schema change. Generated schemas
are the portable contract for future non-TypeScript agents.

## User-facing delivery content

New packages return `AgentResult.delivery` alongside their capability-specific
`output`. Assembled packages use the same object on the SDK's `finish` action.
Set `version` to `1` and include the public items in `items`.

| Item kind | Required values | Optional values |
| --- | --- | --- |
| `text` | `body` with the full answer and `format` set to `text` or `markdown` | `title` |
| `file` | `path` matching a declared artifact's node-relative path | |
| `operation` | `summary` describing what actually happened | `title` and a non-sensitive `receipt` identifier |

For example, a prototype may include a Markdown usage guide and a ZIP containing
source files with their directory structure intact. Native assembled packages
export individual artifacts by file name. For a multi-file project, ask the
runtime to create the archive, extract a clean copy to check the entry point
and relative references, and export the ZIP. A later work order can unpack
its granted copy to continue from the same source tree. Each listed file must also
appear in `artifacts` with its SHA-256. The platform archives verified bytes
and presents other declared artifacts as supporting materials. Operations can
finish without a file. Reviewers see the operation summary and any receipt
identifier. Verification of an external effect uses actual execution evidence.

Existing packages can keep using `output.answer`, `output.text` and
`output.deliveryArtifactPaths`. The same delivery projection supports historical
results. [Task delivery projection](../../apps/control-plane/src/tasks/DELIVERY_CONTENT.md)
### Work-order context

Each node receives `input/work-order-context.json` relative to its workspace. The guide identifies the work order, its bound inputs, its output directory and the operations available under its current lease. Transaction work orders can retrieve published files and archived notes from the same transaction. An external provider can declare `work_order_context` in its manifest's `protocolFeatures` to also receive the guide location and work-order scope in the optional `workOrderContext` envelope field. The platform's assembled-package runner supplies this field to its packages.

### Transaction working files

The optional `transaction_work_files` protocol feature requests a `workOrderContext.workFiles` grant. The active transaction owns the working files. An assembled native session materializes them in a private writable copy at `/work/transaction-work` before starting the worker. A normally completed session saves its changes together after its processes exit. A later checkout in the same transaction sees the saved version. Each candidate's test transaction has its own files. Files intended for delivery still go in `/work/outputs`.

External providers with the grant can POST to the following paths below the instance callback base (`/internal/v1/instances/{instanceId}/`). The active lease token identifies the authorized transaction.

| Path | JSON request | JSON response |
| --- | --- | --- |
| `transaction-work-files/checkout` | `{leaseToken}` | `{revision, files:[{path, contentBase64, sha256}]}` |
| `transaction-work-files/commit` | `{leaseToken, baseRevision, changes:[{path, contentBase64}]}` | `{revision}` |

Paths are relative to the working tree. A null `contentBase64` deletes a file. A version conflict returns HTTP 409 and keeps the current tree intact. A checkout supports up to 256 ordinary project files, 4 MiB per file and 16 MiB in total. The project-file policy applies to paths and file contents.
