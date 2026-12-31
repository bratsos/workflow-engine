/**
 * @bratsos/workflow-engine - Main Entry Point
 *
 * Export core workflow components for external use.
 */

// The AI SDK error an adapter should throw so `ctx.step.ai.map` repairs the
// item instead of counting the call against `realtime.retries`.
export { NoObjectGeneratedError } from "ai";
export type {
  JobRetry,
  JobRetryBackoff,
  JobRuntimeOptions,
} from "./core/job-runtime";
export { NoInputSchema } from "./core/schema-helpers";
export { type Stage } from "./core/stage";
export {
  type AsyncBatchStageDefinition,
  defineStage,
  type EnhancedStageContext,
  type InferInput,
  type InferStageConfig,
  type InferStageInput,
  type InferStageOutput,
  type SimpleStageResult,
  type SyncStageDefinition,
} from "./core/stage-factory";
// Stage ID utilities
export {
  assertValidStageId,
  createStageIds,
  defineStageIds,
  isValidStageId,
  type WorkflowStageId,
} from "./core/stage-ids";
export {
  AiMapBatchFailedError,
  AiMapBudgetExceededError,
  type AiMapResult,
  type AiMapSpec,
  type StepAiApi,
  type StepStreamResult,
} from "./core/step-ai";
export {
  deriveStepExternalKey,
  isStepExternalKey,
  STEP_EXTERNAL_KEY_PREFIX,
  stepExternalKeyPart,
} from "./core/step-external-key";
export {
  DURABLE_SUSPEND_MARKER,
  DuplicateStepKeyError,
  isDuplicateStepKeyError,
  isNonRetryableError,
  isStepControlFlowError,
  NonRetryableError,
  neverAbortingSignal,
  StageAbortedError,
  type StageAbortReason,
  type StepApi,
  StepInFlight,
  type StepKeyUse,
  StepLeaseLostError,
  StepLedgerNotConfiguredError,
  StepLedgerWriteError,
  StepNotReplaySafeError,
  StepResultNotSerializable,
  type StepRetryBackoff,
  type StepRunContext,
  type StepRunOptions,
  type StepSignalOptions,
  StepSuspend,
  StepTimeoutError,
  type StepWaitOptions,
  type StepWaitResult,
  stageAbortReason,
} from "./core/steps";
export { type StageResult } from "./core/types";
// Core Workflow
export {
  type BuilderStageDefinition,
  type DefineWorkflowOptions,
  defineWorkflow,
  type InferStageOutputById,
  type InferWorkflowContext,
  type InferWorkflowInput,
  type InferWorkflowOutput,
  type InferWorkflowStageIds,
  ParallelGroupBuilder,
  Workflow,
  WorkflowBuilder,
  type WorkflowOptions,
} from "./core/workflow";
export { type Logger, setLogger } from "./utils/logger";

// =============================================================================
// Advanced Exports
// =============================================================================

