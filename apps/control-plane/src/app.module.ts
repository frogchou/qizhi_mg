import { AutonomyWorker } from './autonomy/worker.js';
import { ScheduleController } from './schedules/controller.js';
import { ScheduledFeishuController } from './schedules/feishu.js';
import { ScheduleWorker } from './schedules/worker.js';
import { ApiOrderWorker } from './api-gateway/worker.js';
import { ApiOrdersController } from './api-gateway/orders.controller.js';
import {KnowledgeAdminController,KnowledgeController} from './knowledge/controllers.js';
import { EmailBindingController } from './email/binding-controller.js';
import { EmailGatewayController, EmailServiceGuard } from './email/gateway-controller.js';
import { EmailInbox } from './email/inbox.js';
import { EmailOutbox } from './email/outbox.js';
import { EmailOrders } from './email/orders.js';
import { EmailBindings } from './email/bindings.js';
import { FeishuBindingController, FeishuGatewayController } from './intake/controllers.js';
import { FeishuServiceGuard } from './intake/scope.js';
import { FeishuIdentity } from './intake/identity.js';
import { FeishuOrders } from './intake/orders.js';
import { FeishuMaterials } from './intake/materials.js';
import { FeishuDelivery } from './intake/delivery.js';
import { FeishuOperations } from './intake/operations.js';
import { FeishuLeaseKnowledgeController } from './internal/feishu-lease-knowledge.controller.js';
import { DynamicModule, Module } from '@nestjs/common';
import { dirname, join } from 'node:path';
import { AssemblyService } from './assembly/assembly.service.js';
import { AssemblyController } from './assembly/assembly.controller.js';
import { AssemblyResourcesService } from './assembly/resources.service.js';
import { AssemblyResourcesController, AssemblyResourceBrokerController } from './assembly/resources.controller.js';
import { AssemblyTrials } from './assembly/trials.js';
import { AssemblyPlatformAuthGuard } from './assembly-platform/platform-auth.guard.js';
import { AssemblyPlatformController } from './assembly-platform/releases.controller.js';
import { PlatformReleases } from './assembly-platform/releases.js';
import { AssemblyPlatformTrialsController } from './assembly-platform/trials.controller.js';
import type { DataSource } from 'typeorm';

import { CodexCliRunner, type CodexRunner } from '../../../packages/codex-runtime/src/index.js';
import { TokensController, AccessController } from './config/tokens.controller.js';
import { ConsoleTokens } from './config/console-tokens.js';
import { ADMIN_TOKEN_HASH, AdminAuthGuard, TaskAccessGuard, TokenAuthGuard, TransactionAccessGuard } from './config/auth.guard.js';
import { FactoryController, FactoryReadController } from './factory/factory.controller.js';
import { FactoryService } from './factory/factory.service.js';
import { FactoryReleaseController } from './registry/factory-releases.controller.js';
import { InstanceEventsController } from './internal/instance-events.controller.js';
import { InstanceEventsService } from './internal/instance-events.service.js';
import { InstanceResultsController } from './internal/instance-results.controller.js';
import { InstanceResultsService } from './internal/instance-results.service.js';
import { TransactionFilesController } from './internal/transaction-files.controller.js';
import { TransactionWorkFilesController } from './internal/transaction-work-files.controller.js';
import { TaskWorkNotesController } from './internal/task-work-notes.controller.js';
import { TaskActivityPublisher, TaskActivityService } from './observability/task-activity.service.js';
import { TaskEventStreamController } from './observability/task-events.controller.js';
import { OperationalLogger } from './observability/operational-logger.js';
import { StreamTicketService } from './observability/stream-ticket.service.js';
import { RegistryController } from './registry/registry.controller.js';
import { AgentPackageDiscoveryService } from './registry/agent-package-discovery.service.js';
import { CONTROL_PLANE_DATA_SOURCE, NODE_MANAGER_CLIENT, type NodeManagerClient, RegistryService } from './registry/registry.service.js';
import { CapabilityCatalogService } from './planning/capability-catalog.service.js';
import { CodexPlannerService } from './planning/codex-planner.service.js';
import { PlanningService } from './planning/planning.service.js';
import { TaskSessionService } from './tasks/task-session.service.js';
import { TaskRecoveryService } from './tasks/task-recovery.service.js';
import { TaskLivenessService } from './tasks/task-liveness.service.js';
import { TaskOrchestrationService } from './tasks/task-orchestration.service.js';
import { TaskSchedulerService, type NodeManagerLauncher } from './tasks/task-scheduler.service.js';
import { TaskWorkspaceService } from './tasks/task-workspace.service.js';
import { TaskArtifactService } from './tasks/task-artifact.service.js';
import { TaskInputService } from './tasks/task-input.service.js';
import { TaskInteractionService } from './tasks/task-interaction.service.js';
import { TASK_RUNTIME_CONFIG, TaskService, type TaskRuntimeConfig } from './tasks/tasks.service.js';
import { TasksController } from './tasks/tasks.controller.js';
import { TaskInputsController } from './tasks/task-inputs.controller.js';
import { TransactionsService } from './transactions/transactions.service.js';
import { TransactionsController } from './transactions/transactions.controller.js';

