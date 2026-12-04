import { AgentManifestSchema } from '../../../../packages/agent-protocol/src/index.js';
import { workOrderCapabilities } from '../../../../packages/agent-protocol/src/work-order-capabilities.js';
import { workOrderDirectories } from '../../../../packages/agent-protocol/src/work-order-directories.js';
import { Config } from '../../../../packages/assembled-agent/src/types.js';
import { buildEnvironment, sdkText } from '../../../../packages/assembled-agent/src/package.js';
import { manualTestStates } from './release-submission.js';

export function integrationContract<T>(options:T) {
  let build:ReturnType<typeof buildEnvironment>|null=null;
  try { build=buildEnvironment(); } catch { /* An unconfigured node can still describe its protocol. */ }
  return {apiVersion:1,role:process.env.MG_ASSEMBLY_PLATFORM_ROLE,options,
    agentRules:{manifestSchema:AgentManifestSchema,configSchema:Config,sdkDeclaration:sdkText,build,
      archive:{format:'zip',encoding:'base64',maxBytes:11*1024*1024,digest:'seal.json#packageDigest'}},
    releases:{evidenceModes:['verified_trial','manual_review'],manualTestStates,initialStatus:'pending_review'},
    workspaces:workOrderDirectories,transactions:workOrderCapabilities};
}
