import { maxCandidateArchiveBytes } from '../../../../packages/agent-protocol/src/candidate-assets.js';
import { AgentManifestSchema } from '../../../../packages/agent-protocol/src/index.js';
import { workOrderCapabilities } from '../../../../packages/agent-protocol/src/work-order-capabilities.js';
import { workOrderDirectories } from '../../../../packages/agent-protocol/src/work-order-directories.js';
import { Config } from '../../../../packages/assembled-agent/src/types.js';
import { buildEnvironment, sdkText } from '../../../../packages/assembled-agent/src/package.js';
import { manualTestStates } from './release-submission.js';
import { platformRoles } from './roles.js';

export function integrationContract<T>(options:T) {
  let build:ReturnType<typeof buildEnvironment>|null=null;
  try { build=buildEnvironment(); } catch { /* An unconfigured node can still describe its protocol. */ }
  const roles=platformRoles();
  return {apiVersion:1,role:roles.includes('production')?'production':roles[0],...(roles.length>1 && {supportedRoles:roles}),options,
    agentRules:{manifestSchema:AgentManifestSchema,configSchema:Config,sdkDeclaration:sdkText,build,
      archive:{format:'zip',encoding:'base64',maxBytes:maxCandidateArchiveBytes,digest:'seal.json#packageDigest'}},
    releases:{evidenceModes:['verified_trial','manual_review'],manualTestStates,initialStatus:'pending_review'},
    workspaces:workOrderDirectories,transactions:workOrderCapabilities};
}
