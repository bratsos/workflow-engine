/**
 * Kernel Port Interfaces
 *
 * These interfaces define the dependency-inversion boundary for the workflow
 * kernel. Every external capability the kernel needs is expressed as a port
 * interface here. Concrete implementations are injected at composition time,
 * making the kernel fully testable with in-memory fakes.
 *
 * Ports:
 *  - Clock          – injectable time source
 *  - Persistence    – metadata storage (runs, stages, logs, annotations,
 *                     outbox, idempotency keys). Artifact payloads are
 *                     handled by BlobStore, not this port.
 *  - BlobStore      – large payload storage
 *  - JobTransport   – job queue abstraction
 *  - EventSink      – event publishing
 *  - Scheduler      – deferred command triggers
 */

import type { EngineBatchModelResolver } from "../ai/batch/model";
import type {
  AIHelper,
  LogContext,
  ProviderResolver,
  StageAIHelperOptions,
} from "../ai/types.js";
import type { StageResult, SuspendedResult } from "../core/types";
import type {
  CreateAnnotationInput,
  DequeueOptions,
  DequeueResult,
  EnqueueJobInput,
  JobAckFence,
  JobAckOutcome,
  JobQueueStats,
  JobReadOptions,
  JobRecord,
  PersistenceCore,
} from "../persistence/interface";
import type { AICallLogger } from "../persistence/interface.js";

import type { KernelEvent } from "./events";

// Re-export record and input types for convenience
export type {
  ActiveStatus,
  ActiveStatusCounts,
  ActiveWorkStats,
  AnnotationActor,
  AnnotationFilters,
  AnnotationScope,
  CreateAnnotationInput,
  CreateDefinitionInput,
  CreateLogInput,
  CreateOutboxEventInput,
  CreateRunInput,
  CreateStageInput,
  DefinitionVersionCount,
  DefinitionVersionCountFilter,
  DequeueOptions,
  DequeueResult,
  EnqueueJobInput,
  IdempotencyRecord,
  JobAckFence,
  JobAckOutcome,
  JobQueueFairness,
  JobQueueStats,
  JobReadOptions,
  JobRecord,
  OutboxRecord,
  ServedDefinition,
  Status,
  UpdateRunInput,
  UpdateStageInput,
  UpsertStageInput,
  WorkflowAnnotationRecord,
  WorkflowDefinitionRecord,
  WorkflowLogRecord,
  WorkflowRunRecord,
  WorkflowStageRecord,
} from "../persistence/interface";

export {
  LEASE_ABSOLUTE_CAP,
  LEASE_HEARTBEAT_LOST,
} from "../persistence/interface.js";

export type { KernelEvent } from "./events";

// ============================================================================
// Durable steps
// ============================================================================