// AI Helper
export {
  type AdapterEmbedRequest,
  type AdapterEmbedResponse,
  type AdapterObjectRequest,
  type AdapterObjectResponse,
  type AdapterStreamRequest,
  type AdapterStreamResponse,
  type AdapterTextRequest,
  type AdapterTextResponse,
  type AIAdapter,
  // High-level batch types (user-facing API)
  type AIBatch,
  type AIBatchCancelResult,
  type AIBatchHandle,
  type AIBatchProvider,
  type AIBatchRequest,
  type AIBatchResult,
  type AIBatchSubmitOptions,
  AICallTimeoutError,
  type AICallType,
  type AIEmbedResult,
  type AIEvaluateResult,
  type AIHelper,
  type AIHelperOptions,
  type AIObjectResult,
  type AIStreamResult,
  type AITextResult,
  type AITranscribeResult,
  type BatchLogFn,
  type BatchOptions,
  type BatchReclaimPolicy,
  type ContentPart,
  createAIHelper,
  type EmbedOptions,
  type EvaluateOptions,
  type EvaluationAnswer,
  type EvaluationInput,
  type EvaluationQuestion,
  type EvaluationQuestions,
  type EvaluationSpec,
  type LogContext,
  type MediaPart,
  type ObjectOptions,
  type OpenRouterRoutingOptions,
  type ProviderResolver,
  type RecordCallParams,
  registerEmbeddingProvider,
  registerEvaluationProvider,
  registerTranscriptionProvider,
  type StreamOptions,
  type StreamTextInput,
  type TextInput,
  type TextOptions,
  type TextPart,
  type TranscribeOptions,
  type TranscriptionAudio,
} from "./ai/ai-helper";
// Batch Engine & OpenRouter Direct Driver
export {
  createOpenRouterBatchModel,
  type EngineBatchCancelResult,
  type EngineBatchItemResult,
  type EngineBatchModel,
  type EngineBatchModelResolver,
  type EngineBatchRecovery,
  type EngineBatchRef,
  type EngineBatchRequest,
  type EngineBatchStartOptions,
  type EngineBatchStatus,
  fromAiSdk,
  fromAiSdkProviderBatch,
  isNotBatchCapableError,
  NotBatchCapableError,
  type OpenRouterBatchConfig,
  resolveAiSdkBatchModel,
  resolveBatchModelForRef,
} from "./ai/batch";
export { BatchNotAdoptableError, BatchSubmitError } from "./ai/batch-helper";
// Model Helper
export {
  AVAILABLE_MODELS,
  calculateCost,
  DEFAULT_MODEL_KEY,
  getModel,
  listModels,
  type ModelConfig,
  type ModelFilter,
  ModelKey,
  type ModelRegistry,
  type ModelStats,
  type ModelSyncConfig,
  registerModels,
} from "./ai/model-helper";
export {
  restorePortableValue,
  type SchemaTarget,
  stripOptionalNulls,
  toPortableJsonSchema,
  UnportableSchemaError,
} from "./ai/schema-portability";
export type {
  AIConfig,
  ConcurrencyConfig,
  DebugConfig,
  FeatureFlagsConfig,
} from "./core/config-presets";
export {
  AIConfigSchema,
  ConcurrencyConfigSchema,
  DebugConfigSchema,
  FeatureFlagsConfigSchema,
  withAIConfig,
  withConcurrency,
  withFeatureFlags,
  withStandardConfig,
} from "./core/config-presets";
// Persistence interfaces and types
export type {
  AICallLogger,
  AICallRecord,
  AIHelperStats,
  ArtifactType,
  CreateAICallInput,
  CreateLogInput,
  CreateRunInput,
  CreateStageInput,
  DequeueOptions,
  DequeueResult,
  EnqueueJobInput,
  JobAckFence,
  JobAckOutcome,
  JobQueue,
  JobQueueFairness,
  JobReadOptions,
  JobRecord,
  LogLevel,
  PersistenceCore,
  PurgeableRun,
  PurgeableRunStatus,
  RunPurgeFence,
  RunPurgePersistenceCounts,
  SaveArtifactInput,
  // Unified status type (preferred)
  Status,
  UpdateRunInput,
  UpdateStageInput,
  UpsertStageInput,
  WorkflowArtifactRecord,
  WorkflowLogRecord,
  WorkflowPersistence,
  WorkflowRunRecord,
  WorkflowStageRecord,
} from "./persistence";
// Prisma implementations and factories
export {
  createPrismaAICallLogger,
  createPrismaBlobStore,
  createPrismaJobQueue,
  createPrismaStepLedger,
  createPrismaWorkflowPersistence,
  fromPrisma8,
  OutboxClaimUnsupportedError,
  OutboxSchemaMissingError,
  PrismaAICallLogger,
  PrismaBlobStore,
  PrismaJobQueue,
  PrismaStepLedger,
  PrismaWorkflowPersistence,
  SqliteDateStorageError,
  SqliteDateStorageUnverifiedError,
} from "./persistence";
// Batch Model Mapping
export {
  getBestProviderForModel,
  resolveModelForProvider,
} from "./utils/batch/model-mapping";

// =============================================================================
// Kernel API (Phase 1)
// =============================================================================

