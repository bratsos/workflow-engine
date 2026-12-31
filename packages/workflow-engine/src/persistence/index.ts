/**
 * Persistence Interfaces and Types
 *
 * This module exports the interfaces that abstract database operations.
 * For production use, import the Prisma implementations and create instances
 * with a PrismaClient.
 *
 * @example
 * ```typescript
 * import { PrismaClient } from '@prisma/client';
 * import {
 *   WorkflowPersistence,
 *   PrismaWorkflowPersistence,
 *   createPrismaAICallLogger,
 *   createPrismaJobQueue
 * } from '@bratsos/workflow-engine';
 *
 * const prisma = new PrismaClient();
 * const persistence = new PrismaWorkflowPersistence(prisma);
 * const aiLogger = createPrismaAICallLogger(prisma);
 * const jobQueue = createPrismaJobQueue(prisma);
 * ```
 */

export { type Logger, setLogger } from "../utils/logger";
// Export interfaces and types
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
  JobStatus,
  LogLevel,
  PersistenceCore,
  PurgeableRun,
  PurgeableRunStatus,
  RunPurgeFence,
  RunPurgePersistenceCounts,
  SaveArtifactInput,
  Status,
  UpdateRunInput,
  UpdateStageInput,
  UpsertStageInput,
  WorkflowArtifactRecord,
  WorkflowLogRecord,
  WorkflowPersistence,
  WorkflowRunRecord,
  WorkflowStageRecord,
  WorkflowStageStatus,
  WorkflowStatus,
} from "./interface";
// Export Prisma implementations
export {
  assertSqliteDateStorage,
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
} from "./prisma";
