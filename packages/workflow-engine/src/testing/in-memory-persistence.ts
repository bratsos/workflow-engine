/**
 * In-Memory Workflow Persistence
 *
 * A complete in-memory implementation of WorkflowPersistence for testing.
 * All data is stored in Maps and lost when the instance is garbage collected.
 *
 * @example
 * ```typescript
 * import { InMemoryWorkflowPersistence } from '@bratsos/workflow-engine/testing';
 *
 * const persistence = new InMemoryWorkflowPersistence();
 * // Use in tests...
 * persistence.clear(); // Reset between tests
 * ```
 */

import { randomUUID } from "crypto";
import {
  type ActiveWorkStats,
  type AnnotationFilters,
  type CreateAnnotationInput,
  type CreateDefinitionInput,
  type CreateLogInput,
  type CreateOutboxEventInput,
  type CreateRunInput,
  type CreateStageInput,
  type DefinitionVersionCount,
  type DefinitionVersionCountFilter,
  emptyActiveStatusCounts,
  type IdempotencyRecord,
  isActiveStatus,
  type OutboxRecord,
  type PurgeableRun,
  type PurgeableRunStatus,
  type SaveArtifactInput,
  type ServedDefinition,
  StaleVersionError,
  type Status,
  type UpdateRunInput,
  type UpdateStageInput,
  type UpsertStageInput,
  type WorkflowAnnotationRecord,
  type WorkflowArtifactRecord,
  type WorkflowDefinitionRecord,
  type WorkflowLogRecord,
  type WorkflowPersistence,
  type WorkflowRunRecord,
  type WorkflowStageRecord,
} from "../persistence/interface.js";

/**
 * Bounds retry loops for optimistic-lock claim paths so heavy contention
 * degrades to "try again later" instead of unbounded recursion. Mirrors
 * the Prisma SQLite/Postgres claim-retry bound.
 */
const MAX_CLAIM_ATTEMPTS = 10;

/** Options accepted by `InMemoryWorkflowPersistence`'s constructor. */
export interface InMemoryPersistenceOptions {
  /**
   * Injectable clock, used for every timestamp this fake writes
   * (`createdAt`/`updatedAt`/`startedAt`/idempotency-key bookkeeping,
   * etc.). Defaults to `() => new Date()`. Inject a fixed/advancing clock
   * in tests that need deterministic timestamps instead of relying on
   * wall-clock time.
   */
  now?: () => Date;
}

/**
 * Merges `rest` onto `base`, skipping keys whose value is `undefined`.
 * Mirrors Prisma's `update({ data })` semantics, where an `undefined`
 * field is omitted from the SQL UPDATE rather than clobbering the stored
 * value with NULL.
 */
function mergeDefined<T extends object>(base: T, rest: Partial<T>): T {
  const merged: T = { ...base };
  for (const key of Object.keys(rest) as Array<keyof T>) {
    const value = rest[key];
    if (value !== undefined) {
      merged[key] = value as T[typeof key];
    }
  }
  return merged;
}

const TX_JOURNAL = Symbol("inMemoryTxJournal");
const JOURNALED_FIELDS = [
  "runs",
  "definitions",
  "stages",
  "logs",
  "artifacts",
  "annotations",
  "annotationSequence",
  "nextAnnotationSequence",
  "outbox",
  "outboxClaims",
  "lastOutboxRun",
  "idempotencyKeys",
  "idempotencyInProgress",
  "outboxSequences",
] as const;