// Definition versioning: the structural contract a run is pinned to.
export {
  buildDefinitionSnapshot,
  computeDefinitionVersion,
  DEFINITION_SNAPSHOT_FORMAT,
  DERIVED_VERSION_PREFIX,
  type DefinitionDrift,
  type DefinitionDriftCode,
  type DefinitionSnapshot,
  type DefinitionStageSnapshot,
  diffDefinitionSnapshots,
  hashDefinitionSnapshot,
  isDerivedVersion,
} from "./core/definition-version";
export type {
  CommandResult,
  DefinitionVersionSummary,
  EnginePruneCommand,
  EnginePruneResult,
  EngineStatsCommand,
  EngineStatsResult,
  EngineStatsSection,
  JobExecuteCommand,
  JobExecuteResult,
  JobHeartbeatCommand,
  JobHeartbeatResult,
  KernelCommand,
  LeaseReapStaleCommand,
  LeaseReapStaleResult,
  OutboxFlushCommand,
  OutboxFlushResult,
  PluginReplayDLQCommand,
  PluginReplayDLQResult,
  RunCancelBatchOutcome,
  RunCancelBatchStatus,
  RunCancelCommand,
  RunCancelResult,
  RunClaimPendingCommand,
  RunClaimPendingResult,
  RunCreateCommand,
  RunCreateResult,
  RunListVersionsCommand,
  RunListVersionsResult,
  RunPurgeByAgeCommand,
  RunPurgeByAgeResult,
  RunPurgeByTargetCommand,
  RunPurgeByTargetResult,
  RunPurgeCommand,
  RunPurgeCounts,
  RunPurgeResult,
  RunReapStuckCommand,
  RunReapStuckResult,
  RunRedriveCommand,
  RunRedriveFrom,
  RunRedriveResult,
  RunRerunFromCommand,
  RunRerunFromResult,
  RunTransitionCommand,
  RunTransitionResult,
  StagePollSuspendedCommand,
  StagePollSuspendedResult,
  StepSignalCommand,
  StepSignalResult,
} from "./kernel/commands";
export {
  AIServicesNotConfiguredError,
  DefinitionVersionConflictError,
  DefinitionVersionMismatchError,
  IdempotencyInProgressError,
  isJobTargetMissingError,
  type JobTarget,
  JobTargetMissingError,
  SpilledPayloadUnavailableError,
} from "./kernel/errors";
export type {
  KernelEvent,
  KernelEventType,
  StepSignalledEvent,
} from "./kernel/events";
export {
  AICallDeletionUnavailableError,
  type PruneOptions,
} from "./kernel/index.js";
export {
  createKernel,
  createWorkflowRegistry,
  type Kernel,
  type KernelConfig,
  type WorkflowRegistry,
} from "./kernel/kernel";
export {
  createPluginRunner,
  definePlugin,
  type PluginDefinition,
  type PluginRunner,
  type PluginRunnerConfig,
} from "./kernel/plugins";
export type {
  AIHelperFactory,
  BlobStore,
  Clock,
  EventSink,
  JobTransport,
  KernelServices,
  OutboxDeliveryMetadata,
  Persistence,
  Scheduler,
  StepLedger,
  StepRecord,
} from "./kernel/ports";
export {
  createPayloadSpill,
  createSpillingJobTransport,
  DEFAULT_SPILL_THRESHOLD_BYTES,
  isSpillRef,
  type PayloadSpill,
  type PayloadSpillOptions,
  type SpillingJobTransportOptions,
  type SpillRef,
  withStepResultSpill,
} from "./kernel/spill";
export type {
  ActiveStatus,
  ActiveStatusCounts,
  ActiveWorkStats,
  CreateDefinitionInput,
  CreateOutboxEventInput,
  DefinitionVersionCount,
  DefinitionVersionCountFilter,
  IdempotencyRecord,
  JobQueueStats,
  OutboxRecord,
  ServedDefinition,
  WorkflowDefinitionRecord,
} from "./persistence/interface";
export {
  ACTIVE_STATUSES,
  DefinitionRegistrationRetryableError,
  LEASE_ABSOLUTE_CAP,
  LEASE_HEARTBEAT_LOST,
  RUN_ERASURE_COMMAND,
  RUN_WRITE_LEASE_MS,
  StaleVersionError,
} from "./persistence/interface";