export type AppModuleOptions = { dataSource: DataSource; adminTokenHash: string; nodeManager: NodeManagerClient; acceptanceRunner?: CodexRunner; assemblyRunner?:CodexRunner; transactionRunner?:CodexRunner; taskRuntime?: TaskRuntimeConfig };
const CODEX_RUNNER = Symbol('CODEX_RUNNER');

@Module({})
export class AppModule {
  public static register(options: AppModuleOptions): DynamicModule {
    return {
      module: AppModule,
      controllers: [ScheduleController, ScheduledFeishuController, ApiOrdersController, EmailBindingController, EmailGatewayController, FeishuBindingController, FeishuGatewayController, FeishuLeaseKnowledgeController, TokensController, AccessController, KnowledgeAdminController,KnowledgeController,AssemblyPlatformController,AssemblyPlatformTrialsController,TransactionFilesController,TransactionWorkFilesController,TaskWorkNotesController,
        TransactionsController,AssemblyController,AssemblyResourcesController,AssemblyResourceBrokerController,RegistryController, FactoryReleaseController, FactoryReadController, FactoryController, InstanceEventsController, InstanceResultsController, TasksController, TaskInputsController, TaskEventStreamController],
      providers: [
        ApiOrderWorker,
        AutonomyWorker, ScheduleWorker, EmailBindings, EmailServiceGuard, EmailInbox, EmailOutbox, EmailOrders, FeishuServiceGuard, FeishuIdentity, FeishuOrders, FeishuMaterials, FeishuDelivery, FeishuOperations,
        AssemblyPlatformAuthGuard,
        PlatformReleases,
        FactoryService,
        AssemblyResourcesService,
        {provide:AssemblyService,useFactory:(db:DataSource,cfg:TaskRuntimeConfig,res:AssemblyResourcesService,registry:RegistryService,w:TaskWorkspaceService,i:TaskInputService,s:TaskSessionService,sch:TaskSchedulerService,a:TaskActivityService,transactions:TransactionsService)=>
          new AssemblyService(db,cfg,res,registry,new AssemblyTrials(db,w,i,s,sch,a,process.env.MG_ASSEMBLY_ROOT||join(dirname(cfg.workspaceRoot),'assembly'),transactions,res),options.nodeManager,options.assemblyRunner),
          inject:[CONTROL_PLANE_DATA_SOURCE,TASK_RUNTIME_CONFIG,AssemblyResourcesService,RegistryService,TaskWorkspaceService,TaskInputService,TaskSessionService,TaskSchedulerService,TaskActivityService,TransactionsService]},
        { provide: CONTROL_PLANE_DATA_SOURCE, useValue: options.dataSource },
        { provide: NODE_MANAGER_CLIENT, useValue: options.nodeManager },
        { provide: OperationalLogger, useFactory: () => new OperationalLogger(), inject: [] },
        { provide: TaskActivityPublisher, useFactory: () => new TaskActivityPublisher(), inject: [] },
        { provide: TaskActivityService, useFactory: (dataSource: DataSource, publisher: TaskActivityPublisher) => new TaskActivityService(dataSource, publisher), inject: [CONTROL_PLANE_DATA_SOURCE, TaskActivityPublisher] },
        { provide: StreamTicketService, useFactory: () => new StreamTicketService(), inject: [] },
        { provide: TASK_RUNTIME_CONFIG, useValue: options.taskRuntime ?? { ragflowBaseUrl: 'http://invalid', ragflowApiKey: '', datasetIds: [], workspaceRoot: '/tmp/middleground-workspaces' } },
        { provide: TaskWorkspaceService, useFactory: (config: TaskRuntimeConfig, db: DataSource) => new TaskWorkspaceService({ root: config.workspaceRoot, db }), inject: [TASK_RUNTIME_CONFIG, CONTROL_PLANE_DATA_SOURCE] },
        { provide: TaskInputService, useFactory: (dataSource: DataSource, workspaces: TaskWorkspaceService, config: TaskRuntimeConfig) => new TaskInputService(dataSource, workspaces, { workspaceRoot: config.workspaceRoot, maxFileBytes: config.taskInputMaxFileBytes, maxInputCount: config.taskInputMaxCount, maxTotalBytes: config.taskInputMaxTotalBytes }), inject: [CONTROL_PLANE_DATA_SOURCE, TaskWorkspaceService, TASK_RUNTIME_CONFIG] },
        { provide: TaskArtifactService, useFactory: (dataSource: DataSource, workspaces: TaskWorkspaceService) => new TaskArtifactService(dataSource, workspaces), inject: [CONTROL_PLANE_DATA_SOURCE, TaskWorkspaceService] },
        { provide: TaskSessionService, useFactory: (workspaces: TaskWorkspaceService) => new TaskSessionService(workspaces), inject: [TaskWorkspaceService] },
        { provide: TaskInteractionService, useFactory: (dataSource: DataSource, workspaces: TaskWorkspaceService, sessions: TaskSessionService, activities: TaskActivityService, inputs: TaskInputService) => new TaskInteractionService(dataSource, workspaces, sessions, activities, inputs), inject: [CONTROL_PLANE_DATA_SOURCE, TaskWorkspaceService, TaskSessionService, TaskActivityService, TaskInputService] },
        { provide: TaskSchedulerService, useFactory: (dataSource: DataSource, workspaces: TaskWorkspaceService, sessions: TaskSessionService, config: TaskRuntimeConfig, activities: TaskActivityService, interactions: TaskInteractionService) => new TaskSchedulerService(dataSource, workspaces, sessions, options.nodeManager as unknown as NodeManagerLauncher, { workspaceRoot: config.workspaceRoot, callbackBaseUrl: config.callbackBaseUrl ?? 'http://127.0.0.1:3010', runtimeRoot: config.instanceRuntimeRoot, knowledge:config.knowledge, environment: { RAGFLOW_BASE_URL: config.ragflowBaseUrl, RAGFLOW_API_KEY: config.ragflowApiKey, RAGFLOW_DATASET_IDS: config.datasetIds.join(',') } }, activities, interactions, options.acceptanceRunner), inject: [CONTROL_PLANE_DATA_SOURCE, TaskWorkspaceService, TaskSessionService, TASK_RUNTIME_CONFIG, TaskActivityService, TaskInteractionService] },
        { provide: CODEX_RUNNER, useFactory: () => new CodexCliRunner(), inject: [] },
        { provide: TransactionsService, useFactory: (db:DataSource,w:TaskWorkspaceService,a:TaskArtifactService,runner:CodexRunner,logger:OperationalLogger) =>
          new TransactionsService(db,w,a,options.transactionRunner ?? runner,logger),
          inject: [CONTROL_PLANE_DATA_SOURCE,TaskWorkspaceService,TaskArtifactService,CODEX_RUNNER,OperationalLogger] },
        { provide: CodexPlannerService, useFactory: (runner: CodexRunner, config: TaskRuntimeConfig) => new CodexPlannerService(runner, config.codexPlannerTimeoutMs), inject: [CODEX_RUNNER, TASK_RUNTIME_CONFIG] },
        { provide: ADMIN_TOKEN_HASH, useValue: options.adminTokenHash },
        ConsoleTokens, TokenAuthGuard, TaskAccessGuard, AdminAuthGuard, TransactionAccessGuard,
        RegistryService,
        { provide: AgentPackageDiscoveryService, useFactory: (registry: RegistryService, config: TaskRuntimeConfig) => new AgentPackageDiscoveryService(registry, { root: config.agentPackageRoot ?? join(process.cwd(), 'agents') }), inject: [RegistryService, TASK_RUNTIME_CONFIG] },
        CapabilityCatalogService,
        { provide: PlanningService, useFactory: (dataSource: DataSource, catalog: CapabilityCatalogService, planner: CodexPlannerService, workspaces: TaskWorkspaceService, sessions: TaskSessionService, activities: TaskActivityService, transactions: TransactionsService) => new PlanningService(dataSource, catalog, planner, workspaces, sessions, activities, transactions), inject: [CONTROL_PLANE_DATA_SOURCE, CapabilityCatalogService, CodexPlannerService, TaskWorkspaceService, TaskSessionService, TaskActivityService, TransactionsService] },
        { provide: TaskOrchestrationService, useFactory: (dataSource: DataSource, planning: PlanningService, scheduler: TaskSchedulerService, sessions: TaskSessionService, activities: TaskActivityService, logger: OperationalLogger) => new TaskOrchestrationService(dataSource, planning, scheduler, sessions, activities, logger), inject: [CONTROL_PLANE_DATA_SOURCE, PlanningService, TaskSchedulerService, TaskSessionService, TaskActivityService, OperationalLogger] },
        { provide: TaskRecoveryService, useFactory: (dataSource: DataSource, scheduler: TaskSchedulerService, sessions: TaskSessionService, orchestration: TaskOrchestrationService, activities: TaskActivityService) => new TaskRecoveryService(dataSource, scheduler, sessions, orchestration, activities), inject: [CONTROL_PLANE_DATA_SOURCE, TaskSchedulerService, TaskSessionService, TaskOrchestrationService, TaskActivityService] },
        { provide: TaskLivenessService, useFactory: (dataSource: DataSource, scheduler: TaskSchedulerService, sessions: TaskSessionService, activities: TaskActivityService, logger: OperationalLogger) => new TaskLivenessService(dataSource, scheduler, options.nodeManager as unknown as NodeManagerLauncher, sessions, activities, logger), inject: [CONTROL_PLANE_DATA_SOURCE, TaskSchedulerService, TaskSessionService, TaskActivityService, OperationalLogger] },
        InstanceEventsService,
        InstanceResultsService,
        { provide: TaskService, useFactory: (dataSource: DataSource, workspaces: TaskWorkspaceService, sessions: TaskSessionService, orchestration: TaskOrchestrationService, activities: TaskActivityService, artifacts: TaskArtifactService, scheduler: TaskSchedulerService, inputs: TaskInputService, interactions: TaskInteractionService,assembly:AssemblyService) => new TaskService(dataSource, workspaces, sessions, orchestration, activities, artifacts, scheduler, inputs, interactions,id=>assembly.stopTrialPreparation(id)), inject: [CONTROL_PLANE_DATA_SOURCE, TaskWorkspaceService, TaskSessionService, TaskOrchestrationService, TaskActivityService, TaskArtifactService, TaskSchedulerService, TaskInputService, TaskInteractionService,AssemblyService] },
      ],
    };
  }
}