export interface StepRecord {
  stageRecordId: string;
  stepId: string;
  seq: number;
  kind: "run" | "wait" | "signal" | "sleep";
  status: "running" | "pending" | "completed" | "failed";
  attempt: number;
  leaseExpiresAt: Date | null;
  deadlineAt: Date | null;
  /**
   * Deterministic name for the external effect this step's body creates,
   * written when the row is claimed — before the body runs. Derived from
   * `(stageRecordId, stepId)`, so it is identical on every replay; stored so
   * an operator can search a provider for an orphaned effect straight from
   * the row. `null` for kinds with no body (`wait`, `signal`, `sleep`) and
   * for rows written before 1.0.0-alpha.9.
   */
  externalKey?: string | null;
  result?: unknown;
  error?: string | null;
  waitState?: {
    everyMs?: number;
    wakeAt?: string;
    /** Omitted on waits that use the default and on early signals. */
    onTimeout?: "throw" | "return";
    /** A completed wait whose deadline settled before an answer. */
    timedOut?: true;
    /** Consecutive `poll` throws of a wait step (reset by a poll that returns). */
    pollFailures?: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Fields a ledger write may change after a record has been claimed.
 *
 * One rule for every field: a key that is absent -- or present holding
 * `undefined`, which is what a spread of an optional property produces --
 * leaves that column alone; any other value, **`null` included**, is
 * written. So `{ result: null }` records "this step completed with no
 * value" and must overwrite whatever the row held, while `{}` and
 * `{ result: undefined }` both mean "don't touch the result". Every
 * implementation is held to this by `stepLedgerConformanceSuite`.
 */
export type StepRecordPatch = Partial<
  Pick<
    StepRecord,
    | "status"
    | "attempt"
    | "leaseExpiresAt"
    | "deadlineAt"
    | "result"
    | "error"
    | "waitState"
  >
>;

/** The `(status, attempt)` pair a compare-and-set write must observe. */
export interface StepRecordExpectation {
  status: StepRecord["status"];
  /**
   * Omit to match any attempt. A take-over pins the attempt so only one
   * replay wins it; the write that records a step's *outcome* must not,
   * because a step may legitimately bump its own attempt while it runs
   * (an AI map item retrying its model call in-process). What that write
   * needs is first-write-wins on the terminal outcome, which `status`
   * alone expresses.
   */
  attempt?: number;
}

export interface StepLedger {
  /** Insert-if-absent. Existing records win conflicts without throwing. */
  claim(
    record: Omit<StepRecord, "createdAt" | "updatedAt">,
  ): Promise<{ created: boolean; record: StepRecord }>;
  get(stageRecordId: string, stepId: string): Promise<StepRecord | null>;
  update(
    stageRecordId: string,
    stepId: string,
    patch: StepRecordPatch,
  ): Promise<StepRecord>;
  /**
   * Atomically apply `patch` only when the record's current `status` and
   * `attempt` equal `expected`. Returns whether the write applied and the
   * record as it stands afterwards (`null` when the step does not exist).
   * Used to re-claim expired leases, retry failed attempts, time out waits
   * and complete signals without two workers both winning.
   */
  compareAndSet(
    stageRecordId: string,
    stepId: string,
    expected: StepRecordExpectation,
    patch: StepRecordPatch,
  ): Promise<{ applied: boolean; record: StepRecord | null }>;
  list(stageRecordId: string): Promise<StepRecord[]>;
  /**
   * The stage's pending `wait` and `signal` rows with a deadline, in `seq`
   * order, without reading the results of completed steps. Optional: the
   * kernel falls back to `list`.
   */
  listPendingWaits?(stageRecordId: string): Promise<StepRecord[]>;
  clear(stageRecordId: string): Promise<void>;
  /**
   * Optional age-retention path. Release the signal wake keys before deleting
   * the rows that identify them. The caller separately clears spill prefixes.
   * Return false without changes to request the ordinary list/clear path.
   */
  clearForAgePurge?(
    stageRecordIds: readonly string[],
    releaseSignals: (
      signals: readonly Pick<StepRecord, "stageRecordId" | "stepId">[],
    ) => Promise<void>,
  ): Promise<boolean>;
  /** Delete externally owned steps. A shared reference ledger defers to persistence. */
  deleteForPurge?(
    stageRecordId: string,
    persistence: Persistence,
  ): Promise<number>;

  /**
   * Delete every row of a stage record except the named steps.
   *
   * Optional so an existing implementation keeps compiling. Re-running a
   * terminally failed stage needs it, and so does a `run.redrive` that
   * resumes a stage and keeps its completed steps: the rows must go so nothing stale
   * replays, but a row naming an external effect that may still be live —
   * an AI map's batch submit, holding the handle and external key of a
   * batch a provider is still processing and still billing — must survive,
   * or the effect is orphaned with no record anywhere. A ledger that does
   * not implement this falls back to `clear`, and the kernel logs the
   * external keys it is about to drop so they remain findable.
   */
  clearExcept?(stageRecordId: string, keepStepIds: string[]): Promise<void>;
}

/** Services made available lazily to stage execution contexts. */
export interface KernelServices {
  aiLogger?: AICallLogger;
  /** Custom factories must forward options to createAIHelper, including run attribution. */
  ai?: AIHelperFactory;
  /**
   * Finds the transport for a stored batch ref when `run.cancel` cancels the
   * provider batches a run created. The process that dispatches the cancel
   * need not be the one that ran the stage, so the ref (`provider`, `modelId`)
   * is all it has. Defaults to `resolveBatchModelForRef`, which builds the
   * built-in transport from the ref and takes credentials from the
   * environment; set this when the credentials live elsewhere.
   */
  batchModels?: EngineBatchModelResolver;
  /**
   * Time budgets, in milliseconds, of the provider calls that cancelling a
   * run's batches makes. `batchMs` (default 30000) bounds each batch: resolving
   * its transport, reading it and cancelling it. `sweepMs` (default 60000)
   * bounds the whole sweep; a batch it did not reach is reported as `failed`.
   * `run.cancel` therefore waits at most `sweepMs` for providers, plus its
   * database reads and writes.
   */
  batchCancelTimeouts?: { batchMs?: number; sweepMs?: number };
}

/** Factory signature matching `createAIHelper`. */
export type AIHelperFactory = (
  topic: string,
  logger: AICallLogger,
  logContext?: LogContext,
  providerResolver?: ProviderResolver,
  options?: StageAIHelperOptions,
) => AIHelper;

// ============================================================================
// Clock
// ============================================================================

/** Injectable time source. */
export interface Clock {
  now(): Date;
}

// ============================================================================
// Persistence
// ============================================================================

/**
 * Metadata storage port: run, stage, log, annotation, outbox, and
 * idempotency-key operations. Artifact payloads are handled by the
 * BlobStore port instead (see `kernel/helpers/create-storage-shim.ts`).
 *
 * Derives from `PersistenceCore` (`persistence/interface.ts`) -- the ~26
 * methods the kernel's handlers/helpers actually call -- instead of
 * hand-duplicating signatures here. Keeping this as a distinct name (not
 * just an alias) lets kernel code read `Persistence` while the rest of
 * the package reasons about `PersistenceCore` directly; the two are
 * structurally identical. `WorkflowPersistence` (the full 41-method
 * contract implemented by `PrismaWorkflowPersistence` /
 * `InMemoryWorkflowPersistence`) is a structural superset of
 * `PersistenceCore`, so both satisfy this port with no adapter needed --
 * narrowing the port's declared surface to what the kernel actually calls
 * only loosens what `createKernel` demands, it doesn't break anything
 * that already provided the full contract.
 *
 * Annotation append call sites (for context): `run.create`, external
 * `kernel.annotations.attach`, and the stage-completion transactions in
 * `job-execute` and `stage-poll-suspended`.
 */
export interface Persistence extends PersistenceCore {}

/**
 * Optional read binding for ports sharing a persistence transaction's
 * database. Return undefined for unsupported scopes or another store.
 * The kernel selects read methods only; writes keep their original port.
 */
export interface TransactionReadPort<T extends object> {
  transactionReads?(persistence: Persistence): Partial<T> | undefined;
}

// ============================================================================
// BlobStore
// ============================================================================

/** Large payload storage. */
export interface BlobStore {
  /** Optional batch read. Return found values keyed by their exact keys, in any order. */
  getMany?(keys: readonly string[]): Promise<Map<string, unknown>>;
  put(key: string, data: unknown): Promise<void>;
  get(key: string): Promise<unknown>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Atomically delete and report whether this call removed a blob. */
  deleteForPurge?(key: string): Promise<boolean>;
  /** Optional exact-key batch delete. Count only rows actually removed. */
  deleteManyForPurge?(keys: readonly string[]): Promise<number>;
  list(prefix: string): Promise<string[]>;
}

// ============================================================================
// JobTransport
// ============================================================================

/**
 * Job queue abstraction.
 *
 * Same shape as the existing `JobQueue` interface so that current
 * implementations (`InMemoryJobQueue`, `PrismaJobQueue`) structurally satisfy
 * this port without adapters.
 */
export interface JobTransport {
  /**
   * The dotted `groupBy` path this transport's fairness cap reads, or `null`
   * when fairness is off (or undefined when unsupported). Read by
   * `createSpillingJobTransport` so a spilled payload still carries its group
   * key.
   */
  readonly fairnessGroupBy?: string | null;

  /**
   * Enqueue multiple stages in parallel (same execution group).
   *
   * Idempotent on `(workflowRunId, stageId)`: at most one job row exists
   * per stage per run, so a transport MUST replace any row already queued
   * for a pair it is asked to enqueue, resetting `attempt`, `status`,
   * `workerId`, `lockedAt`, `lastError` and `nextPollAt`. `run.rerunFrom`
   * and `run.reapStuck`'s PENDING-without-job sweep both re-enqueue a
   * stage that may still carry a terminal job row from a previous
   * execution; a transport that inserts unconditionally either
   * accumulates duplicate rows or (on a schema declaring the
   * `@@unique([workflowRunId, stageId])` the reference schema ships)
   * fails the insert.
   */
  enqueueParallel(jobs: EnqueueJobInput[]): Promise<string[]>;

  getJobsForPurge?(
    workflowRunId: string,
  ): Promise<{ id: string; stageId: string }[]>;
  deleteForRun?(workflowRunId: string): Promise<number>;

  /**
   * Remove every job row for the given stages of a run, whatever their
   * status; returns how many were removed. `run.rerunFrom` calls it for
   * the stage records it deletes. An empty `stageIds` is a no-op.
   */
  deleteByRunAndStages(
    workflowRunId: string,
    stageIds: string[],
  ): Promise<number>;

  /** Atomically dequeue the next available job. */
  dequeue(options?: DequeueOptions): Promise<DequeueResult | null>;

  /**
   * Mark job as completed.
   *
   * Passing a `fence` conditions the write on the job still being the RUNNING
   * attempt with that `startedAt`; omitting it keeps the previous unconditional
   * behaviour and always returns `"acknowledged"`. Note that the fenced form is
   * the recommended one and that the unfenced form exists for transports that
   * cannot carry the stamp.
   */
  complete(jobId: string, fence?: JobAckFence): Promise<JobAckOutcome>;

  /**
   * Mark job as suspended (for async-batch).
   *
   * Passing a `fence` conditions the write on the job still being the RUNNING
   * attempt with that `startedAt`; omitting it keeps the previous unconditional
   * behaviour and always returns `"acknowledged"`. Note that the fenced form is
   * the recommended one and that the unfenced form exists for transports that
   * cannot carry the stamp.
   */
  suspend(
    jobId: string,
    nextPollAt: Date,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome>;

  /**
   * Return a claimed job to PENDING with a later nextPollAt WITHOUT counting
   * the claim as an attempt (the dequeue incremented attempt; this undoes it).
   * `fail(id, err, true)` is the wrong shape for work a host declines rather
   * than fails: declining is not a failed attempt, and a condition that lasts
   * for a whole deploy — a run pinned to a version this build does not
   * present — exhausts the three-attempt budget in about fifteen seconds and
   * takes the job row terminal.
   *
   * Optional: a transport that does not implement it falls back to fail with
   * retry, which is correct but bounded by the budget.
   */
  defer?(
    jobId: string,
    nextPollAt: Date,
    reason: string,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome>;

  /**
   * Mark job as failed. With `shouldRetry: true` the transport MUST put the
   * job back in the queue (PENDING, with backoff, keeping its attempt
   * count) — the kernel has already recorded the stage as PENDING on that
   * promise, and a transport that only acknowledges the message leaves the
   * run RUNNING until `run.reapStuck` heals it. With `false` the job is
   * terminal and the host dispatches `run.transition` right away.
   *
   * Passing a `fence` conditions the write on the job still being the RUNNING
   * attempt with that `startedAt`; omitting it keeps the previous unconditional
   * behaviour and always returns `"acknowledged"`. Note that the fenced form is
   * the recommended one and that the unfenced form exists for transports that
   * cannot carry the stamp.
   */
  fail(
    jobId: string,
    error: string,
    shouldRetry?: boolean,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome>;

  /**
   * Release stale locks (for crashed workers). Stamps `lastError` with
   * the `LEASE_HEARTBEAT_LOST` prefix so an operator can tell a reclaimed
   * lease from a stage-level failure. The fine-grained tier of a two-tier
   * expiry whose coarse tier is `expireRunawayJobs`.
   */
  releaseStaleJobs(staleThresholdMs?: number): Promise<number>;

  /**
   * Fail every RUNNING job whose claim (`startedAt`, stamped once and never
   * refreshed) is older than `absoluteTimeoutMs`, stamping `lastError` with
   * the `LEASE_ABSOLUTE_CAP` prefix; returns how many. The coarse tier of a
   * two-tier expiry: `releaseStaleJobs` is the fine-grained heartbeat
   * signal and is defeated by a worker that is alive but wedged, because
   * such a worker keeps calling `touchJob`. Optional — a transport that
   * does not implement it simply has no absolute cap.
   */
  expireRunawayJobs?(absoluteTimeoutMs: number): Promise<number>;

  /** Fail RUNNING jobs with overdue explicit deadlines when the host has no default cap. */
  expireExplicitDeadlines?(): Promise<number>;

  /**
   * Cancel pending and suspended jobs for the run. When jobIds is supplied,
   * match only those IDs in the write, so a redrive's new jobs are safe.
   * An empty list matches nothing. Returns the number cancelled.
   */
  cancelByRun(
    workflowRunId: string,
    jobIds?: readonly string[],
  ): Promise<number>;

  /**
   * Get all job rows for a workflow run (any status). Used to detect
   * pending/in-flight retries for a stage and to find orphaned job rows.
   */
  getJobsByWorkflowRun(
    workflowRunId: string,
    options?: JobReadOptions,
  ): Promise<JobRecord[]>;

  /** Refresh a running job's lease without changing status. */
  touchJob(jobId: string, leaseMs?: number, fence?: JobAckFence): Promise<void>;

  /**
   * Optional. Jobs in each active status and the creation time of the oldest
   * PENDING one, for `engine.stats`. Bounded: active rows only, served by an
   * index that leads with `status`, no writes. A transport with no queue it
   * can count (a push queue, say) omits it, and `engine.stats` reports
   * `jobs` as `{ available: false }`.
   */
  getJobStats?(): Promise<JobQueueStats>;

  /**
   * Optional. Resolves when the storage behind the queue is fit to run on and
   * rejects when it is not, so a host can refuse to start instead of logging
   * the same failure on every tick: the SQLite adapters reject, with
   * `SqliteDateStorageError`, a file whose dates another Prisma major stored.
   * Cheap and read-only; omit it when there is nothing to check.
   */
  verifyStorage?(): Promise<void>;

  /**
   * Optional. Offer the host's `workerId` to the transport, so the id
   * stamped on `job_queue.workerId` is the one that identifies the
   * process — transports are usually constructed before the host and
   * would otherwise invent their own (`worker-<pid>-<ts>`), leaving
   * "which worker ran this stage" unanswerable from the job row.
   *
   * A transport that was explicitly configured with a worker id MUST keep
   * it (the caller said what it wanted). Either way it returns the id it
   * will actually stamp, so the host can warn when the two disagree.
   */
  adoptWorkerId?(workerId: string): string;
}

// ============================================================================
// EventSink
// ============================================================================

/**
 * Metadata for one durable outbox event. Deduplicate by `eventId`.
 * `workflowRunId` and `sequence` order a run's events, but are not a
 * permanent identity: deleting its newest outbox rows can allow the Prisma
 * adapter to reuse a sequence.
 */
export interface OutboxDeliveryMetadata {
  readonly eventId: string;
  readonly workflowRunId: string;
  readonly sequence: number;
  readonly attempt: number;
}

/** Event publishing (replaces global EventBus). */
export interface EventSink {
  emit(event: KernelEvent, delivery?: OutboxDeliveryMetadata): Promise<void>;
}

// ============================================================================
// Scheduler
// ============================================================================

/** Deferred command triggers (minimal in Phase 1). */
export interface Scheduler {
  schedule(commandType: string, payload: unknown, runAt: Date): Promise<void>;
  cancel(commandType: string, correlationId: string): Promise<void>;
}

// ============================================================================
// ActivityExecutor
// ============================================================================

/**
 * Minimal structural type for a stage definition as seen by the executor.
 * LocalExecutor uses the full Stage; RemoteExecutor (host-remote) ships only
 * ids and ignores stageDef.execute. Using `any` Zod schemas keeps the port
 * free of Stage's type parameters.
 */
export interface SyncStageDefinitionLike {
  id: string;
  name: string;
  inputSchema: { parse(v: unknown): unknown };
  outputSchema?: { parse(v: unknown): unknown } | null;
  configSchema?: { parse(v: unknown): unknown } | null;
  execute(ctx: any): Promise<StageResult<unknown> | SuspendedResult>;
}

/** A log entry buffered by the executor for the handler to persist. */
export interface BufferedLog {
  level: string;
  message: string;
  meta?: Record<string, unknown>;
}

/** Input passed to ActivityExecutor.run(). */
export interface ActivityRunInput {
  stageDef: SyncStageDefinitionLike;
  workflowId: string;
  workflowRunId: string;
  tenantId?: string;
  labels?: Record<string, string>;
  workflowType: string;
  stageId: string;
  stageName: string;
  stageNumber: number;
  stageRecordId: string;
  attempt: number;
  rawInput: unknown;
  config: Record<string, unknown>;
  resumeState?: unknown;
  workflowContext: Record<string, unknown>;
  /**
   * Aborted when the run is cancelled or the job lease is lost while the
   * stage executes; becomes `ctx.abortSignal`. Optional: a caller with no
   * host loop (a direct `job.execute` dispatch, a replay from
   * `stage.pollSuspended`) gets a signal that never fires. Not serialisable
   * — a remote executor must drop it and build its own on the worker.
   */
  abortSignal?: AbortSignal;
}

/** Result from ActivityExecutor.run(). Exactly one of result / error is set. */
export interface ActivityRunResult {
  result?: StageResult<unknown> | SuspendedResult;
  error?: string;
  /** Constructor name of the thrown error (e.g. "ZodError", "TypeError"), when known. */
  errorName?: string;
  /** Stack trace of the thrown error, when available — for diagnostics only. */
  errorStack?: string;
  /**
   * Whether the failure is worth retrying. `false` marks a deterministic
   * failure (e.g. Zod input/config validation) that will fail identically
   * on every attempt — hosts should fail the job terminally instead of
   * burning retry attempts. `undefined`/`true` preserves default retry
   * behavior.
   */
  retryable?: boolean;
  progress: KernelEvent[];
  annotations: CreateAnnotationInput[];
  /**
   * Log entries for the handler to persist after run completes.
   * LocalExecutor writes logs live during execute(), so it returns [].
   * RemoteExecutor captures worker logs and returns them here.
   */
  logs: BufferedLog[];
}

/**
 * Subset of KernelDeps that ActivityExecutor.run() needs.
 * KernelDeps in kernel.ts structurally satisfies this interface; no adapter
 * is needed when passing deps from the handler.
 */
export interface ExecutorDeps {
  persistence: Persistence;
  blobStore: BlobStore;
  clock: Clock;
  stepLedger?: StepLedger;
  services?: KernelServices;
}

/**
 * Port: controls where a stage body runs.
 * Default implementation = LocalExecutor (inline, current-process).
 * Swap for RemoteExecutor to run stages on remote workers.
 */
export interface ActivityExecutor {
  run(input: ActivityRunInput, deps: ExecutorDeps): Promise<ActivityRunResult>;
}
