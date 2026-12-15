import 'reflect-metadata';

import { DataSource } from 'typeorm';

import { InitialControlPlaneMigration } from './migrations/0001-initial-control-plane';
import { AgentOrchestrationMigration } from './migrations/0002-agent-orchestration';
import { TaskObservabilityMigration } from './migrations/0003-task-observability';
import { TaskArtifactsAndReworkMigration } from './migrations/0004-task-artifacts-and-rework';
import { TaskInputsMigration } from './migrations/0005-task-inputs';
import { TaskInteractionsMigration } from './migrations/0006-task-interactions';
import { TaskAcceptance1763136000000 } from './migrations/0007-task-acceptance';
import { FactoryIntake1763222400000 } from './migrations/0008-factory-source';
import { AgentRetirement1763308800000 } from './migrations/0009-agent-retirement';
import { TaskRevisions1763395200000 } from './migrations/0010-task-revisions';
import { InputOrigin1763481600000 } from './migrations/0011-input-origin';
import { CapabilityCalls1763568000000 } from './migrations/0012-capability-calls';
import { AgentAssembly1763654400000 } from './migrations/0013-agent-assembly';
import { RunOptimization1763740800000 } from './migrations/0014-run-optimization';
import { CandidateTrialConcerns1763827200000 } from './migrations/0015-candidate-trial-concerns';
import { AssemblyDraftWorkspace1763913600000 } from './migrations/0016-assembly-draft-workspace';
import { AssemblyCriterionPolicies1764000000000 } from './migrations/0017-assembly-criterion-policies';
import { FactoryTransactions1764086400000 } from './migrations/0018-factory-transactions';
import { TaskWorkNotes1764172800000 } from './migrations/0019-task-work-notes';
import { AssemblyTestTransactions1764259200000 } from './migrations/0020-assembly-test-transactions';
import { TransactionWorkFiles1764345600000 } from './migrations/0021-transaction-work-files';
import { AssemblyPlatformTrials1764432000000 } from './migrations/0022-assembly-platform-trials';
import { ExternalAssemblyReceipt1764518400000 } from './migrations/0023-external-assembly-receipt';
import { ManualAssemblySubmission1764604800000 } from './migrations/0024-manual-assembly-submission';

import { ConsoleTokens1764691200000 } from './migrations/0025-console-tokens';

import { TransactionOwner1764777600000 } from './migrations/0026-transaction-owner';
import { FeishuIntake1764864000000 } from './migrations/0027-feishu-intake';
import { FeishuTaskIsolation1764950400000 } from './migrations/0028-feishu-task-isolation';
import { FeishuPrivateQuestions1765036800000 } from './migrations/0029-feishu-private-questions';

import { EmailBindings1765123200000 } from './migrations/0030-email-bindings';
import { EmailOrders1765209600000 } from './migrations/0031-email-orders';
import { EmailIntakeQueue1765296000000 } from './migrations/0032-email-intake-queue';

import { TransactionOrderFiles1765468800000 } from './migrations/0034-transaction-order-files';
import { TransactionCollaboration1765382400000 } from './migrations/0033-transaction-collaboration';

import { ApiGatewayOrders1765555200000 } from './migrations/0035-api-gateway-orders';

import { ScheduledOrders1765641600000 } from './migrations/0036-scheduled-orders';

import { KnowledgeReceipts1765814400000 } from './migrations/0038-knowledge-receipts';
import { AutonomousOrders1765728000000 } from './migrations/0037-autonomous-orders';

export function createControlPlaneDataSource(databaseUrl: string): DataSource {
  return new DataSource({
    type: 'postgres',
    url: databaseUrl,
    migrations: [InitialControlPlaneMigration, AgentOrchestrationMigration, TaskObservabilityMigration, TaskArtifactsAndReworkMigration, TaskInputsMigration, TaskInteractionsMigration, TaskAcceptance1763136000000, FactoryIntake1763222400000, AgentRetirement1763308800000, TaskRevisions1763395200000, InputOrigin1763481600000, CapabilityCalls1763568000000, AgentAssembly1763654400000, RunOptimization1763740800000, CandidateTrialConcerns1763827200000, AssemblyDraftWorkspace1763913600000, AssemblyCriterionPolicies1764000000000, FactoryTransactions1764086400000, TaskWorkNotes1764172800000, AssemblyTestTransactions1764259200000, TransactionWorkFiles1764345600000, AssemblyPlatformTrials1764432000000, ExternalAssemblyReceipt1764518400000, ManualAssemblySubmission1764604800000, ConsoleTokens1764691200000, TransactionOwner1764777600000, FeishuIntake1764864000000, FeishuTaskIsolation1764950400000, FeishuPrivateQuestions1765036800000, EmailBindings1765123200000, EmailOrders1765209600000, EmailIntakeQueue1765296000000, TransactionCollaboration1765382400000, TransactionOrderFiles1765468800000, ApiGatewayOrders1765555200000, ScheduledOrders1765641600000, AutonomousOrders1765728000000, KnowledgeReceipts1765814400000],
    synchronize: false,
  });
}

export async function runMigrations(dataSource: DataSource): Promise<void> {
  await dataSource.runMigrations({ transaction: 'all' });
}