/** A Map or array whose writes record their undo; anything else as it is. */
function journaled(
  value: unknown,
  journal: Array<() => void>,
  current: () => unknown,
): unknown {
  if (value instanceof Map) {
    const map = value;
    return new Proxy(map, {
      get(target, prop) {
        if (prop === "set" || prop === "delete") {
          return (key: unknown, next?: unknown) => {
            const had = target.has(key);
            const previous = target.get(key);
            const deleted = prop === "delete";
            // Undone only while the entry still holds what this write left:
            // a later write from outside the transaction stays.
            journal.push(() => {
              if (deleted ? target.has(key) : target.get(key) !== next) return;
              if (had) target.set(key, previous);
              else target.delete(key);
            });
            return prop === "set"
              ? (target.set(key, next), map)
              : target.delete(key);
          };
        }
        if (prop === "clear") {
          return () => {
            const entries = [...target.entries()];
            journal.push(() => {
              for (const [k, v] of entries)
                if (!target.has(k)) target.set(k, v);
            });
            target.clear();
          };
        }
        const member = Reflect.get(target, prop, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  }
  if (Array.isArray(value)) {
    return new Proxy(value, {
      get(target, prop) {
        if (prop === "push") {
          return (...items: unknown[]) => {
            journal.push(() => {
              const list = current() as unknown[];
              for (const item of items) {
                const at = list.indexOf(item);
                if (at >= 0) list.splice(at, 1);
              }
            });
            return target.push(...items);
          };
        }
        const member = Reflect.get(target, prop, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  }
  return value;
}

export class InMemoryWorkflowPersistence implements WorkflowPersistence {
  private runs = new Map<string, WorkflowRunRecord>();
  private definitions = new Map<string, WorkflowDefinitionRecord>();
  private stages = new Map<string, WorkflowStageRecord>();
  private logs = new Map<string, WorkflowLogRecord>();
  private artifacts = new Map<string, WorkflowArtifactRecord>();
  private annotations: WorkflowAnnotationRecord[] = [];
  /**
   * Monotonic insertion counter, keyed by annotation id. `listAnnotations`
   * orders by `createdAt` ASC, then this sequence -- annotations appended
   * in the same batch (or otherwise within the same clock tick) commonly
   * share a `createdAt`, and `id` (a random UUID here, unlike the Prisma
   * adapter's roughly-chronological CUIDs) has no relationship to
   * insertion order, so it can't be reused as the tiebreak the way
   * PrismaWorkflowPersistence uses `id`.
   */
  private annotationSequence = new Map<string, number>();
  private nextAnnotationSequence = 0;
  private outbox: OutboxRecord[] = [];
  private outboxClaims = new Map<string, string>();
  private lastOutboxRun?: string;
  private idempotencyKeys = new Map<string, IdempotencyRecord>();
  /** Maps composite key -> the time the key was (re)acquired as in-progress. */
  private idempotencyInProgress = new Map<string, Date>();
  private outboxSequences = new Map<string, number>();
  private readonly now: () => Date;

  constructor(opts: InMemoryPersistenceOptions = {}) {
    this.now = opts.now ?? (() => new Date());
  }

  // Helper to generate composite keys for stages
  private stageKey(runId: string, stageId: string): string {
    return `${runId}:${stageId}`;
  }

  // Helper to generate composite keys for artifacts
  private artifactKey(runId: string, key: string): string {
    return `${runId}:${key}`;
  }

  private idempotencyCompositeKey(commandType: string, key: string): string {
    return `${commandType}:${key}`;
  }

  /**
   * Rolls back like the Prisma adapter: `fn` gets a view of this store
   * whose every container write is journaled, and a throw undoes them in
   * reverse order. A nested call joins the outer transaction. A write is
   * undone only while its row (map entry or
   * field) still holds what the transaction wrote, so an outside write to
   * the same row made after it is kept. shortcut: in-place field updates of
   * an outbox record (the publish/DLQ methods) and of an annotation
   * (`deleteStage` clearing its stage link) are not journaled, until a
   * test needs them rolled back.
   */
  async withTransaction<T>(
    fn: (tx: WorkflowPersistence) => Promise<T>,
  ): Promise<T> {
    if (Object.prototype.hasOwnProperty.call(this, TX_JOURNAL)) return fn(this);
    const journal: Array<() => void> = [];
    const view = Object.create(this) as this;
    Object.defineProperty(view, TX_JOURNAL, { value: journal });
    // An uncommitted view, as on Prisma: outbox delivery waits for the root.
    Object.defineProperty(view, "outboxDeliveryDeferred", { value: true });
    const store = this as unknown as Record<string, unknown>;
    for (const field of JOURNALED_FIELDS) {
      Object.defineProperty(view, field, {
        get: () => journaled(store[field], journal, () => store[field]),
        set: (value: unknown) => {
          const previous = store[field];
          journal.push(() => {
            if (store[field] === value) store[field] = previous;
          });
          store[field] = value;
        },
      });
    }
    try {
      return await fn(view);
    } catch (error) {
      for (const undo of journal.reverse()) undo();
      throw error;
    }
  }

  // ============================================================================
  // WorkflowRun Operations
  // ============================================================================

  async createRun(data: CreateRunInput): Promise<WorkflowRunRecord> {
    const now = this.now();
    const record: WorkflowRunRecord = {
      id: data.id ?? randomUUID(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      workflowId: data.workflowId,
      workflowName: data.workflowName,
      workflowType: data.workflowType,
      status: "PENDING",
      startedAt: null,
      completedAt: null,
      duration: null,
      input: data.input,
      output: null,
      config: data.config ?? {},
      totalCost: 0,
      totalTokens: 0,
      priority: data.priority ?? 5,
      metadata: data.metadata ?? null,
      tenantId: data.tenantId ?? null,
      labels: data.labels ?? null,
      definitionVersion: data.definitionVersion ?? null,
      redriveCount: 0,
    };
    this.runs.set(record.id, record);
    return { ...record };
  }

  async updateRun(id: string, data: UpdateRunInput): Promise<void> {
    const run = this.runs.get(id);
    if (!run) {
      throw new Error(`WorkflowRun not found: ${id}`);
    }

    if (
      data.expectedVersion !== undefined &&
      run.version !== data.expectedVersion
    ) {
      throw new StaleVersionError(
        "WorkflowRun",
        id,
        data.expectedVersion,
        run.version,
      );
    }

    const { expectedVersion: _, ...rest } = data;
    const updated: WorkflowRunRecord = {
      ...mergeDefined(run, rest),
      updatedAt: this.now(),
      version: run.version + 1,
    };
    this.runs.set(id, updated);
  }

  async getRun(id: string): Promise<WorkflowRunRecord | null> {
    const run = this.runs.get(id);
    return run ? { ...run } : null;
  }

  async getRunStatus(id: string): Promise<Status | null> {
    const run = this.runs.get(id);
    return run?.status ?? null;
  }

  async getRunsByStatus(status: Status): Promise<WorkflowRunRecord[]> {
    return Array.from(this.runs.values())
      .filter((run) => run.status === status)
      .map((run) => ({ ...run }));
  }

  async listRunsForPurge(
    cutoff: Date,
    statuses: readonly PurgeableRunStatus[],
    limit: number,
  ): Promise<PurgeableRun[]> {
    const wanted = new Set<Status>(statuses);
    const finishedAt = (run: WorkflowRunRecord) =>
      run.completedAt ?? run.updatedAt;
    return Array.from(this.runs.values())
      .filter((run) => wanted.has(run.status) && finishedAt(run) <= cutoff)
      .sort((a, b) => finishedAt(a).getTime() - finishedAt(b).getTime())
      .slice(0, limit)
      .map((run) => ({
        id: run.id,
        workflowType: run.workflowType,
        status: run.status as PurgeableRunStatus,
        stageRecordIds: this.stageRecordsOf(run.id).map((s) => s.id),
      }));
  }

  async deleteRun(
    id: string,
    cutoff: Date,
    statuses: readonly PurgeableRunStatus[],
  ): Promise<boolean> {
    const run = this.runs.get(id);
    if (
      !run ||
      !statuses.some((status) => status === run.status) ||
      (run.completedAt ?? run.updatedAt) > cutoff
    )
      return false;
    this.runs.delete(id);
    for (const stage of this.stageRecordsOf(id)) {
      this.stages.delete(stage.id);
      this.stages.delete(this.stageKey(id, stage.stageId));
    }
    for (const [key, log] of this.logs) {
      if (log.workflowRunId === id) this.logs.delete(key);
    }
    for (const [key, artifact] of this.artifacts) {
      if (artifact.workflowRunId === id) this.artifacts.delete(key);
    }
    this.annotations = this.annotations.filter((a) => a.workflowRunId !== id);
    return true;
  }

  /** Every stage record once (stages are stored under two keys, by id and by run and stage id). */
  private uniqueStages(): WorkflowStageRecord[] {
    return Array.from(
      new Map(Array.from(this.stages.values(), (s) => [s.id, s])).values(),
    );
  }

  /** Stage records of a run, deduplicated (stages are stored under two keys). */
  private stageRecordsOf(runId: string): WorkflowStageRecord[] {
    const seen = new Set<string>();
    const out: WorkflowStageRecord[] = [];
    for (const stage of this.stages.values()) {
      if (stage.workflowRunId !== runId || seen.has(stage.id)) continue;
      seen.add(stage.id);
      out.push(stage);
    }
    return out;
  }

  async getStuckRuns(stuckSince: Date): Promise<WorkflowRunRecord[]> {
    const runningRuns = await this.getRunsByStatus("RUNNING");
    return runningRuns.filter((run) => {
      // Find all stages for this run (deduplicate by ID since stages are stored with composite keys)
      const seenIds = new Set<string>();
      const stages = Array.from(this.stages.values()).filter((s) => {
        if (s.workflowRunId !== run.id) return false;
        if (seenIds.has(s.id)) return false;
        seenIds.add(s.id);
        return true;
      });
      const lastStageUpdate = stages.reduce(
        (max, s) => (s.updatedAt > max ? s.updatedAt : max),
        new Date(0),
      );
      const lastActivity =
        run.updatedAt > lastStageUpdate ? run.updatedAt : lastStageUpdate;
      return lastActivity <= stuckSince;
    });
  }

  async claimPendingRun(id: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || run.status !== "PENDING") {
      return false;
    }

    // Atomically update status to RUNNING
    const updated: WorkflowRunRecord = {
      ...run,
      status: "RUNNING",
      startedAt: this.now(),
      updatedAt: this.now(),
      version: run.version + 1,
    };
    this.runs.set(id, updated);
    return true;
  }

  async claimNextPendingRun(
    options?: { now?: Date; serves?: readonly ServedDefinition[] },
    attempt = 0,
  ): Promise<WorkflowRunRecord | null> {
    if (attempt >= MAX_CLAIM_ATTEMPTS) {
      return null;
    }

    const serves = options?.serves;
    // A pinned run is only claimed by a host that reports serving that
    // (workflowId, version) pair. A run with a null version predates
    // versioning and is claimable by any host that *has* the workflow —
    // not by every host: one whose registry has never heard of it would
    // adopt the run and immediately fail it with WORKFLOW_NOT_FOUND.
    const canServe = (run: WorkflowRunRecord): boolean => {
      if (serves === undefined) return true;
      if (run.definitionVersion === null) {
        return serves.some((s) => s.workflowId === run.workflowId);
      }
      return serves.some(
        (s) =>
          s.workflowId === run.workflowId &&
          s.version === run.definitionVersion,
      );
    };

    // Find all pending runs
    const pendingRuns = Array.from(this.runs.values())
      .filter((run) => run.status === "PENDING" && canServe(run))
      // Sort by priority (highest first), then by createdAt (oldest first - FIFO)
      .sort((a, b) => {
        if (a.priority !== b.priority) {
          return b.priority - a.priority; // Higher priority first
        }
        return a.createdAt.getTime() - b.createdAt.getTime(); // Oldest first
      });

    if (pendingRuns.length === 0) {
      return null;
    }

    // Get the first one and atomically claim it
    const runToClaim = pendingRuns[0];

    // Double-check it's still pending (simulates FOR UPDATE SKIP LOCKED behavior)
    const currentRun = this.runs.get(runToClaim.id);
    if (!currentRun || currentRun.status !== "PENDING") {
      // Another worker claimed it between our query and now
      // In real FOR UPDATE SKIP LOCKED, this row would be skipped
      // Try the next one recursively (bounded to avoid unbounded
      // recursion under heavy contention)
      return this.claimNextPendingRun(options, attempt + 1);
    }

    // Atomically update status to RUNNING
    const claimed: WorkflowRunRecord = {
      ...currentRun,
      status: "RUNNING",
      startedAt: this.now(),
      updatedAt: this.now(),
      version: currentRun.version + 1,
    };
    this.runs.set(claimed.id, claimed);

    return { ...claimed };
  }

  // ============================================================================
  // WorkflowStage Operations
  // ============================================================================

  async createStage(data: CreateStageInput): Promise<WorkflowStageRecord> {
    const now = this.now();
    const id = randomUUID();
    const record: WorkflowStageRecord = {
      id,
      createdAt: now,
      updatedAt: now,
      version: 1,
      workflowRunId: data.workflowRunId,
      stageId: data.stageId,
      stageName: data.stageName,
      stageNumber: data.stageNumber,
      executionGroup: data.executionGroup,
      attempt: data.attempt ?? 0,
      status: data.status ?? "PENDING",
      startedAt: data.startedAt ?? null,
      completedAt: null,
      duration: null,
      inputData: data.inputData ?? null,
      outputData: null,
      config: data.config ?? null,
      suspendedState: null,
      resumeData: null,
      nextPollAt: null,
      pollInterval: null,
      maxWaitUntil: null,
      metrics: null,
      embeddingInfo: null,
      errorMessage: null,
    };

    this.stages.set(id, record);
    // Also index by composite key for lookups
    this.stages.set(this.stageKey(data.workflowRunId, data.stageId), record);
    return { ...record };
  }

  async upsertStage(data: UpsertStageInput): Promise<WorkflowStageRecord> {
    const key = this.stageKey(data.workflowRunId, data.stageId);
    const existing = this.stages.get(key);

    if (existing) {
      const updated: WorkflowStageRecord = {
        ...mergeDefined(existing, data.update),
        updatedAt: this.now(),
        version: existing.version + 1,
      };
      this.stages.set(existing.id, updated);
      this.stages.set(key, updated);
      return { ...updated };
    } else {
      return this.createStage(data.create);
    }
  }

  async updateStage(id: string, data: UpdateStageInput): Promise<void> {
    const stage = this.stages.get(id);
    // A fenced write to a deleted row is stale, as on the Prisma adapter.
    if (!stage && data.expectedVersion !== undefined) {
      throw new StaleVersionError(
        "WorkflowStage",
        id,
        data.expectedVersion,
        -1,
      );
    }
    if (!stage) {
      throw new Error(`WorkflowStage not found: ${id}`);
    }

    if (
      data.expectedVersion !== undefined &&
      stage.version !== data.expectedVersion
    ) {
      throw new StaleVersionError(
        "WorkflowStage",
        id,
        data.expectedVersion,
        stage.version,
      );
    }

    const { expectedVersion: _, ...rest } = data;
    const updated: WorkflowStageRecord = {
      ...mergeDefined(stage, rest),
      updatedAt: this.now(),
      version: stage.version + 1,
    };
    this.stages.set(id, updated);
    this.stages.set(this.stageKey(stage.workflowRunId, stage.stageId), updated);
  }

  async updateStageByRunAndStageId(
    workflowRunId: string,
    stageId: string,
    data: UpdateStageInput,
  ): Promise<void> {
    const key = this.stageKey(workflowRunId, stageId);
    const stage = this.stages.get(key);
    if (!stage) {
      throw new Error(`WorkflowStage not found: ${workflowRunId}/${stageId}`);
    }

    if (
      data.expectedVersion !== undefined &&
      stage.version !== data.expectedVersion
    ) {
      throw new StaleVersionError(
        "WorkflowStage",
        `${workflowRunId}/${stageId}`,
        data.expectedVersion,
        stage.version,
      );
    }

    const { expectedVersion: _, ...rest } = data;
    const updated: WorkflowStageRecord = {
      ...mergeDefined(stage, rest),
      updatedAt: this.now(),
      version: stage.version + 1,
    };
    this.stages.set(stage.id, updated);
    this.stages.set(key, updated);
  }

  async getStage(
    runId: string,
    stageId: string,
  ): Promise<WorkflowStageRecord | null> {
    const key = this.stageKey(runId, stageId);
    const stage = this.stages.get(key);
    return stage ? { ...stage } : null;
  }

  async getStageById(id: string): Promise<WorkflowStageRecord | null> {
    const stage = this.stages.get(id);
    return stage ? { ...stage } : null;
  }

  async getStagesByRun(
    runId: string,
    options?: { status?: Status; orderBy?: "asc" | "desc" },
  ): Promise<WorkflowStageRecord[]> {
    // Use a Set to track seen IDs and avoid duplicates from composite keys
    const seenIds = new Set<string>();
    let stages = Array.from(this.stages.values()).filter((s) => {
      if (s.workflowRunId !== runId) return false;
      if (seenIds.has(s.id)) return false;
      seenIds.add(s.id);
      return true;
    });

    if (options?.status) {
      stages = stages.filter((s) => s.status === options.status);
    }

    // Sort by executionGroup (actual execution/dependency order), with
    // stageNumber (definition order) as a deterministic tiebreaker for
    // stages that share an execution group (parallel stages).
    stages.sort((a, b) => {
      const diff =
        a.executionGroup - b.executionGroup || a.stageNumber - b.stageNumber;
      return options?.orderBy === "desc" ? -diff : diff;
    });

    return stages.map((s) => ({ ...s }));
  }

  async getSuspendedStages(
    beforeDate: Date,
    options?: {
      limit?: number;
      serves?: readonly ServedDefinition[];
      includeSettlements?: boolean;
    },
  ): Promise<WorkflowStageRecord[]> {
    const serves = options?.serves;
    // Same predicate `claimNextPendingRun` applies, read through the
    // stage's run: a pinned run needs an exact (workflowId, version)
    // match, an unpinned one needs only the workflow.
    const runServed = (workflowRunId: string): boolean => {
      if (serves === undefined) return true;
      const run = this.runs.get(workflowRunId);
      if (!run) return false;
      if (run.definitionVersion === null) {
        return serves.some((s) => s.workflowId === run.workflowId);
      }
      return serves.some(
        (s) =>
          s.workflowId === run.workflowId &&
          s.version === run.definitionVersion,
      );
    };
    const seenIds = new Set<string>();
    const ready = Array.from(this.stages.values())
      .filter((s) => {
        if (seenIds.has(s.id)) return false;
        seenIds.add(s.id);
        return (
          (s.status === "SUSPENDED" ||
            (options?.includeSettlements &&
              (s.status === "COMPLETED" || s.status === "FAILED"))) &&
          s.nextPollAt !== null &&
          s.nextPollAt <= beforeDate &&
          runServed(s.workflowRunId)
        );
      })
      // Oldest deadline first, matching the Prisma adapter, so the cap
      // takes the stages that have been waiting longest.
      .sort(
        (a, b) =>
          (a.nextPollAt?.getTime() ?? 0) - (b.nextPollAt?.getTime() ?? 0),
      )
      .map((s) => ({ ...s }));
    return options?.limit !== undefined ? ready.slice(0, options.limit) : ready;
  }

  async getFirstSuspendedStageReadyToResume(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stages = await this.getStagesByRun(runId, { status: "SUSPENDED" });
    // "Ready to resume" means the orchestrator has explicitly cleared
    // nextPollAt (see stage-poll-suspended.ts), not merely that a poll
    // deadline has passed -- matches PrismaWorkflowPersistence.
    const ready = stages.find((s) => s.nextPollAt === null);
    return ready ?? null;
  }

  async getFirstFailedStage(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stages = await this.getStagesByRun(runId, { status: "FAILED" });
    return stages[0] ?? null;
  }

  async getLastCompletedStage(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stages = await this.getStagesByRun(runId, {
      status: "COMPLETED",
      orderBy: "desc",
    });
    return stages[0] ?? null;
  }

  async getLastCompletedStageBefore(
    runId: string,
    executionGroup: number,
  ): Promise<WorkflowStageRecord | null> {
    const stages = await this.getStagesByRun(runId, {
      status: "COMPLETED",
      orderBy: "desc",
    });
    const before = stages.filter((s) => s.executionGroup < executionGroup);
    return before[0] ?? null;
  }

  async deleteStage(id: string): Promise<void> {
    const stage = this.stages.get(id);
    if (stage) {
      this.stages.delete(id);
      this.stages.delete(this.stageKey(stage.workflowRunId, stage.stageId));
      // Mirror Prisma `onDelete: SetNull` on WorkflowAnnotation.workflowStage:
      // surviving annotations keep their data but lose the FK to the
      // deleted stage record. Their `attempt` value already captured at
      // write time still disambiguates them from new attempts.
      for (const annotation of this.annotations) {
        if (annotation.workflowStageRecordId === id) {
          annotation.workflowStageRecordId = null;
        }
      }
    }
  }

  // ============================================================================
  // WorkflowLog Operations
  // ============================================================================

  async createLog(data: CreateLogInput): Promise<void> {
    const record: WorkflowLogRecord = {
      id: randomUUID(),
      createdAt: this.now(),
      workflowRunId: data.workflowRunId ?? null,
      workflowStageId: data.workflowStageId ?? null,
      level: data.level,
      message: data.message,
      metadata: data.metadata ?? null,
    };
    this.logs.set(record.id, record);
  }

  // ============================================================================
  // Outbox Operations
  // ============================================================================

  async appendOutboxEvents(events: CreateOutboxEventInput[]): Promise<void> {
    for (const event of events) {
      const currentSeq = this.outboxSequences.get(event.workflowRunId) ?? 0;
      const nextSeq = currentSeq + 1;
      this.outboxSequences.set(event.workflowRunId, nextSeq);

      const record: OutboxRecord = {
        id: randomUUID(),
        workflowRunId: event.workflowRunId,
        sequence: nextSeq,
        eventType: event.eventType,
        payload: event.payload,
        causationId: event.causationId,
        occurredAt: event.occurredAt,
        publishedAt: null,
        retryCount: 0,
        dlqAt: null,
      };
      this.outbox.push(record);
    }
  }

  async getUnpublishedOutboxEvents(limit?: number): Promise<OutboxRecord[]> {
    const effectiveLimit = limit ?? 100;
    return this.outbox
      .filter((r) => r.publishedAt === null && r.dlqAt === null)
      .sort((a, b) => {
        const runCmp = a.workflowRunId.localeCompare(b.workflowRunId);
        if (runCmp !== 0) return runCmp;
        return a.sequence - b.sequence;
      })
      .slice(0, effectiveLimit)
      .map((r) => ({ ...r }));
  }

  async claimOutboxDelivery(
    limit: number,
    claim: string,
    now: Date,
    excludedRunIds: readonly string[],
    signal?: Pick<AbortSignal, "aborted">,
  ): Promise<OutboxRecord[]> {
    if (limit <= 0 || signal?.aborted) return [];
    const excluded = new Set(excludedRunIds);
    const blocked = new Set<string>();
    const live = new Map<string, OutboxRecord[]>();
    const deadline = now.toISOString();
    for (const row of this.outbox) {
      if (row.publishedAt !== null || row.dlqAt !== null) continue;
      if (excluded.has(row.workflowRunId)) continue;
      const lease = this.outboxClaims.get(row.id);
      if (lease && lease.slice(0, 24) > deadline)
        blocked.add(row.workflowRunId);
      const events = live.get(row.workflowRunId) ?? [];
      events.push(row);
      live.set(row.workflowRunId, events);
    }
    const runs = [...live.keys()].sort();
    const after = this.lastOutboxRun;
    const split =
      after === undefined ? 0 : runs.findIndex((run) => run > after);
    const ordered =
      split > 0 ? runs.slice(split).concat(runs.slice(0, split)) : runs;
    // One head per available run, then each claimed run takes its next live
    // events up to an equal share of the page, as the SQL claim does.
    const heads = ordered.filter((run) => !blocked.has(run)).slice(0, limit);
    const share = Math.floor(limit / Math.max(heads.length, 1));
    const result: OutboxRecord[] = [];
    for (const run of heads) {
      const events = live
        .get(run)!
        .sort((a, b) => a.sequence - b.sequence)
        .slice(0, share);
      for (const row of events) {
        this.outboxClaims.set(row.id, claim);
        result.push({ ...row });
      }
      this.lastOutboxRun = run;
    }
    return result;
  }

  async isOutboxDeliveryClaimActive(
    id: string,
    claim: string,
    now: Date,
  ): Promise<boolean> {
    const row = this.outbox.find((event) => event.id === id);
    return (
      !!row &&
      row.publishedAt === null &&
      row.dlqAt === null &&
      this.outboxClaims.get(id) === claim &&
      claim.slice(0, 24) > now.toISOString()
    );
  }

  async completeOutboxDeliveries(
    ids: readonly string[],
    claim: string,
    now: Date,
  ): Promise<number> {
    let published = 0;
    for (const id of ids)
      if (await this.completeOutboxDelivery(id, claim, now)) published++;
    return published;
  }

  async completeOutboxDelivery(
    id: string,
    claim: string,
    now: Date,
  ): Promise<boolean> {
    const row = this.outbox.find((event) => event.id === id);
    if (
      !row ||
      row.publishedAt !== null ||
      row.dlqAt !== null ||
      this.outboxClaims.get(id) !== claim
    )
      return false;
    row.publishedAt = now;
    this.outboxClaims.delete(id);
    return true;
  }

  async failOutboxDelivery(
    id: string,
    claim: string,
    maxRetries: number,
    now: Date,
  ): Promise<"retry" | "dead-lettered" | "lost"> {
    const row = this.outbox.find((event) => event.id === id);
    if (
      !row ||
      row.publishedAt !== null ||
      row.dlqAt !== null ||
      this.outboxClaims.get(id) !== claim
    )
      return "lost";
    row.retryCount++;
    // Release this claim's later events of the run for the next flush.
    for (const [other, owner] of this.outboxClaims) {
      const event = this.outbox.find((e) => e.id === other);
      if (owner === claim && event?.workflowRunId === row.workflowRunId)
        this.outboxClaims.delete(other);
    }
    if (row.retryCount >= maxRetries) {
      row.dlqAt = now;
      return "dead-lettered";
    }
    return "retry";
  }

  async markOutboxEventsPublished(ids: string[]): Promise<void> {
    const idSet = new Set(ids);
    for (const record of this.outbox) {
      if (idSet.has(record.id)) {
        record.publishedAt = this.now();
      }
    }
  }

  async incrementOutboxRetryCount(id: string): Promise<number> {
    const record = this.outbox.find((r) => r.id === id);
    if (!record) throw new Error(`Outbox event not found: ${id}`);
    record.retryCount++;
    return record.retryCount;
  }

  async moveOutboxEventToDLQ(id: string): Promise<void> {
    const record = this.outbox.find((r) => r.id === id);
    if (!record) throw new Error(`Outbox event not found: ${id}`);
    record.dlqAt = this.now();
    // One write: a dead letter never keeps the flush's claim stamp.
    record.publishedAt = null;
    this.outboxClaims.delete(id);
  }

  async replayDLQEvents(maxEvents: number): Promise<number> {
    const dlqEvents = this.outbox
      .filter((r) => r.dlqAt !== null)
      .slice(0, maxEvents);
    for (const record of dlqEvents) {
      record.dlqAt = null;
      record.retryCount = 0;
      record.publishedAt = null;
      this.outboxClaims.delete(record.id);
    }
    return dlqEvents.length;
  }

  // ============================================================================
  // Idempotency Operations
  // ============================================================================

  async acquireIdempotencyKey(
    key: string,
    commandType: string,
    options?: {
      now?: Date;
      staleInProgressAfterMs?: number;
      canReplay?: (result: unknown) => boolean;
    },
  ): Promise<
    | { status: "acquired" }
    | { status: "replay"; result: unknown }
    | { status: "in_progress" }
  > {
    const compositeKey = this.idempotencyCompositeKey(commandType, key);
    const record = this.idempotencyKeys.get(compositeKey);
    if (record) {
      if (options?.canReplay?.(record.result) !== false) {
        return { status: "replay", result: record.result };
      }
      this.idempotencyKeys.delete(compositeKey);
    }
    const inProgressSince = this.idempotencyInProgress.get(compositeKey);
    if (inProgressSince) {
      const staleAfterMs = options?.staleInProgressAfterMs;
      const now = options?.now ?? this.now();
      if (
        staleAfterMs !== undefined &&
        now.getTime() - inProgressSince.getTime() >= staleAfterMs
      ) {
        // Reclaim the stale in-progress key (single-threaded JS: this
        // Map write is atomic with respect to other dispatch calls).
        this.idempotencyInProgress.set(compositeKey, now);
        return { status: "acquired" };
      }
      return { status: "in_progress" };
    }
    this.idempotencyInProgress.set(compositeKey, options?.now ?? this.now());
    return { status: "acquired" };
  }

  async completeIdempotencyKey(
    key: string,
    commandType: string,
    result: unknown,
    workflowRunId: string | null,
  ): Promise<void> {
    const compositeKey = this.idempotencyCompositeKey(commandType, key);
    this.idempotencyInProgress.delete(compositeKey);
    this.idempotencyKeys.set(compositeKey, {
      key,
      commandType,
      result,
      workflowRunId,
      createdAt: this.now(),
    });
  }

  async releaseIdempotencyKey(key: string, commandType: string): Promise<void> {
    const compositeKey = this.idempotencyCompositeKey(commandType, key);
    this.idempotencyInProgress.delete(compositeKey);
    this.idempotencyKeys.delete(compositeKey);
  }

  // ============================================================================
  // WorkflowArtifact Operations
  // ============================================================================

  async saveArtifact(data: SaveArtifactInput): Promise<void> {
    const now = this.now();
    const key = this.artifactKey(data.workflowRunId, data.key);
    const existing = this.artifacts.get(key);

    const record: WorkflowArtifactRecord = {
      id: existing?.id ?? randomUUID(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      workflowRunId: data.workflowRunId,
      workflowStageId: data.workflowStageId ?? null,
      key: data.key,
      type: data.type,
      data: data.data,
      size: data.size,
      metadata: data.metadata ?? null,
    };
    this.artifacts.set(key, record);
  }

  async loadArtifact(runId: string, key: string): Promise<unknown> {
    const artifact = this.artifacts.get(this.artifactKey(runId, key));
    return artifact?.data;
  }

  async hasArtifact(runId: string, key: string): Promise<boolean> {
    return this.artifacts.has(this.artifactKey(runId, key));
  }

  async deleteArtifact(runId: string, key: string): Promise<void> {
    this.artifacts.delete(this.artifactKey(runId, key));
  }

  async listArtifacts(runId: string): Promise<WorkflowArtifactRecord[]> {
    return Array.from(this.artifacts.values())
      .filter((a) => a.workflowRunId === runId)
      .map((a) => ({ ...a }));
  }

  async getStageIdForArtifact(
    runId: string,
    stageId: string,
  ): Promise<string | null> {
    const stage = await this.getStage(runId, stageId);
    return stage?.id ?? null;
  }

  // ============================================================================
  // WorkflowAnnotation Operations
  // ============================================================================

  async appendAnnotations(inputs: CreateAnnotationInput[]): Promise<void> {
    for (const input of inputs) {
      // Honor the (workflowRunId, key, idempotencyKey) unique constraint.
      if (input.idempotencyKey !== null && input.idempotencyKey !== undefined) {
        const exists = this.annotations.some(
          (a) =>
            a.workflowRunId === input.workflowRunId &&
            a.key === input.key &&
            a.idempotencyKey === input.idempotencyKey,
        );
        if (exists) continue;
      }

      const record: WorkflowAnnotationRecord = {
        id: randomUUID(),
        createdAt: this.now(),
        workflowRunId: input.workflowRunId,
        workflowStageRecordId: input.workflowStageRecordId ?? null,
        attempt: input.attempt ?? 0,
        scope: input.scope,
        scopeId: input.scopeId ?? null,
        actorKind: input.actor?.kind ?? null,
        actorId: input.actor?.id ?? null,
        actorVersion: input.actor?.version ?? null,
        key: input.key,
        value: input.value,
        payload: input.payload ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      };
      this.annotations.push(record);
      this.annotationSequence.set(record.id, this.nextAnnotationSequence++);
    }
  }

  async listAnnotations(
    workflowRunId: string,
    filters: AnnotationFilters = {},
  ): Promise<WorkflowAnnotationRecord[]> {
    let rows = this.annotations.filter(
      (a) => a.workflowRunId === workflowRunId,
    );

    if (filters.key !== undefined) {
      rows = rows.filter((a) => a.key === filters.key);
    } else if (filters.keyPrefix !== undefined) {
      const prefix = filters.keyPrefix;
      rows = rows.filter((a) => a.key.startsWith(prefix));
    }

    if (filters.scope !== undefined) {
      rows = rows.filter((a) => a.scope === filters.scope);
    }
    if (filters.scopeId !== undefined) {
      rows = rows.filter((a) => a.scopeId === filters.scopeId);
    }
    if (filters.actorId !== undefined) {
      rows = rows.filter((a) => a.actorId === filters.actorId);
    }
    if (filters.actorKind !== undefined) {
      rows = rows.filter((a) => a.actorKind === filters.actorKind);
    }
    if (filters.attempt !== undefined) {
      rows = rows.filter((a) => a.attempt === filters.attempt);
    }
    if (filters.since !== undefined) {
      const since = filters.since;
      rows = rows.filter((a) => a.createdAt >= since);
    }
    if (filters.until !== undefined) {
      const until = filters.until;
      rows = rows.filter((a) => a.createdAt <= until);
    }

    // Sort by createdAt, then by insertion sequence -- explicit tiebreak
    // for annotations that share a createdAt (e.g. one batched
    // appendAnnotations call), since unlike the Prisma adapter's
    // roughly-chronological CUIDs, this fake's random-UUID `id` carries
    // no ordering information to fall back on.
    rows.sort((a, b) => {
      const cmp = a.createdAt.getTime() - b.createdAt.getTime();
      if (cmp !== 0) return cmp;
      const seqA = this.annotationSequence.get(a.id) ?? 0;
      const seqB = this.annotationSequence.get(b.id) ?? 0;
      return seqA - seqB;
    });

    const limit = filters.limit ?? 1000;
    return rows.slice(0, limit).map((a) => ({ ...a }));
  }

  // ============================================================================
  // Stage Output Convenience Method
  // ============================================================================

  async saveStageOutput(
    runId: string,
    workflowType: string,
    stageId: string,
    output: unknown,
  ): Promise<string> {
    const key = `workflow-v2/${workflowType}/${runId}/${stageId}/output.json`;
    const stageDbId = await this.getStageIdForArtifact(runId, stageId);

    await this.saveArtifact({
      workflowRunId: runId,
      workflowStageId: stageDbId ?? undefined,
      key,
      type: "STAGE_OUTPUT",
      data: output,
      size: JSON.stringify(output).length,
    });

    return key;
  }

  // ============================================================================
  // WorkflowDefinition Operations
  // ============================================================================

  supportsDefinitionVersioning(): boolean {
    return true;
  }

  async insertDefinitionIfAbsent(
    input: CreateDefinitionInput,
  ): Promise<WorkflowDefinitionRecord | null> {
    const key = `${input.workflowId}\u0000${input.version}`;
    const existing = this.definitions.get(key);
    if (existing) return { ...existing };
    const record: WorkflowDefinitionRecord = {
      workflowId: input.workflowId,
      version: input.version,
      createdAt: this.now(),
      snapshot: input.snapshot,
      structureHash: input.structureHash,
    };
    this.definitions.set(key, record);
    return { ...record };
  }

  async getDefinition(
    workflowId: string,
    version: string,
  ): Promise<WorkflowDefinitionRecord | null> {
    const record = this.definitions.get(`${workflowId}\u0000${version}`);
    return record ? { ...record } : null;
  }

  async countRunsByDefinitionVersion(
    filter?: DefinitionVersionCountFilter,
  ): Promise<DefinitionVersionCount[]> {
    const buckets = new Map<string, DefinitionVersionCount>();
    for (const run of this.runs.values()) {
      if (filter?.workflowId && run.workflowId !== filter.workflowId) continue;
      if (
        filter?.definitionVersion !== undefined &&
        run.definitionVersion !== filter.definitionVersion
      ) {
        continue;
      }
      if (
        filter?.status &&
        filter.status.length > 0 &&
        !filter.status.includes(run.status)
      ) {
        continue;
      }
      const key = `${run.workflowId}\u0000${run.definitionVersion ?? ""}\u0000${
        run.status
      }`;
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.count += 1;
        if (
          bucket.oldestCreatedAt === null ||
          run.createdAt < bucket.oldestCreatedAt
        ) {
          bucket.oldestCreatedAt = run.createdAt;
        }
      } else {
        buckets.set(key, {
          workflowId: run.workflowId,
          definitionVersion: run.definitionVersion,
          status: run.status,
          count: 1,
          oldestCreatedAt: run.createdAt,
        });
      }
    }
    return Array.from(buckets.values());
  }

  async getActiveWorkStats(now: Date): Promise<ActiveWorkStats> {
    const runs = emptyActiveStatusCounts();
    let oldestPendingCreatedAt: Date | null = null;
    for (const run of this.runs.values()) {
      if (!isActiveStatus(run.status)) continue;
      runs[run.status]++;
      if (
        run.status === "PENDING" &&
        (oldestPendingCreatedAt === null ||
          run.createdAt < oldestPendingCreatedAt)
      ) {
        oldestPendingCreatedAt = run.createdAt;
      }
    }

    const stages = emptyActiveStatusCounts();
    let suspendedDue = 0;
    let oldestSuspendedDueAt: Date | null = null;
    for (const stage of this.uniqueStages()) {
      if (!isActiveStatus(stage.status)) continue;
      stages[stage.status]++;
      if (
        stage.status === "SUSPENDED" &&
        stage.nextPollAt !== null &&
        stage.nextPollAt <= now
      ) {
        suspendedDue++;
        if (
          oldestSuspendedDueAt === null ||
          stage.nextPollAt < oldestSuspendedDueAt
        ) {
          oldestSuspendedDueAt = stage.nextPollAt;
        }
      }
    }

    let unpublished = 0;
    let deadLettered = 0;
    let oldestUnpublishedAt: Date | null = null;
    for (const event of this.outbox) {
      if (event.dlqAt !== null) {
        deadLettered++;
      } else if (event.publishedAt === null) {
        unpublished++;
        if (
          oldestUnpublishedAt === null ||
          event.occurredAt < oldestUnpublishedAt
        ) {
          oldestUnpublishedAt = event.occurredAt;
        }
      }
    }

    return {
      runs: { byStatus: runs, oldestPendingCreatedAt },
      stages: { byStatus: stages, suspendedDue, oldestSuspendedDueAt },
      outbox: { unpublished, oldestUnpublishedAt, deadLettered },
    };
  }

  // ============================================================================
  // Test Helpers
  // ============================================================================

  /**
   * Clear all data - useful between tests
   */
  clear(): void {
    this.runs.clear();
    this.definitions.clear();
    this.stages.clear();
    this.logs.clear();
    this.artifacts.clear();
    this.annotations = [];
    this.annotationSequence.clear();
    this.nextAnnotationSequence = 0;
    this.outbox = [];
    this.outboxClaims.clear();
    this.lastOutboxRun = undefined;
    this.idempotencyKeys.clear();
    this.idempotencyInProgress.clear();
    this.outboxSequences.clear();
  }

  /**
   * Get all runs for inspection
   */
  getAllRuns(): WorkflowRunRecord[] {
    return Array.from(this.runs.values()).map((r) => ({ ...r }));
  }

  /**
   * Get all stages for inspection
   */
  getAllStages(): WorkflowStageRecord[] {
    return this.uniqueStages().map((s) => ({ ...s }));
  }

  /**
   * Get all logs for inspection
   */
  getAllLogs(): WorkflowLogRecord[] {
    return Array.from(this.logs.values()).map((l) => ({ ...l }));
  }

  /**
   * Get all artifacts for inspection
   */
  getAllArtifacts(): WorkflowArtifactRecord[] {
    return Array.from(this.artifacts.values()).map((a) => ({ ...a }));
  }

  /**
   * Get all annotations for inspection
   */
  getAllAnnotations(): WorkflowAnnotationRecord[] {
    return this.annotations.map((a) => ({ ...a }));
  }
}
