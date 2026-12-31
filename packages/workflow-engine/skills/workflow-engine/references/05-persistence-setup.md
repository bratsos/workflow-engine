# Persistence Setup

Complete guide for setting up workflow persistence with Prisma 6, 7 or 8.

## Pick the path per Prisma major first

Read the project's `package.json` (and `prisma.config.ts`) before writing any setup code. The engine's Prisma adapters are one codebase, but the way you create the tables and construct the client differs per major:

| The project has | Major | Schema | Client you pass to the `createPrisma*` factories |
|---|---|---|---|
| `@prisma/client` 7 + `@prisma/adapter-pg` (default PostgreSQL path) | 7 | `prisma/schema.prisma` from the package, URL in `prisma.config.ts` | `new PrismaClient({ adapter: new PrismaPg({ connectionString }) })` |
| `@prisma/client` 7 + `@prisma/adapter-better-sqlite3` | 7 | SQLite-converted `prisma/schema.prisma`, URL in `prisma.config.ts` | `new PrismaClient({ adapter: new PrismaBetterSqlite3({ url }) })` |
| `@prisma/client` 6 | 6 | PostgreSQL: `prisma/schema.prisma`; SQLite: converted schema plus datasource URL | PostgreSQL: `new PrismaClient()`; SQLite: `new PrismaClient({ datasourceUrl })` with `connection_limit=1` |
| `@prisma/orm-postgres` and `prisma` 8, a `contract.prisma`, no `@prisma/client` | 8 | `render-contract.mjs postgres` for 8.0.1, `prisma/contract.prisma` for the pinned RC | `fromPrisma8(db)` ([Prisma 8](#prisma-8)) |
| `@prisma/orm-sqlite` and `prisma` 8, a SQLite `contract.prisma`, no `@prisma/client` | 8 | `render-contract.mjs sqlite` for 8.0.1, `prisma/contract-sqlite.prisma` for the pinned RC | `fromPrisma8(db)` with `{ databaseType: "sqlite" }` |

- If the project has none yet: use **Prisma 7**.
- **The standard CI suite pins Prisma 8 release candidates.** For the same setup, use `prisma@8.0.0-rc.29` with `@prisma/orm-postgres@8.0.0-rc.21` or `@prisma/orm-sqlite@8.0.0-rc.21`. The PostgreSQL target needs Node 22.18+/24.11+/26+, TypeScript 5.9+ and PostgreSQL 15+; see the Prisma 8 SQLite section for that target's tested Node floor.
- **SQLite works on Prisma 6, 7 and 8.** On Prisma 8, `fromPrisma8(db)` reads `contract.target`; pass `{ databaseType: "sqlite" }` to SQLite-aware adapters, without passing a second argument to `fromPrisma8`.
- **Prisma 6/7 SQLite uses a converted copy of the complete shipped schema.** Use the clean-room converter and exact installs in the [Prisma Setup guide](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#2-sqlite-setup-prisma-6-7-and-8): Prisma 6.19.3 uses the native client with `connection_limit=1`; Prisma 7.10.1 uses `@prisma/adapter-better-sqlite3`.
- `npx prisma` without a local `prisma` dependency runs Prisma 8. In a 6 or 7 project, make sure `prisma` is a local dependency before running any `npx prisma` command.
- Prisma 8 has no `generate`, `migrate dev` or `db push`; do not suggest them there.

For query indexes and plan verification, see [Database performance](17-database-performance.md#query-indexes).

## ⚠️ Pre-Setup Checklist

Before creating persistence instances, verify your Prisma schema:

- [ ] `WorkflowRun` model exists with `duration` field (not `durationMs`) and a `version` field for optimistic concurrency
- [ ] `WorkflowStage` model exists with `duration` field (not `durationMs`), `version`, and `attempt` fields
- [ ] `AICall` includes the cost, attribution, expiry and batch fields, plus the unique `(batchId, requestId)` key
- [ ] `WorkflowLog` model exists (required for `ctx.log()`)
- [ ] `WorkflowArtifact` model exists for the Prisma artifact delegate. The kernel writes stage outputs through BlobStore
- [ ] `WorkflowAnnotation` model exists (required for `kernel.annotations` / `ctx.annotate()`)
- [ ] `WorkflowStep` model exists (required by `createPrismaStepLedger` / `ctx.step.*`)
- [ ] `WorkflowDefinition` model exists, and `WorkflowRun` carries `definitionVersion` / `redriveCount` (optional: the adapter runs without definition versioning when they are absent)
- [ ] `WorkflowBlob` model exists (only when using `createPrismaBlobStore`)
- [ ] `JobQueue` model exists (required for job processing) with `@@unique([workflowRunId, stageId])`
- [ ] `OutboxEvent` model exists (required for the transactional outbox / `outbox.flush`)
- [ ] `IdempotencyKey` model exists (required for command idempotency keys)
- [ ] `Status` has all values: PENDING, RUNNING, SUSPENDED, COMPLETED, FAILED, CANCELLED, SKIPPED. PostgreSQL uses a native enum; Prisma 8 SQLite uses text.
- [ ] Table names use `@@map` (e.g., `@@map("workflow_runs")`)
- [ ] Run `prisma db push` or `prisma migrate dev` after schema changes (Prisma 8: `prisma contract emit`, then `prisma db init` / `db update`, then re-apply `mixed-order-indexes.sql` only if the pinned PostgreSQL RC recreated one of the six descending indexes; see [Prisma 8](#prisma-8))

**Common Errors:**
| Error | Cause | Fix |
|-------|-------|-----|
| `Cannot read properties of undefined (reading 'create')` | Missing `WorkflowLog` model | Add `WorkflowLog` to schema |
| `Cannot read properties of undefined (reading 'upsert')` | Missing `WorkflowArtifact` model | Add `WorkflowArtifact` to schema |
| `Unknown argument 'duration'. Did you mean 'durationMs'?` | Wrong field name | Rename `durationMs` to `duration` |
| `PrismaClient is not assignable to EnginePrismaClient` (a wall of them) | A required delegate is missing | Add the model, run `prisma generate` |
| `near "FOR": syntax error` | Using SQLite without `databaseType: "sqlite"` | Pass `{ databaseType: "sqlite" }` to factory functions |

## Interfaces Overview

The workflow engine uses five persistence ports:

| Interface | Purpose |
|-----------|---------|
| `WorkflowPersistence` / `PersistenceCore` | Workflow runs, stages, definitions, logs, annotations, outbox, idempotency keys |
| `JobQueue` (the kernel's `JobTransport` port) | Job scheduling and processing |
| `StepLedger` | Durable step rows (`ctx.step.*`) |
| `BlobStore` | Stage outputs, artifacts and spilled payloads |
| `AICallLogger` | AI call tracking and stats |

## WorkflowPersistence Interface

`PersistenceCore` and `WorkflowPersistence` are both exported from `@bratsos/workflow-engine` (and `@bratsos/workflow-engine/persistence`):

- **`PersistenceCore`** -- everything the kernel's handlers/helpers and the host packages actually call. The kernel's `Persistence` port (`@bratsos/workflow-engine/kernel`) derives from `PersistenceCore`, so the kernel's real requirement is visible directly in the type graph.
- **`WorkflowPersistence`** -- `PersistenceCore` plus a `withTransaction` whose callback receives the full `WorkflowPersistence` surface. Use the [BlobStore port](03-runtime-setup.md) for stage outputs and artifacts.

Implement `PersistenceCore` for a custom adapter and verify it with `persistenceConformanceSuite`.

### PersistenceCore (what the kernel actually calls)

```typescript
interface PersistenceCore {
  withTransaction<T>(fn: (tx: PersistenceCore) => Promise<T>): Promise<T>;

  // WorkflowRun operations
  createRun(data: CreateRunInput): Promise<WorkflowRunRecord>;
  updateRun(id: string, data: UpdateRunInput): Promise<void>;   // version increments on every call, regardless of expectedVersion
  getRun(id: string): Promise<WorkflowRunRecord | null>;
  getRunStatus(id: string): Promise<Status | null>;
  getStuckRuns(stuckSince: Date, options?: { skipWaiting?: boolean }): Promise<WorkflowRunRecord[]>;
  listRunsForPurge(cutoff: Date, statuses: readonly PurgeableRunStatus[], limit: number, options?: { includeStageRecordIds?: boolean }): Promise<PurgeableRun[]>;   // run.purge: terminal runs finished at or before cutoff, oldest first, with their stage record ids
  deleteRun(id: string, cutoff: Date, statuses: readonly PurgeableRunStatus[]): Promise<boolean>;   // run.purge: the run and what cascades from it (stages, logs, artifacts, annotations, and workflow_steps through the cascade; not outbox_events, which has no foreign key), in one atomic statement and only while the run still matches listRunsForPurge(cutoff, statuses); returns whether it deleted, so a missing id or a reopened run gives false
  claimNextPendingRun(options?: {
    now?: Date;                                                 // the kernel clock's time, written as startedAt/updatedAt
    serves?: readonly ServedDefinition[];                       // definition versions this build serves; omit to claim any run
  }): Promise<WorkflowRunRecord | null>;                        // atomic FOR UPDATE SKIP LOCKED claim

  // Optional. Preserve the same claim order and eligibility. Return undefined for single claims.
  claimPendingRuns?(limit: number, options: { now: Date; serves?: readonly ServedDefinition[] }): Promise<WorkflowRunRecord[] | undefined>;

  // Without definition tables return false / null / [] and ignore serves.
  // See 13-definition-versioning.md.
  supportsDefinitionVersioning(): boolean;
  ensureDefinitionVersioningDetected?(): Promise<boolean>;   // optional: confirm the answer against the live database once, without a statement that can fail inside a caller's transaction
  insertDefinitionIfAbsent(input: CreateDefinitionInput): Promise<WorkflowDefinitionRecord | null>;
  getDefinition(workflowId: string, version: string): Promise<WorkflowDefinitionRecord | null>;
  countRunsByDefinitionVersion(filter?: DefinitionVersionCountFilter): Promise<DefinitionVersionCount[]>;

  // Observability. Optional: without it `engine.stats` reports runs, stages and outbox as
  // `{ available: false }`. Counts ACTIVE rows only (PENDING/RUNNING/SUSPENDED, unpublished and
  // dead-lettered outbox events) from status-led indexes; uses active index ranges when PostgreSQL statistics are current. Returns
  // { runs: { byStatus, oldestPendingCreatedAt }, stages: { byStatus, suspendedDue, oldestSuspendedDueAt },
  //   outbox: { unpublished, oldestUnpublishedAt (by occurredAt), deadLettered } }.
  getActiveWorkStats?(now: Date): Promise<ActiveWorkStats>;

  // WorkflowStage operations
  insertPendingStages?(stages: readonly CreateStageInput[], mode: "create" | "upsert"): Promise<ReadonlySet<string>>;
  getCompletedStageOutputs?(runId: string): Promise<Pick<WorkflowStageRecord, "stageId" | "outputData">[]>;
  createStage(data: CreateStageInput): Promise<WorkflowStageRecord>;
  upsertStage(data: UpsertStageInput): Promise<WorkflowStageRecord>;
  updateStage(id: string, data: UpdateStageInput): Promise<void>;     // must throw StaleVersionError on expectedVersion mismatch: the poll claims stages with it
  getStage(runId: string, stageId: string): Promise<WorkflowStageRecord | null>;
  getStagesByRun(runId: string, options?: { status?: Status; orderBy?: "asc" | "desc" }): Promise<WorkflowStageRecord[]>;
  getSuspendedStages(beforeDate: Date, options?: {
    limit?: number;                                             // cap, oldest nextPollAt first -- the adapter owns the ordering and the cap
    serves?: readonly ServedDefinition[];                       // same filter as claimNextPendingRun, evaluated against the stage's run
    includeSettlements?: boolean;                               // also include COMPLETED/FAILED stages with a due nextPollAt
  }): Promise<WorkflowStageRecord[]>;                           // plain read of due stages; the poll claim happens in updateStage
  deleteStage(id: string): Promise<void>;

  // WorkflowLog operations
  createLog(data: CreateLogInput): Promise<void>;

  // WorkflowAnnotation operations
  appendAnnotations(inputs: CreateAnnotationInput[]): Promise<void>;
  listAnnotations(workflowRunId: string, filters?: AnnotationFilters): Promise<WorkflowAnnotationRecord[]>;

  // Outbox DLQ operations
  incrementOutboxRetryCount(id: string): Promise<number>;
  moveOutboxEventToDLQ(id: string): Promise<void>;  // clears the publication stamp and claim when moving to DLQ
  replayDLQEvents(maxEvents: number): Promise<number>;  // clears dlqAt, retryCount and any publishedAt

  // Outbox operations
  appendOutboxEvents(events: CreateOutboxEventInput[]): Promise<void>;
  getUnpublishedOutboxEvents(limit?: number): Promise<OutboxRecord[]>;
  claimOutboxDelivery(limit: number, claim: string, now: Date, excludedRunIds: readonly string[]): Promise<OutboxRecord[]>;
  isOutboxDeliveryClaimActive?(id: string, claim: string, now: Date): Promise<boolean>; // optional; the kernel never calls it
  completeOutboxDelivery(id: string, claim: string, now: Date): Promise<boolean>;
  failOutboxDelivery(id: string, claim: string, maxRetries: number, now: Date): Promise<"retry" | "dead-lettered" | "lost">; // also releases the run's other events under this claim
  // Optional batch form: one acknowledgement write for the events accepted together.
  completeOutboxDeliveries?(ids: readonly string[], claim: string, now: Date): Promise<number>;
  markOutboxEventsPublished(ids: string[]): Promise<void>;

  // Idempotency operations
  //
  // `options.staleInProgressAfterMs` lets a dispatch reclaim a key stuck
  // `in_progress` (e.g. a previous dispatcher crashed between committing
  // its transaction and calling `completeIdempotencyKey`) once it has
  // been in progress for at least that long, measured against
  // `options.now`. The kernel passes this automatically -- see
  // `KernelConfig.idempotencyStaleInProgressMs` (default 10 minutes).
  // `options.workflowRunId` stamps the key with the run it acts on, so
  // erasure removes it with that run.
  acquireIdempotencyKey(
    key: string,
    commandType: string,
    options?: {
      now?: Date;
      staleInProgressAfterMs?: number;
      workflowRunId?: string;
      canReplay?: (result: unknown) => boolean;
    },
  ): Promise<
    | { status: "acquired" }
    | { status: "replay"; result: unknown }
    | { status: "in_progress" }
  >;
  // `acquiredAt` is the `now` the key was acquired with: complete or delete
  // only the in-progress row created then. Completion never creates a row.
  completeIdempotencyKey(key: string, commandType: string, result: unknown, workflowRunId: string | null, acquiredAt?: Date): Promise<void>;
  releaseIdempotencyKey(key: string, commandType: string, acquiredAt?: Date): Promise<void>;
}
```

A version mismatch belongs to the worker that declined the job. The kernel releases its idempotency key because a host serving the pinned version can receive the same attempt. To recover a cached refusal, check `options.canReplay?.(result)` on a completed record. If it returns `false`, atomically replace the exact record you read with an in-progress acquisition. Only the winner returns `"acquired"`. Preserve normal replay when the predicate is absent or returns `true`.

### WorkflowPersistence (full contract)

```typescript
interface WorkflowPersistence extends PersistenceCore {
  // Redeclared (not merely inherited from PersistenceCore) so the callback
  // receives the full WorkflowPersistence surface.
  withTransaction<T>(fn: (tx: WorkflowPersistence) => Promise<T>): Promise<T>;
}
```

```typescript
interface DequeueResult {
  jobId: string;
  workflowRunId: string;
  workflowId: string;
  stageId: string;
  priority: number;
  attempt: number;
  maxAttempts: number;
  payload: Record<string, unknown>;
  startedAt: Date;   // this claim's attempt stamp; hand it back as the JobAckFence
}
```

## JobQueue Interface

`JobQueue` matches the kernel's `JobTransport` port. Pass all jobs for the
group to `enqueueParallel(jobs)` in one call. Use `enqueueParallel([job])`
for a single job. The built-in Prisma queue batches inserts and uses
`createManyAndReturn` where supported.

```typescript
interface JobQueue {
  /** Dotted `groupBy` path the fairness cap reads; null when fairness is off. Read by createSpillingJobTransport. */
  readonly fairnessGroupBy?: string | null;
  enqueueParallel(jobs: EnqueueJobInput[]): Promise<string[]>;
  deleteByRunAndStages(workflowRunId: string, stageIds: string[]): Promise<number>;
  /** `serves` narrows the claim to the definition versions this host presents. */
  dequeue(options?: { serves?: readonly ServedDefinition[] }): Promise<DequeueResult | null>;
  complete(jobId: string, fence?: JobAckFence): Promise<JobAckOutcome>;
  suspend(jobId: string, nextPollAt: Date, fence?: JobAckFence): Promise<JobAckOutcome>;
  fail(jobId: string, error: string, shouldRetry?: boolean, fence?: JobAckFence): Promise<JobAckOutcome>;
  /** Put a claimed job back PENDING without spending its attempt. Optional. */
  defer?(jobId: string, nextPollAt: Date, reason: string, fence?: JobAckFence): Promise<JobAckOutcome>;
  releaseStaleJobs(staleThresholdMs?: number): Promise<number>;
  expireRunawayJobs?(absoluteTimeoutMs: number): Promise<number>;
  expireExplicitDeadlines?(): Promise<number>;
  cancelByRun(workflowRunId: string, jobIds?: readonly string[]): Promise<number>;
  getJobsByWorkflowRun(workflowRunId: string, options?: JobReadOptions): Promise<JobRecord[]>;
  touchJob(jobId: string, leaseMs?: number, fence?: JobAckFence): Promise<void>;
  /** Optional: jobs per active status and the oldest PENDING `createdAt`, for `engine.stats` (active rows only, status-led index). Without it `jobs` is `{ available: false }`. */
  getJobStats?(): Promise<JobQueueStats>;
  /** Optional: take the host's workerId unless one was configured; return the id actually stamped. */
  adoptWorkerId?(workerId: string): string;
}

type JobAckOutcome = "acknowledged" | "superseded";
interface JobAckFence { startedAt: Date; attempt: number; }
```

`fail(jobId, error, true)` MUST put the job back in the queue (`PENDING`, with
backoff, keeping its attempt count): the kernel has already recorded the stage
as `PENDING` on that promise. A **decorator** around a transport must forward
the optional `fence` explicitly -- a delegation that drops the trailing
parameter still typechecks, and silently turns every fenced acknowledgement
back into an unconditional write. A fenced `complete`/`fail`/`suspend`/`defer` naming a
job row that no longer exists must return `"superseded"` rather than throw;
unfenced, it stays an error.

Forward `jobIds` through every `cancelByRun` wrapper. Limit the write to pending or suspended jobs in the run whose IDs appear in the list. An empty list matches nothing. Only an omitted list targets the whole run. Assign fresh IDs to replacements so a delayed cancellation cannot affect a redrive.

### One job row per stage per run

`job_queue` carries at most one row per `(workflowRunId, stageId)`, declared as
`@@unique([workflowRunId, stageId])` in the reference schema. Two rules keep it:

- **`enqueueParallel` is idempotent on that pair.** A custom implementation MUST
  replace any row already queued for a pair it is asked to enqueue, resetting
  `attempt`, `status`, `workerId`, `lockedAt`, `lastError` and `nextPollAt`. Both
  built-in queues do it by deleting the existing rows in the same transaction as
  the insert. Each replacement gets a new `id`. `run.redrive` and `run.reapStuck`'s
  PENDING-without-job recovery sweep both re-enqueue stages that still carry a
  terminal job row from a previous execution, so an implementation that inserts
  unconditionally either accumulates duplicates or fails against the unique.
- **`deleteByRunAndStages` retires rows outright.** `run.redrive` calls it for
  every stage record it deletes -- including the downstream stages it deletes
  without recreating, whose rows nothing would ever enqueue over.

Both are covered by `jobQueueConformanceSuite`, so a custom `JobQueue` gets the
same checks the built-in adapters do.

### Fenced acknowledgements

A defer refunds the attempt. Even if the clock stands still, advance `startedAt` at least one millisecond beyond the previous claim and return the stored value. A late acknowledgement from the previous worker must return `"superseded"`.

`dequeue()` hands back `startedAt` next to `attempt`. The pair is that claim's
*attempt stamp*, and passing it back as a `JobAckFence` (`{ startedAt, attempt }`)
on `complete`, `fail`, `suspend` or `defer` conditions the write on the job still being
the `RUNNING` attempt it describes:

```sql
UPDATE job_queue SET ... WHERE id = $1 AND status = 'RUNNING'
                           AND "startedAt" = $2 AND attempt = $3
```

Without it, a worker that stalls past `staleLeaseThresholdMs` has its job
rescued by `releaseStaleJobs` and re-claimed by someone else -- and then, on
waking, marks the *new* attempt COMPLETED and discards the work that attempt is
actually doing. With it, the stale write matches nothing, changes nothing and
comes back as `"superseded"`, which the built-in hosts log (and, on the
completed path, use to skip the `run.transition` the newer attempt owns). An
unfenced call for a missing job still throws.

When `touchJob` receives a fence, refresh only the running claim with that `startedAt` and `attempt`. A late heartbeat must leave a replacement lease unchanged.

`jobQueueConformanceSuite` covers both the fenced and unfenced paths.

### Per-group fairness (opt-in, PostgreSQL)

By default the dequeue orders by `priority DESC, "createdAt" ASC` and nothing
else, so a tenant that enqueues 100k jobs puts every later arrival from every
other tenant behind all 100k. `JobQueueFairness` fixes that:

```typescript
const jobQueue = createPrismaJobQueue(prisma, {
  fairness: {
    // How many jobs one group may hold RUNNING at once. No default -- size it
    // to your pool, roughly `workers / groups active at once`, never below 1.
    maxConcurrentPerGroup: 4,
    // Where the group key lives in the job payload. Defaults to "_groupKey",
    // which is what EnqueueJobInput.groupKey writes.
    groupBy: "config.tenantId",
  },
});
```

**It is a concurrency cap, not a reordering.** A group already holding
`maxConcurrentPerGroup` RUNNING jobs is excluded from the claim entirely, which
leaves a quiet group's job as the only candidate. Reordering cannot fix
starvation: whatever rule ranks the pending rows, the flooding group's next row
is re-ranked to the front the moment its previous one is claimed. This is
pg-boss v12's group-concurrency mechanism.

**Which key to use.** The kernel's own enqueue paths (`run.claimPending`,
`run.transition`, `run.reapStuck`) enqueue from the run record and do not set
`groupKey`, but they do copy the run's `config` into the job payload -- so for
kernel-driven workflows point `groupBy` at a field of the run config, e.g.
`"config.tenantId"`. `EnqueueJobInput.groupKey` (stored as `payload._groupKey`,
and stripped again before the payload reaches a stage) is for callers that
enqueue jobs directly. Jobs with no value at the path share one anonymous
group, which is capped like any other.

**Cost.** Measured on Postgres 16, one connection, flat priorities, 200
sequential claims per run:

| Ready jobs / groups | Default claim | Fair claim | Ratio |
| --- | --- | --- | --- |
| 1,000 / 5 | 1.65 ms mean | 1.55 ms | 0.94x |
| 10,000 / 10 | 2.66 ms mean | 4.37 ms | 1.64x |
| 50,000 / 100 | 7.90 ms mean | 17.30 ms | 2.19x |

Fairness checks running counts per group. Its cost depends on queue depth,
group distribution and how many leading jobs are ineligible. Profile both the
default and fair paths on representative data. Fairness is opt-in and
PostgreSQL only. Configuring it on SQLite throws at construction.

### Two-tier lease expiry

`releaseStaleJobs` requeues jobs whose lease expired. With a configured
lease it checks the stored lease deadline. With an inherited lease it checks
`lockedAt`, which each heartbeat refreshes.

`expireRunawayJobs(absoluteTimeoutMs)` fails running jobs past their explicit
deadline or, for jobs without one, past the fallback measured from
`startedAt`. The host calls `expireExplicitDeadlines()` when the fallback is
zero. Custom job transports can implement this optional method to sweep
explicit deadlines while leaving claims with NULL deadlines running.

Both stamp `lastError` with an exported prefix so the two are distinguishable
after the fact: `LEASE_HEARTBEAT_LOST` (requeued `PENDING`) and
`LEASE_ABSOLUTE_CAP` (`FAILED`). A custom adapter should write the same prefixes.
The kernel sweeps the heartbeat tier first, so a dead worker's job is retried
rather than dead-lettered. Defaults and the host knobs live in
03-runtime-setup.md.

## AICallLogger Interface

```typescript
interface AICallLogger {
  logCall(call: CreateAICallInput): void | Promise<void>;
  flush?(options?: AICallFlushOptions): Promise<AICallFlushResult | void>;
  deleteForRuns?(runIds: readonly string[]): Promise<number>;
  pruneCalls?(olderThan: Date, limit: number): Promise<number>;
  clearExpiredText?(now: Date, limit: number): Promise<number>;
  logBatchResults(batchId: string, results: CreateAICallInput[]): Promise<void>;
  getStats(topicPrefix: string): Promise<AIHelperStats>;
  isRecorded(batchId: string): Promise<boolean>;
  // Optional: the rows under a prefix, oldest first, with every cost figure
  // (cost, estimatedCost, reportedCost, costSource, servedBy, cachedInputTokens,
  // reasoningTokens) as recorded. The built-in adapters implement it.
  listCalls?(topicPrefix: string): Promise<AICallRecord[]>;
}
```

Return the write promise from asynchronous `logCall` implementations so targeted erasure can wait for pending writes. Implement `flush` if the logger buffers calls. Use `getStats` for totals. `listCalls` loads every matching call including prompt and response. `isRecorded` tests for any matching call and cannot establish that every request in a batch was recorded.

`CreateAICallInput` carries `estimatedCost`, `reportedCost`, `costSource`, `servedBy`, `cachedInputTokens` and `reasoningTokens` alongside `cost`; all optional, so an adapter that stores only `cost` keeps compiling and keeps the run cost rollup correct, but cannot answer "what did the registry think this call would cost" afterwards. See 04-ai-integration.md for what each field means.

## StepLedger Interface

Backs `ctx.step.*` (see [12-durable-steps.md](12-durable-steps.md)). Exported
from `@bratsos/workflow-engine` and `@bratsos/workflow-engine/kernel`; the
bundled implementations are `InMemoryStepLedger` (`/testing`) and
`PrismaStepLedger` (`createPrismaStepLedger`).

```typescript
interface StepLedger {
  /** Insert-if-absent. Existing records win conflicts without throwing. */
  claim(record: Omit<StepRecord, "createdAt" | "updatedAt">): Promise<{ created: boolean; record: StepRecord }>;
  get(stageRecordId: string, stepId: string): Promise<StepRecord | null>;
  update(stageRecordId: string, stepId: string, patch: StepRecordPatch): Promise<StepRecord>;
  /** Apply `patch` only when the row's current status (and attempt, when given) equals `expected`. */
  compareAndSet(
    stageRecordId: string,
    stepId: string,
    expected: { status: StepRecord["status"]; attempt?: number },   // omit attempt to match any attempt
    patch: StepRecordPatch,
  ): Promise<{ applied: boolean; record: StepRecord | null }>;
  list(stageRecordId: string): Promise<StepRecord[]>;
  listPendingWaits?(stageRecordId: string): Promise<StepRecord[]>;
  clear(stageRecordId: string): Promise<void>;
  clearForAgePurge?(
    stageRecordIds: readonly string[],
    releaseSignals: (
      signals: readonly Pick<StepRecord, "stageRecordId" | "stepId">[],
    ) => Promise<void>,
  ): Promise<boolean>;
  deleteForPurge?(stageRecordId: string, persistence: Persistence): Promise<number>;
  /** Optional: delete every row of the stage record except `keepStepIds`. A ledger without it falls back to `clear`. */
  clearExcept?(stageRecordId: string, keepStepIds: string[]): Promise<void>;
}
```

`StepRecordPatch` (`status`, `attempt`, `leaseExpiresAt`, `deadlineAt`, `result`,
`error`, `waitState`) follows one rule for every field: a key that is absent, or
present holding `undefined`, leaves that column alone; any other value,
**`null` included**, is written. `{ result: null }` therefore records "completed
with no value" and must overwrite whatever the row held. Check null handling and compare-and-set with
and without a pinned `attempt` using `stepLedgerConformanceSuite`.

A replayed claim must leave the caller's PostgreSQL transaction usable.
PostgreSQL and the Prisma 8 SQLite wrapper use conflict-safe inserts with
`skipDuplicates: true`. With `createManyAndReturn` the successful insert
returns the step directly. On a conflict, or after a `createMany` fallback,
the ledger reads the winning row. Native Prisma 6 and 7 SQLite use a single
create and handle a uniqueness conflict. A successful `compareAndSet` can
return the row directly through `updateManyAndReturn`. A miss reads the
current row, which can be absent.

For deadline scheduling, `listPendingWaits` returns pending wait and signal
rows with a deadline, ordered by `seq`. This avoids reading completed step
results. For age-based purge, release signal wake keys before deleting the
ledger rows that identify them. Return `false` from `clearForAgePurge`
without changing anything to request the ordinary list and clear path.

The kernel wraps whatever ledger it is given with the claim-check spill
(`spillThresholdBytes`, see [15-large-payloads.md](15-large-payloads.md)), so
the port itself never sees a result above the threshold.

## BlobStore Interface

```typescript
interface BlobStore {
  getMany?(keys: readonly string[]): Promise<Map<string, unknown>>;
  deleteForPurge?(key: string): Promise<boolean>;
  deleteManyForPurge?(keys: readonly string[]): Promise<number>;
  put(key: string, data: unknown): Promise<void>;
  get(key: string): Promise<unknown>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}
```

Implement `getMany` to fetch unique keys in bounded batches. Return a map
of found values by exact key and omit missing keys. `deleteManyForPurge`
must report only the number of blobs actually removed. The Prisma store
handles up to 400 distinct keys per query. Bulk reads save round trips, but
still load the selected data. Keep frequently replayed outputs small.

Stage outputs and replay inputs are read from the blob store by **every process
that executes or polls a run**, so the store must be shared across them.
`createPrismaBlobStore(prisma)` makes Prisma that shared store without object
storage (the optional `WorkflowBlob` model below); it needs only the
`workflowBlob` delegate, not a change to `EnginePrismaClient`. A replay whose
blob store lacks a completed stage's output fails naming the blob key and the
shared-store requirement.

## Prisma Schema

Use `prisma/schema.prisma` from your installed engine package for Prisma 6 and 7. For Prisma 8 use the [matching contract](#prisma-8).

### Required Enum

```prisma
// Unified status enum for workflows, stages, and jobs
enum Status {
  PENDING
  RUNNING
  SUSPENDED
  COMPLETED
  FAILED
  CANCELLED
  SKIPPED
}
```

On Prisma 8 PostgreSQL the same enum is `native_enum Status { ... }` with `pg.enum(Status)` fields in `contract.prisma`: you can rename it and pass the custom name as `statusEnumName` to `createPrismaWorkflowPersistence`. The SQLite contract uses text status values instead.

`LogLevel` and `ArtifactType` are **not** enums -- `WorkflowLog.level` and `WorkflowArtifact.type` are plain `String` columns (the engine validates the values at the TypeScript layer).

### Timestamps

Every `DateTime` below is a plain Prisma `DateTime` -- on Postgres a naive
`timestamp(3)` holding UTC. Keep it that way: **do not** map these columns to
`@db.Timestamptz`. The adapters' raw statements (the `FOR UPDATE SKIP LOCKED`
claim and dequeue, the outbox claim) convert their bound timestamps with
`AT TIME ZONE 'UTC'` so they agree with what the Prisma model API writes to
the same columns, which is what makes lease expiry and the stale-job sweep
work on a session in *any* timezone without the consumer setting anything. A
`@db.Timestamptz` mapping puts the two writers back out of step and crash
recovery stops happening -- see [Troubleshooting](09-troubleshooting.md#crash-recovery-never-happens-non-utc-postgres-session).
On Prisma 8 PostgreSQL the column type is `TimestampString(3)` (naive `timestamp(3)`, read and written as ISO text); `fromPrisma8` throws at construction for any other timestamp type. The SQLite contract uses `DateTime` columns.

### WorkflowRun Model

```prisma
model WorkflowRun {
  id            String   @id @default(cuid())
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt
  version       Int      @default(1)
  workflowId    String
  workflowName  String
  workflowType  String
  status        Status   @default(PENDING)
  startedAt     DateTime?
  completedAt   DateTime?
  duration      Int?
  input         Json
  output        Json?
  config        Json           @default("{}")
  totalCost     Float          @default(0)
  totalTokens   Int            @default(0)
  priority      Int            @default(5)
  tenantId      String?
  labels        Json?
  metadata      Json?

  // NULL leaves the run unpinned. Any host serving this workflow can claim it.
  definitionVersion String?
  // How many times `run.redrive` has re-driven this run (Step Functions'
  // redrive count). Never reset -- it counts the whole life of the run.
  redriveCount      Int     @default(0)

  stages        WorkflowStage[]
  logs          WorkflowLog[]
  artifacts     WorkflowArtifact[]
  annotations   WorkflowAnnotation[]

  // List orderings. Every "recent runs" view -- the console's included --
  // is newest-first, optionally narrowed by status, workflow or tenant, and pages
  // on the keyset (createdAt, id), so the tiebreaker travels in the index
  // and a page can use an ordered index scan.
  @@index([createdAt(sort: Desc), id(sort: Desc)])
  @@index([status, createdAt(sort: Desc), id(sort: Desc)])
  @@index([workflowId, createdAt(sort: Desc), id(sort: Desc)])
  @@index([tenantId, createdAt(sort: Desc), id(sort: Desc)])
  // The run claim orders PENDING runs by descending priority and oldest
  // creation time. A newest-first list index cannot provide that ordering.
  @@index([status, priority(sort: Desc), createdAt])
  // Version lookups and claims filtered by status and served versions.
  // An unfiltered version report can still scan the full history.
  @@index([definitionVersion])
  @@index([status, workflowId, definitionVersion])
  @@map("workflow_runs")
}

// Content-addressed workflow definition snapshots. One row per distinct
// (workflowId, version); every run pinned to that version references it,
// so the storage cost is per definition rather than per run.
model WorkflowDefinition {
  workflowId String
  version    String
  createdAt  DateTime @default(now())
  // The structure the version identifies: stage ids, execution groups,
  // definition order, dependencies, modes and normalised JSON Schemas.
  // See `core/definition-version.ts` for the exact shape.
  snapshot   Json
  // Hash of `snapshot`. Equal to `version` for derived versions; for an
  // explicit version it is what lets the engine reject re-registering the
  // same version with a different structure.
  structureHash String

  // No @@index([workflowId]): the compound primary key already leads with
  // it, so a lookup by workflow alone plans identically with and without
  // one (measured: 0.188 ms vs 0.187 ms at 20k rows) -- and no query in
  // the engine reads this table by workflow alone anyway.
  @@id([workflowId, version])
  @@map("workflow_definitions")
}
```

`version` backs optimistic concurrency on `updateRun` (see `expectedVersion` on `UpdateRunInput`); it is incremented on every update, whether or not the caller passes `expectedVersion`. `metadata` is a free-form JSON slot passed through from `CreateRunInput.metadata` -- it is stored as-is, not spread into columns.

### WorkflowStage Model

```prisma
model WorkflowStage {
  id              String              @id @default(cuid())
  createdAt       DateTime            @default(now())
  updatedAt       DateTime            @updatedAt
  version         Int                 @default(1)
  workflowRunId   String
  workflowRun     WorkflowRun         @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  stageId         String
  stageName       String
  stageNumber     Int
  executionGroup  Int
  attempt         Int                 @default(0)
  status          Status              @default(PENDING)
  startedAt       DateTime?
  completedAt     DateTime?
  duration        Int?
  inputData       Json?
  outputData      Json?
  config          Json?
  suspendedState  Json?
  resumeData      Json?
  nextPollAt      DateTime?
  pollInterval    Int?
  maxWaitUntil    DateTime?
  metrics         Json?
  embeddingInfo   Json?
  errorMessage    String?

  logs            WorkflowLog[]
  artifacts       WorkflowArtifact[]
  annotations     WorkflowAnnotation[]
  steps           WorkflowStep[]

  @@unique([workflowRunId, stageId])
  @@index([status, nextPollAt])
  @@index([nextPollAt])
  @@map("workflow_stages")
}
```

`attempt` counts the executions of this stage row: 0 for the original execution, incremented by each job retry and by each `run.redrive` / `run.redrive` that reopens or recreates the stage. Annotations written by `ctx.annotate(...)` during a stage inherit its `attempt` value so a later query can distinguish decisions made on different attempts of the same logical stage.

### WorkflowStep Model

```prisma
model WorkflowStep {
  id            String   @id @default(cuid())
  stageRecordId String
  // Foreign key "workflow_steps_stageRecordId_fkey" ON DELETE CASCADE, so
  // deleting a stage record, or the run above it, removes its ledger rows
  // instead of orphaning them.
  stage         WorkflowStage @relation(fields: [stageRecordId], references: [id], onDelete: Cascade)
  stepId        String
  seq           Int
  kind          String        // "run" | "wait" | "signal" | "sleep"
  status        String        // "running" | "pending" | "completed" | "failed"
  attempt        Int       @default(1)
  leaseExpiresAt DateTime?
  deadlineAt     DateTime?
  // Deterministic name for the external effect a `run` step body creates,
  // written before the body runs so an orphaned provider-side effect can be
  // found from the row after a crash. NULL for wait/signal/sleep rows.
  externalKey    String?
  result        Json?
  error         String?
  waitState     Json?
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt

  @@unique([stageRecordId, stepId])
  @@index([stageRecordId, seq])
  @@map("workflow_steps")
}
```

Backs `PrismaStepLedger`. Rows are keyed by the stage *record* id, so a `run.redrive` that reopens a stage in place keeps its completed rows, while one that deletes the record takes the rows with it through the cascade. `result` above `spillThresholdBytes` holds a `{ "$wfSpill": 1, key, bytes }` reference into the blob store rather than the value.

### WorkflowBlob Model (optional)

```prisma
// Only when using createPrismaBlobStore.
model WorkflowBlob {
  key       String   @id
  data      Json
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@map("workflow_blobs")
}
```

### WorkflowLog Model

```prisma
model WorkflowLog {
  id              String          @id @default(cuid())
  createdAt       DateTime        @default(now())
  workflowRunId   String?
  workflowRun     WorkflowRun?    @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  workflowStageId String?
  workflowStage   WorkflowStage?  @relation(fields: [workflowStageId], references: [id], onDelete: Cascade)
  level           String
  message         String
  metadata        Json?

  @@index([workflowRunId, createdAt, id])
  @@index([workflowStageId])
  @@map("workflow_logs")
}
```

### WorkflowArtifact Model

```prisma
model WorkflowArtifact {
  id              String          @id @default(cuid())
  createdAt       DateTime        @default(now())
  updatedAt       DateTime        @updatedAt
  workflowRunId   String
  workflowRun     WorkflowRun     @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  workflowStageId String?
  workflowStage   WorkflowStage?  @relation(fields: [workflowStageId], references: [id], onDelete: SetNull)
  key             String
  type            String
  data            Json
  size            Int
  metadata        Json?

  @@unique([workflowRunId, key])
  @@index([workflowRunId])
  @@index([workflowStageId])
  @@map("workflow_artifacts")
}
```

### WorkflowAnnotation Model

```prisma
model WorkflowAnnotation {
  id                    String   @id @default(cuid())
  createdAt             DateTime @default(now())

  workflowRunId         String
  workflowRun           WorkflowRun     @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)

  workflowStageRecordId String?
  workflowStage         WorkflowStage?  @relation(fields: [workflowStageRecordId], references: [id], onDelete: SetNull)
  attempt               Int             @default(0)

  scope                 String          // "run" | "stage" | "ai_call" | custom
  scopeId               String?

  actorKind             String?         // "agent" | "user" | "system" (open)
  actorId               String?
  actorVersion          String?

  key                   String          // dot-namespaced, e.g. "trigger.source"
  value                 Json            // scalar or scalar-array preferred
  payload               Json?           // opt-in blob slot for non-queryable rich data

  idempotencyKey        String?

  @@unique([workflowRunId, key, idempotencyKey])
  @@index([workflowRunId, key])
  @@index([workflowRunId, createdAt, id])
  @@index([workflowRunId, scope])
  @@index([workflowRunId, actorId])
  @@index([workflowStageRecordId])
  @@map("workflow_annotations")
}
```

Backs `kernel.annotations.attach(...)` / `kernel.annotations.list(...)` and `ctx.annotate(...)`. Rows sharing `(workflowRunId, key, idempotencyKey)` are deduplicated via the unique constraint -- retries with the same `idempotencyKey` are silently skipped rather than erroring.

### JobQueue Model

```prisma
model JobQueue {
  id                 String    @id @default(cuid())
  createdAt          DateTime  @default(now())
  updatedAt          DateTime  @updatedAt
  workflowRunId      String
  stageId            String
  status             Status    @default(PENDING)
  priority           Int       @default(5)
  attempt            Int       @default(0)
  maxAttempts        Int       @default(3)
  workerId           String?
  lockedAt           DateTime?
  startedAt          DateTime?
  completedAt        DateTime?
  nextPollAt         DateTime?
  payload            Json?
  lastError          String?
  workflowId         String?
  retryPolicy        Json?
  leaseTimeoutMs     Int?
  leaseExpiresAt     DateTime?
  absoluteTimeoutMs  Int?
  absoluteExpiresAt  DateTime?

  // One job per stage per run. Redrive replaces jobs with fresh IDs.
  @@unique([workflowRunId, stageId])
  // Dequeue PENDING jobs by descending priority and oldest creation time.
  // Delayed, locked and unserved jobs can require extra index probes.
  @@index([status, priority(sort: Desc), createdAt])
  // Queue health reports the age of the oldest waiting job as
  // MIN("createdAt") within a status. Completed rows are retained rather
  // than deleted, so [status, priority] would have to scan every row of
  // the status to find it.
  @@index([status, createdAt])
  @@index([nextPollAt])
  @@index([status, leaseExpiresAt])
  @@index([status, absoluteExpiresAt])
  @@index([status, workflowId])
  @@map("job_queue")
}
```

### OutboxEvent Model

```prisma
model OutboxEvent {
  id              String    @id @default(cuid())
  createdAt       DateTime  @default(now())
  workflowRunId   String
  sequence        Int
  eventType       String
  payload         Json
  causationId     String
  occurredAt      DateTime
  publishedAt     DateTime?
  deliveryClaim   String?
  retryCount      Int       @default(0)
  dlqAt           DateTime?
  pruneTerminal   Boolean   @default(false)

  @@unique([workflowRunId, sequence])
  @@index([publishedAt, dlqAt, workflowRunId, deliveryClaim], map: "outbox_events_delivery_run_idx")
  @@index([publishedAt, dlqAt, workflowRunId, sequence], map: "outbox_events_live_run_sequence_idx")
  @@index([deliveryClaim, workflowRunId], map: "outbox_events_delivery_cursor_idx")
  @@index([publishedAt])
  // Dead letters are a subset of the unpublished rows, so without this the
  // dead-letter view has to walk every unpublished event and fetch its heap
  // tuple -- which is slowest exactly when a backlog has built up and you
  // most want to read it. Postgres users writing migrations by hand should
  // prefer a partial index (WHERE "dlqAt" IS NOT NULL); Prisma cannot
  // express one, and this is the closest it gets.
  @@index([dlqAt])
  @@map("outbox_events")
}
```

The Prisma schema provisions outbox delivery on PostgreSQL and SQLite. Keep `deliveryClaim` nullable. It holds a rotation rank (`r`, 19 digits, `|`) and, during a live claim, an expiry and owner token after it. The rank persists after delivery or a retry so a fresh flusher can resume the rotation with one index lookup. One statement reads the rotation position, claims one head per available run and then each claimed run's next live events, up to an equal share of the page. Flushers compute run heads from the current rows. The live-run sequence index finds the next run head, and the live-run claim index checks for a lease when replay has restored an earlier event. On PostgreSQL the claim needs a raw read (`$queryRaw` or `$queryRawUnsafe`); `createPrismaWorkflowPersistence` refuses a root without one with `OutboxClaimUnsupportedError` (`OUTBOX_CLAIM_UNSUPPORTED`). A database without the schema step (the column, or on SQLite any of the three indexes) makes `outbox.flush` reject with `OutboxSchemaMissingError` (`OUTBOX_SCHEMA_MISSING`), which names the migration; nothing is claimed and the events stay.

Events commit with their state changes. Events are delivered at least once while retries remain. Delivery can duplicate whenever the sink effect happens without a durable acknowledgement. Examples include a crash or write error after acceptance, an emit in flight at expiry, a sink that commits and then rejects, and partial plugin success. Deduplicate using the outbox `eventId` supplied to the sink or plugin. `workflowRunId` and `sequence` order events within a run, but are not a permanent identity: after an operator deletes the newest outbox rows, the Prisma store can reuse a sequence. Failures exhaust the retry budget and move the event to the DLQ; `plugin.replayDLQ` makes it eligible again. The engine’s progress never depends on the sink. Age-based purge leaves outbox rows. Targeted purge deletes them and `engine.prune` removes old published events of terminal runs. After age-based purge a flush skips a live claim until it completes or expires, skips published rows, and skips dead letters until replay. Claims are stored in `deliveryClaim`, not `publishedAt`; custom adapters must implement the four delivery methods above. Claim via a bounded page of run heads, return each acquired row with its persisted retry count, and mark uncommitted transaction views with `outboxDeliveryDeferred: true` for a later root flush. See 03-runtime-setup.md for expiry and ordering.

### IdempotencyKey Model

```prisma
model IdempotencyKey {
  id          String   @id @default(cuid())
  createdAt   DateTime @default(now())
  key         String
  commandType String
  workflowRunId String?
  result      Json

  @@unique([key, commandType])
  @@index([workflowRunId])
  @@index([workflowRunId, commandType])
  @@index([createdAt])
  @@map("idempotency_keys")
}
```

Backs `acquireIdempotencyKey` / `completeIdempotencyKey` / `releaseIdempotencyKey`. Completion stamps the owning `workflowRunId` when available. A row's `result` holds an internal in-progress marker until the command completes, at which point it's overwritten with the cached command result (so a replayed dispatch with the same key returns it without re-executing). `createdAt` doubles as the "acquired at" timestamp: if a dispatcher crashes after committing its transaction but before calling `completeIdempotencyKey`, the row is left stuck with the in-progress marker forever. The kernel guards against this by reclaiming keys that have been `in_progress` for longer than `KernelConfig.idempotencyStaleInProgressMs` (default 10 minutes) -- see `acquireIdempotencyKey`'s `staleInProgressAfterMs` option above.

### AICall Model

```prisma
model AICall {
  id            String   @id @default(cuid())
  createdAt     DateTime @default(now())
  topic         String
  callType      String
  modelKey      String
  modelId       String
  prompt        String   @db.Text
  response      String   @db.Text
  inputTokens   Int
  outputTokens  Int
  cost              Float
  estimatedCost     Float?
  reportedCost      Float?
  costSource        String?
  servedBy          String?
  cachedInputTokens Int?
  reasoningTokens   Int?
  workflowRunId String?
  tenantId      String?
  labels        Json?
  textExpiresAt DateTime?
  metadata      Json?

  batchId      String?
  requestId    String?

  @@unique([batchId, requestId], map: "ai_calls_batch_request_unique")
  @@index([batchId])
  @@index([topic])
  @@index([createdAt])
  @@index([tenantId, createdAt])
  @@index([workflowRunId])
  @@index([textExpiresAt])
  @@map("ai_calls")
}
```

## Creating Persistence Implementations

```typescript
import {
  createPrismaWorkflowPersistence,
  createPrismaJobQueue,
  createPrismaAICallLogger,
  createPrismaBlobStore,
  createPrismaStepLedger,
} from "@bratsos/workflow-engine";   // also re-exported from "@bratsos/workflow-engine/persistence/prisma"
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

// Prisma 7. Prisma 6: `new PrismaClient()`. Prisma 8: `const prisma = fromPrisma8(db)` (see "Prisma 8").
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

// PostgreSQL (default)
const persistence = createPrismaWorkflowPersistence(prisma);
// Omit workerId under a host: createNodeHost stamps its own on the queue,
// so job_queue.workerId names the same worker run.claimPending does.
const jobQueue = createPrismaJobQueue(prisma);
const aiCallLogger = createPrismaAICallLogger(prisma);

// Prisma-backed blob store (optional WorkflowBlob table): stage outputs are
// read by every process that executes or polls a run, so the store must be
// shared across them.
const blobStore = createPrismaBlobStore(prisma);
const stepLedger = createPrismaStepLedger(prisma);
```

For SQLite use a client connected to the same file for all adapters.

```typescript
// Use a client connected to SQLite, or fromPrisma8(db) with the SQLite contract.
const options = { databaseType: "sqlite" } as const;
const sqlitePersistence = createPrismaWorkflowPersistence(sqliteClient, options);
const sqliteJobQueue = createPrismaJobQueue(sqliteClient, options);
const sqliteStepLedger = createPrismaStepLedger(sqliteClient, options);
const sqliteLogger = createPrismaAICallLogger(sqliteClient, options);
// Optional when using the WorkflowBlob table
const sqliteBlobStore = createPrismaBlobStore(sqliteClient, options);
```

The adapters accept the structural `EnginePrismaClient` type from `@bratsos/workflow-engine/persistence/prisma`. Use a generated Prisma 6 or 7 client or wrap a Prisma 8 runtime with `fromPrisma8(db)`. For a missing delegate error check `workflowRun`, `workflowStage`, `workflowStep`, `workflowLog`, `workflowArtifact`, `workflowAnnotation`, `outboxEvent`, `idempotencyKey`, `jobQueue` and `aICall`. Include `workflowDefinition` for versioning and `workflowBlob` for `createPrismaBlobStore`. Include the same methods in test doubles. Pass through the raw read and transaction methods used by the adapter.

Use `statusEnumName` if PostgreSQL calls the status enum something other than `Status`. Run claims bind the supplied `now` clock in UTC. PostgreSQL job claims, heartbeats and lease expiry use the database clock. SQLite dequeue and heartbeat use the process clock. The queue's `now` option affects selected operations, including SQLite absolute deadline checks.

```typescript
const persistence = createPrismaWorkflowPersistence(prisma, {
  statusEnumName: "WorkflowStatus",   // default "Status"
  now: () => clock.now(),             // default () => new Date()
  definitionVersioning: undefined,    // unset: detect from the generated client, then confirm against the database once
});
```

Definition registration requires `$executeRaw` on injected clients. Keep `@@map("workflow_definitions")` and its shipped column names: the raw SQL does not support remapping that table or its columns.

`definitionVersioning` is the escape hatch that skips both checks: `false` for a database running without definition versioning, `true` for a model surface the structural detection cannot see (a hand-written wrapper, a proxy). Left unset, the client is checked synchronously for a `workflowDefinition` delegate and the database is confirmed once, lazily, through a catalogue read (`to_regclass` / `pg_attribute` on Postgres, `sqlite_master` / `pragma_table_info` on SQLite) that answers "absent" instead of raising, so it cannot abort a transaction the kernel is running inside.

## Database Type Options

The Prisma implementations support both PostgreSQL and SQLite:

| Database | Locking Strategy | Use Case |
|----------|-----------------|----------|
| `postgresql` (default) | `FOR UPDATE SKIP LOCKED` | Production, multi-worker |
| `sqlite` | Transaction-based claiming; Prisma 8 coordinates writes per file in one process | Development, one process per file |

```typescript
type DatabaseType = "postgresql" | "sqlite";

interface PrismaWorkflowPersistenceOptions {
  databaseType?: DatabaseType;          // Default: "postgresql"
  skipInteractiveTransactions?: boolean; // Default: false
  statusEnumName?: string;              // Default: "Status"
  now?: () => Date;                     // Default: () => new Date()
  definitionVersioning?: boolean;       // Default: detected (see above)
}

interface PrismaJobQueueOptions {
  workerId?: string;            // Default: auto-generated, or the host's (see below)
  databaseType?: DatabaseType;  // Default: "postgresql"
  now?: () => Date;             // Includes SQLite absolute deadline checks. Dequeue uses system or database time.
  fairness?: JobQueueFairness;  // Postgres only; see "Per-group fairness"
}

interface PrismaStepLedgerOptions {
  databaseType?: DatabaseType;  // Use "sqlite" for SQLite on all supported Prisma versions
}

interface PrismaAICallLoggerOptions {
  databaseType?: DatabaseType;  // "sqlite" uses SQLite's JSON path syntax
}

interface PrismaBlobStoreOptions {
  databaseType?: DatabaseType;  // Set to "sqlite" for a Prisma 6/7 unsafe-only SQLite facade
}
```

### `workerId`: let the host supply it

`job_queue.workerId` is written by the queue, not by the host, and the queue is
normally constructed first. Left to itself it generates `worker-<pid>-<timestamp>`,
which matches no `NodeHostConfig.workerId` and makes "which worker ran this stage"
unanswerable from the job row.

`createNodeHost(...).start()` offers its
`workerId` to the transport (`JobTransport.adoptWorkerId`, optional on the port).

- **`createPrismaJobQueue(prisma)`** -- the queue adopts the host's id. This is
  what you want under a host.
- **`createPrismaJobQueue(prisma, { workerId: "..." })`** -- the queue keeps yours
  (you asked for it), and the host logs a one-line `workerId mismatch` warning
  naming both ids if they differ. Pass one only where there is no host to take it
  from, e.g. a script enqueueing jobs directly.

A custom `JobTransport` may implement `adoptWorkerId(workerId): string` -- take the
id unless one was explicitly configured, and return the id you will actually stamp.
Omitting the method is fine; the host then leaves the transport alone.

For Prisma 8, the wrapper exposes the target from `contract.target`. SQLite-aware factories validate their explicit or effective `databaseType` against it before issuing SQL. When using SQLite, pass `{ databaseType: "sqlite" }` to `createPrismaWorkflowPersistence`, `createPrismaJobQueue`, `createPrismaStepLedger` and `createPrismaAICallLogger`. For a Prisma 6/7 SQLite facade that exposes only `$queryRawUnsafe`, pass `{ databaseType: "sqlite" }` to `createPrismaBlobStore` so its prefix read uses native SQLite placeholders. Otherwise, you'll get SQL syntax errors from PostgreSQL-specific queries (or, for the step ledger, a `skipDuplicates` the driver does not support).

## Prisma Version Compatibility

The library supports Prisma 6, 7 and 8 from one codebase. Status values are plain strings on all three, and `createEnumHelper` returns strings (`prisma.$Enums` does not exist on a Prisma 7 or 8 client, so there are no typed enums to rely on):

```typescript
status: "PENDING"
```

The versions differ in setup. Prisma 7 sets the URL in `prisma.config.ts` and needs a driver adapter when you construct the client, while Prisma 6 needs `url = env("DATABASE_URL")` added to the `datasource` block (the shipped schema has none, because Prisma 7 rejects it). No single `datasource` block validates on both, but the models are portable.

```ts
import { defineConfig, env } from "prisma/config";
export default defineConfig({ schema: "prisma/schema.prisma", datasource: { url: env("DATABASE_URL") } });
```

Prisma 8 uses a contract and its own client; see the next section.

## SQLite on Prisma 6 and 7

Start from a new file in a clean npm project. Install exact versions: Prisma 6 uses `prisma@6.19.3` and `@prisma/client@6.19.3` with no driver adapter; Prisma 7 uses `prisma@7.10.1`, `@prisma/client@7.10.1`, and `@prisma/adapter-better-sqlite3@7.10.1`.

Do not change only the datasource provider. Derive `prisma/schema.prisma` from the installed package's complete `prisma/schema.prisma` using the converter in the [Prisma Setup guide](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#2-sqlite-setup-prisma-6-7-and-8). It preserves every model, relation, other default and index while applying the required SQLite changes: set `provider = "sqlite"`; remove the native `Status` enum and change its three fields to `String @default("PENDING")`; remove `@db.Text`; change `WorkflowRun.config` to `@default(dbgenerated("'{}'"))`. The converter adds the datasource `url = env("DATABASE_URL")` only for Prisma 6; Prisma 7 takes the URL from `prisma.config.ts`.

Use the guide's Node runner for both CLI provisioning commands and runtime construction. It builds `file:${resolve("prisma/dev.db").replace(/\\/g, "/")}` from an absolute path, so schema, CLI and adapter use the same file. Keep spaces and Unicode literal. Prisma 6/7's Windows SQLite parser accepts the normalized `file:C:/...` form; `pathToFileURL` emits `file:///C:/...`, which `db push` rejects with OS error 161. For Prisma 6, append `?connection_limit=1` and construct `new PrismaClient({ datasourceUrl })`; this limits its native pool to one connection so engine writes serialize. On Windows ARM64, use x64 Node 24.11.0 under emulation for Prisma 6.19.3; its native query engine did not load under ARM64 Node 24.11.0. Prisma 7.10.1 passed on ARM64 Node 24.11.0. For Prisma 7, construct `new PrismaClient({ adapter: new PrismaBetterSqlite3({ url }) })` from `@prisma/adapter-better-sqlite3`. Run `generate`, then `db push` into the new file; use `--skip-generate` on Prisma 6 when following the guide's separate generation step. Pass `{ databaseType: "sqlite" }` to SQLite-aware engine factories.

Use one Prisma major per SQLite file. Prisma 6 stores integer epoch milliseconds. Prisma 7 and 8 use ISO text with different UTC suffixes. Mixing date representations can silently break polling, expiry and retention predicates. See [Switching SQLite Prisma majors](https://workflow-engine.dev/persistence/prisma-setup#switching-sqlite-prisma-majors) for file compatibility.

The SQLite persistence, job queue, step ledger, AI logger and console share a date check per client. Keep `$queryRaw` or `$queryRawUnsafe` on client wrappers. A conclusive pass is cached for committed data. Concurrent calls share the in-flight check. Empty files and failed checks are probed again. The blob store compares no dates. The check samples rows, examines index endpoints and seeks once per stored text day in the five indexed columns. Preserve the leading date indexes and write timestamps through the same Prisma client. The probe cannot detect every mixed date in unexamined rows. `SqliteDateStorageError` reports incompatible representations and `SqliteDateStorageUnverifiedError` indicates that verification could not complete. Resolve the cause before retrying.

## Prisma 8

For `prisma@8.0.1`, use `@prisma/orm-postgres@8.0.1` or `@prisma/orm-sqlite@8.0.1-ea.0` (Early Access) and install the [matching runtime peers](https://workflow-engine.dev/persistence/prisma-setup#prisma-8). Both targets require `temporal-polyfill`. Run `node node_modules/@bratsos/workflow-engine/prisma/render-contract.mjs postgres` (or `sqlite`) to print a contract with the target capabilities and native index ordering. Merge it into your contract and skip the manual index SQL and migration edits.

The examples below use the pinned release candidates. Pin `prisma@8.0.0-rc.29` with the target package: `@prisma/orm-postgres@8.0.0-rc.21` or `@prisma/orm-sqlite@8.0.0-rc.21`. It requires an ES module project (`"type": "module"`), `skipLibCheck: true` (the AI SDK's types import `json-schema`, which ships none), and TypeScript 5.9+. This section covers the PostgreSQL target: it needs Node 22.18+/24.11+/26+, PostgreSQL 15+, `psql`, and the engine's tables in the `public` namespace. The SQLite target has a separate Node floor and setup below. Prisma 8 has no `@prisma/client`, `schema.prisma`, `generate`, `migrate dev` or `db push`. Re-test before moving either pin.

```bash
npm install --save-exact @prisma/orm-postgres@8.0.0-rc.21
npm install --save-dev --save-exact prisma@8.0.0-rc.29
npm install temporal-polyfill   # a peer of @prisma/orm-postgres; yarn classic and pnpm without auto-install-peers skip it, and `contract emit` then fails
mkdir -p prisma
cp node_modules/@bratsos/workflow-engine/prisma/contract.prisma prisma/contract.prisma
```

```ts
// prisma.config.ts
import { defineConfig } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  orm: defineConfig({
    contract: "./prisma/contract.prisma",
    db: { connection: process.env.DATABASE_URL ?? "" },
  }),
});
```

**The contract.** `prisma/contract.prisma` ships in the package with the same 12 models, names and relations as `schema.prisma` (copy the `native_enum Status` and the models into an existing contract if you have one). Two things must stay, and `fromPrisma8` throws at construction, naming the fix, when they do not:

- Timestamps are `TimestampString(3)`, never `DateTime`: naive `timestamp(3)` holding UTC, read and written as ISO text. A `Date` is rejected by the column; `fromPrisma8` converts for the engine.
- `status` uses a native Postgres enum (`native_enum` plus `pg.enum(...)`). Pass the enum name as `statusEnumName` to `createPrismaWorkflowPersistence` if it differs from `Status`. SQL enqueue uses the type of the column.

**Provision an empty database.**

```bash
export DATABASE_URL="postgres://user:password@localhost:5432/mydb"
npx prisma contract emit      # writes prisma/contract.json and prisma/contract.d.ts
npx prisma db init
psql "$DATABASE_URL" -f node_modules/@bratsos/workflow-engine/prisma/mixed-order-indexes.sql
npx prisma db verify --strict
```

**The mixed-order indexes.** The pinned RC contract cannot express a sort direction, so `contract.prisma` declares six indexes ascending: `(status, priority DESC, createdAt)` on `workflow_runs` and `job_queue` (the claim and dequeue), and `(createdAt DESC, id DESC)` plus its `status`, `workflowId` and `tenantId` prefixes on `workflow_runs` (every newest-first listing). `mixed-order-indexes.sql` drops and recreates them with their direction in one transaction; it is idempotent. Without it everything works, but the claim slows as pending rows pile up: with every pending row at the default priority a job claim took 3.1 ms at 10,000 pending jobs and 51.6 ms at 100,000 (a sequential scan and sort of every row), against 0.04 ms and 0.03 ms with the indexes. `db verify`, `db verify --strict` (exit 0) and `migration plan` cannot see sort direction, so nothing warns when they are ascending: check with `\d workflow_runs` (five of the indexes show `DESC`) and `\d job_queue` (the sixth). **Re-apply the file after anything that recreates one of the six**: renaming one in the contract, or a manual `DROP INDEX` followed by `db update`; the recreated index is ascending. (Changing an index's columns under the same name does not recreate it: `migration plan` and `db update` fail with `MIGRATION.PLANNING_FAILED`.) If the project uses `migration plan` and `db migrate`, put the six index definitions in the baseline migration instead (`migration plan --from @empty --name baseline`, then replace `columns: [...]` of each of the six `createIndex` calls, found by index name, with its column list from the SQL file, such as ``expression: sql`"status", "priority" DESC, "createdAt"` ``, run the file with `node`, then `db migrate --advance-ref db`) so every environment gets them.

**The client.**

```ts
// db.ts
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "./prisma/contract.js";
import contractJson from "./prisma/contract.json" with { type: "json" };

export const db = postgres({
  contract: contractFromJson<Contract>(contractJson),
  url: process.env.DATABASE_URL!,
});
```

```ts
import {
  createPrismaJobQueue,
  createPrismaWorkflowPersistence,
  createPrismaStepLedger,
  createPrismaAICallLogger,
  createPrismaBlobStore,
  fromPrisma8,
} from "@bratsos/workflow-engine/persistence/prisma"; // fromPrisma8 is also exported from "@bratsos/workflow-engine"
import { db } from "./db";

const prisma = fromPrisma8(db); // wrap once; every factory and createPrismaConsoleReadPort take it
const persistence = createPrismaWorkflowPersistence(prisma);
const jobQueue = createPrismaJobQueue(prisma);
```

These imports suit `moduleResolution: "bundler"` (Vite, tsx, esbuild, Next, Bun). With `nodenext`, import `./prisma/contract.js` and `./db.js`. Running a file directly with `node` needs `./db.ts`, and under `bundler` `tsc` rejects that import with TS5097 unless `allowImportingTsExtensions` is on (it requires `noEmit`). The JSON import (`with { type: "json" }`) fails with TS2823 under `module: "node16"`; use `esnext`, `node18`, `node20`, `nodenext` or `preserve`.

`fromPrisma8` compiles each delegate call the adapters make into SQL from the contract, and throws `fromPrisma8: ...` for any argument outside that subset; it is not general Prisma emulation (use `db.orm` for your own queries). Errors are Prisma 8's `SqlQueryError` with `.sqlState`; the wrapper raises `P2025` for a missing row on `update` / `delete` and `P2028` once a `$transaction(fn)` passes its `timeout` (5000ms by default): the next statement fails and the transaction rolls back. A callback that has not settled at the deadline is rejected with `P2028` there and then, and its connection is freed. Prisma 6 and 7 do the same on SQLite for a transaction opened through the adapters; on PostgreSQL the connection is freed at the deadline too, but the caller keeps waiting for the callback, so one that fails after the deadline gives its own error there and `P2028` here. A statement still running at the deadline is not interrupted on any major: the caller gets `P2028` when it ends. `$transaction(fn, { isolationLevel })` works (the wrapper issues `SET TRANSACTION ISOLATION LEVEL` first; Prisma 8 itself has no isolation option). A raw read of your own through the wrapper must declare its columns, because Prisma 8 drops the ones it does not name: `prisma.$withColumns({ name: "text" })`, or `prisma.$withColumns("table_name")` for every column of a table. Ids are generated by the wrapper (time-ordered hex such as `01a18d985ffe0000f041d3af`, not cuids); they are opaque and coexist with cuids in one table.

**Inside the consumer's own transaction.** A `tx` has no contract, so pass it:

```ts
await db.transaction(async (tx) => {
  await tx.orm.public.WorkflowLog.create({ level: "INFO", message: "mine" }); // consumer's own write
  const prisma = fromPrisma8(tx, { contract: db.contract });
  const persistence = createPrismaWorkflowPersistence(prisma); // commits or rolls back with the write above
});
```

Like a Prisma 6 or 7 `tx`, the result has no `$transaction`: no nested transactions, and `enqueue` and `enqueueParallel` throw. To enqueue inside the transaction, use `workflow_engine_enqueue` (see [installation](#transactional-enqueue-from-sql-postgresql)) through the transaction's raw lane, which takes strings, numbers and booleans and rejects a `Date` or an array, so the input goes in as JSON text:

```ts
await db.transaction(async (tx) => {
  const [{ id }] = await tx
    .query(
      tx.raw.sql`SELECT workflow_engine_enqueue(${key}, ${"fulfil-order"}, ${"Fulfil Order"}, ${JSON.stringify(input)}::jsonb) AS id`
        .returnsRow({ id: "pg/text@1" })
        .build(),
    )
    .toArray();
}); // a rollback leaves no run, outbox event or idempotency row; the same key twice returns the same id
```

**The console.** `workflow-console --database-url` needs `@prisma/client` (Prisma 6 and 7 only). On Prisma 8 install `@bratsos/workflow-engine-console` (no `@alpha`: its version must match the engine's alpha exactly), give `--config` a `console.config.mjs` that builds the reader with `createPrismaConsoleReadPort(fromPrisma8(db))` for PostgreSQL or `createPrismaConsoleReadPort(fromPrisma8(db), { databaseType: "sqlite" })` for SQLite, and a `dispose: () => db.close()`. Run `npx workflow-console --config ./console.config.mjs`; it serves on `http://127.0.0.1:7799`, and `--port` changes that. See [16-operational-console.md](16-operational-console.md). A reader wrapped around `fromPrisma8(db)` by the consumer must forward `$withColumns`. SQLite has no `statement_timeout`; `statementTimeoutMs` cannot cancel a running SQLite query.

**Connection pool.** `postgres({ contract, url })` opens at most 10 connections. Keep that for one host process: with 50 hosts in one process polling every 5 ms, a pool of 10 ran workflows 16.7% faster than a pool of 64. To change it, pass your own `pg.Pool` as `pg:`. `db.close()` does not close a pool you pass in.

**Workers and other per-request runtimes.** A Worker cannot keep a connection across requests. Build `const postgres = postgresServerless({ contract, verifyMarker: false })` from `@prisma/orm-postgres/serverless` at module scope, open `await using db = await postgres.connect({ url })` per request, and call `fromPrisma8(db)` on that connection. Await all work before the handler returns. Without `verifyMarker: false`, every connection reads the contract marker, two more statements per request; that read only logs a warning, so turn it off where your deploy checks that already. Tested on a local PostgreSQL, not through Hyperdrive.

**Prepared statements.** The adapters do not use `db.prepare`. It relies on named statements, which PgBouncer in transaction mode cannot keep between transactions, and it gave no measurable gain at the default poll intervals.

**Adopting a PostgreSQL database that Prisma 6 or 7 created.** The tables do not change and the six descending indexes already exist, so skip `mixed-order-indexes.sql`. Replace the Prisma 6 or 7 packages with the pinned Prisma 8 PostgreSQL pair, copy `contract.prisma`, add `prisma.config.ts`, then:

```bash
npx prisma contract emit
npx prisma db sign
npx prisma db verify --strict
```

`db sign` writes a marker into Prisma 8's own `prisma_contract` schema only. Add models for the consumer's own tables to the contract, or `db verify --strict` reports them as extra (`prisma contract infer --db "$DATABASE_URL" --output prisma/inferred.prisma` writes them from the live database inside a `namespace public { }` block with plural names; copy those models into `prisma/contract.prisma`). The only row-level difference is the id format above.

### SQLite target

Use the SQLite contract and driver; the PostgreSQL contract, native `Status` enum, `TimestampString` columns, `psql` step, and `mixed-order-indexes.sql` do not apply. Prisma 8 SQLite needs Node.js 22.20+, 24.11+ or 26+: the Prisma 8 CLI declares `^22.18.0 || ^24.11.0 || >=26.0.0`, and 22.20.0 is the lowest Node 22 release this project tests and supports for SQLite. This does not change the engine's general `>=22.11` requirement. CI runs the SQLite suite for each Prisma major on Node 24, for Prisma 6 and 7 also on 22.12.0, and for Prisma 8 also on its lowest releases, 22.20.0, 24.11.0 and 26.0.0. Text containing a NUL character needs Node.js 24.16+ or 26.1+: before that, `node:sqlite` reads a stored NUL back cut at it (every Node 22 release), which would change a stage or step ID without an error, so the engine throws instead of writing it. The engine cannot see a NUL that is already in the file, for example text written on Node 24.16+ and then opened on an older Node: that value is read back cut at the NUL, with no error. Starting from an empty directory:

```bash
npm init -y
npm pkg set type=module
npm install @bratsos/workflow-engine@alpha zod
npm install --save-exact @prisma/orm-sqlite@8.0.0-rc.21
npm install --save-dev --save-exact prisma@8.0.0-rc.29
mkdir -p prisma
cp node_modules/@bratsos/workflow-engine/prisma/contract-sqlite.prisma prisma/contract.prisma
```

Do not install `@prisma/client` on Prisma 8. Configure the SQLite target:

```ts
// prisma.config.ts
import { defineConfig } from "@prisma/orm-sqlite/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  orm: defineConfig({
    contract: "./prisma/contract.prisma",
    output: "./.generated",
    db: { connection: "file:./dev.db" },
    migrations: { dir: "./.generated/migrations" },
  }),
});
```

Use a new file so `db init` creates it:

```bash
npx prisma contract emit
npx prisma db init
```

The SQLite contract starts with `// use prisma-8`; keep its `DateTime`, `Json`, and text `status` columns. Create the runtime and wrapper from the emitted files:

```ts
// db.ts
import sqlite from "@prisma/orm-sqlite/runtime";
import { contractFromJson } from "@prisma/orm-sqlite/static";
import type { Contract } from "./.generated/contract.js";
import contractJson from "./.generated/contract.json" with { type: "json" };
import { fromPrisma8 } from "@bratsos/workflow-engine/persistence/prisma";

export const db = sqlite({
  contract: contractFromJson<Contract>(contractJson),
  path: "./dev.db",
});
export const prisma = fromPrisma8(db);
```

Close the SQLite runtime on shutdown with `await db.close()`.

Turn on write-ahead logging once, after the file exists: `sqlite3 ./dev.db 'PRAGMA journal_mode=WAL;'`. Without the `sqlite3` tool, on Node 22.20 or later, run `node -e "new (require('node:sqlite').DatabaseSync)('./dev.db').exec('PRAGMA journal_mode=WAL')"`. It works on Prisma 6, 7 and 8; workflows ran about 40% faster on Prisma 8 than on the default journal, and more than that on Prisma 7. The setting stays in the file. While the database is open, recent commits can be only in `dev.db-wal`, so back up after `db.close()` or copy `dev.db`, `dev.db-wal` and `dev.db-shm` with the process stopped. WAL needs a local disk.

Pass `{ databaseType: "sqlite" }` to `createPrismaWorkflowPersistence`, `createPrismaJobQueue`, `createPrismaStepLedger`, and `createPrismaAICallLogger`. The console read port takes `createPrismaConsoleReadPort(prisma, { databaseType: "sqlite" })`. `fromPrisma8` reads the target from `contract.target` and needs no option; passing an adapter option that disagrees with the contract fails at construction and names the matching value.

Use one host process per SQLite file and share one root client across the kernel's persistence, queue, ledger, blob store and AI logger. This lets the kernel bind supported reads to an active persistence transaction. For custom ports, return only transaction-scoped reads from `transactionReads(persistence)`. A scoped `getMany` must read and decode the same values as `get`. Do not retain a scoped reader past its callback. Writes keep their original binding.

**Transaction boundaries.** Build all ports that must commit or roll back together over the supplied `tx`. Awaiting a queued root write or starting another root transaction inside the callback can block the outer transaction until its timeout (`P2028`). A write that loses its async context can commit independently after rollback. Keep provider calls, sink delivery and work on separate root clients outside the transaction.

- **Prisma 6 and 7** serialize adapter writes and observe native transactions on the same client. Construct root ports before opening consumer transactions. `maxWait` does not bound the time spent waiting in this queue. A direct unwrapped write on Prisma 7 can use the active transaction's connection and roll back with it.
- **Prisma 8** coordinates wrapped clients in one process by the main database path reported by `PRAGMA database_list`. Relative paths and symlinks resolve to the same queue. Other processes, attached databases accessed as another client's main database, and direct `db.transaction(...)` calls are outside that queue.
- **Read availability.** Prisma 8 root reads can overlap transaction callbacks. A rollback-journal commit pauses new root reads and waits for active reads to drain within a five-second budget. WAL commits skip this wait. Autocommit writes can pause other roots' reads. A row-returning root write also pauses reads on its own connection while it owns the transaction. A root write that encounters `SQLITE_BUSY_SNAPSHOT` in WAL can wait for readers and retry once.
- **Iterators.** Finish or close application iterators promptly. The wrapper stops waiting for an iterator if it makes no progress for a whole event-loop turn. Leaving it open while awaiting a write can cause `database is locked` or `Transaction commit failed` on a rollback journal. Prefer WAL for concurrent reads.
- **Raw statements.** The Prisma 8 wrapper coordinates the root driver on its first adapter call. Finish any earlier work before this call. Use `$transaction` for a wrapper-managed transaction. The wrapper refuses a root `BEGIN` or `SAVEPOINT` because concurrent callers could join it. A transaction started beforehand can hold up engine writes for five seconds and cause `SQLITE_BUSY`. Commit or roll it back through its original client.

Change `journal_mode` on a database the engine is using only through the wrapped client's root connection, after the adapter's first call and outside a `$transaction` callback (sent from inside one, the statement waits for that transaction and times out). In the SQLite that `node:sqlite` ships on Node 22 and 24, a connection that leaves WAL keeps its page cache as of its last read, and its next write then loses rows that another connection committed. The wrapper drops the root connection's page cache, attached databases included, after any root statement that names `journal_mode`, however it is spelled and whichever API sends it (the wrapper, `db.query`, `db.orm`, `db.sql`). A mode change from any other connection or process (the `sqlite3` tool, a plain Prisma 8 client), or sent to the root before the adapter's first call, is not covered: it can lose rows the engine committed, so make it before the engine starts.

Known limitation under Bun: changing `journal_mode` at runtime, or leaving WAL, after the engine has committed a transaction can fail with `database is locked`. Bun's `node:sqlite` `close()` leaves a connection (its locks and WAL membership) open until its statements are collected, and the Prisma 8 driver gives each transaction a connection of its own. Staying in one journal mode is unaffected; set it before the engine starts.




## Environments

- **Schema other than `public`.** Prisma 6: `?schema=name` in the URL works. Prisma 7: the driver adapter's `schema` option qualifies only the SQL Prisma generates, so the engine's raw SQL (`FROM job_queue`) fails with `P2010 relation "job_queue" does not exist`, the host retries in a loop and runs stay `PENDING`; also set `search_path`: `new PrismaPg({ connectionString, options: "-c search_path=name" }, { schema: "name" })`. Prisma 8: the engine's tables must be in `public`; `fromPrisma8` throws an error saying the engine's models must be in the contract's `public` namespace otherwise, and `mixed-order-indexes.sql` fails.
- **TLS.** With a self-signed or private-CA certificate, `sslmode=require`, `prefer` or none connects on Prisma 6 and fails on 7 and 8 with `DEPTH_ZERO_SELF_SIGNED_CERT` (`sslaccept=accept_invalid_certs` is ignored there). These worked on all three: `sslmode=verify-full&sslrootcert=...`, `sslmode=verify-ca&sslrootcert=...`, `sslmode=no-verify`.
- **PgBouncer in transaction mode** works on all three majors (tested with `max_prepared_statements` 0 and 100); Prisma 6 needs `?pgbouncer=true` (without it only 238 of 1,000 jobs completed; none was claimed twice).
- **CommonJS.** All packages are ES modules: `require()` works on Node 22.18, 24.22 and 26.13 and fails with `ERR_REQUIRE_ESM` on 22.11. In a CommonJS TypeScript project use `module` and `moduleResolution` `nodenext` with TypeScript 5.9+ (`node10` cannot resolve `/kernel` and `/persistence/prisma`; `node16` gives TS1479).
- **Bundlers.** The engine loads `@ai-sdk/openai` and `@ai-sdk/anthropic` with `import()`. A bundler that bundles the engine needs both installed (esbuild: `Could not resolve "@ai-sdk/openai"`; Next.js 16: `Module not found`) or the engine external (`serverExternalPackages`, esbuild `--external:@ai-sdk/openai --external:@ai-sdk/anthropic`).

## Status Type

```typescript
// Unified status for all entities
type Status =
  | "PENDING"     // Not started
  | "RUNNING"     // Executing
  | "SUSPENDED"   // Paused (waiting for external event)
  | "COMPLETED"   // Finished successfully
  | "FAILED"      // Finished with error
  | "CANCELLED"   // Manually stopped
  | "SKIPPED";    // Bypassed (stage-specific)
```

## Record Types

```typescript
interface WorkflowRunRecord {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
  workflowId: string;
  workflowName: string;
  workflowType: string;
  status: WorkflowStatus;
  startedAt: Date | null;
  completedAt: Date | null;
  duration: number | null;
  input: unknown;
  output: unknown | null;
  config: unknown;
  totalCost: number;
  totalTokens: number;
  priority: number;
  metadata: unknown | null;
  definitionVersion: string | null;   // null for an unpinned run that any host serving this workflow can claim
  redriveCount: number;               // times run.redrive has re-driven this run; never reset
}

interface WorkflowStageRecord {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
  workflowRunId: string;
  stageId: string;
  stageName: string;
  stageNumber: number;
  executionGroup: number;
  attempt: number;   // executions of this stage row: reruns and job retries; 0 for the original execution
  status: WorkflowStageStatus;
  startedAt: Date | null;
  completedAt: Date | null;
  duration: number | null;
  inputData: unknown | null;
  outputData: unknown | null;
  config: unknown | null;
  suspendedState: unknown | null;
  resumeData: unknown | null;
  nextPollAt: Date | null;
  pollInterval: number | null;
  maxWaitUntil: Date | null;
  metrics: unknown | null;
  embeddingInfo: unknown | null;
  errorMessage: string | null;
}
```

## Input Types

```typescript
interface CreateRunInput {
  id?: string;
  workflowId: string;
  workflowName: string;
  workflowType: string;
  input: unknown;
  config?: unknown;
  priority?: number;
  metadata?: Record<string, unknown>;  // Domain-specific fields
  definitionVersion?: string | null;   // adapters without the column ignore it and store null
}

interface UpdateRunInput {
  status?: WorkflowStatus;
  startedAt?: Date;
  completedAt?: Date | null;
  duration?: number | null;
  output?: unknown;
  totalCost?: number;
  totalTokens?: number;
  expectedVersion?: number;  // optimistic concurrency; version always bumps regardless
  definitionVersion?: string | null;  // re-pin (run.redrive)
  redriveCount?: number;              // absolute value; run.redrive writes current + 1
}

interface CreateStageInput {
  workflowRunId: string;
  stageId: string;
  stageName: string;
  stageNumber: number;
  executionGroup: number;
  attempt?: number;  // executions of this stage row; defaults to 0
  status?: WorkflowStageStatus;
  startedAt?: Date;
  config?: unknown;
  inputData?: unknown;
}

interface UpdateStageInput {
  status?: WorkflowStageStatus;
  startedAt?: Date;
  completedAt?: Date | null;   // null clears an earlier attempt's completion (run.redrive reopen)
  duration?: number | null;
  outputData?: unknown;
  config?: unknown;
  suspendedState?: unknown;
  resumeData?: unknown;
  nextPollAt?: Date | null;
  pollInterval?: number;
  maxWaitUntil?: Date;
  metrics?: unknown;
  embeddingInfo?: unknown;
  artifacts?: unknown;
  errorMessage?: string | null;   // null clears the stale error of an earlier attempt
  attempt?: number;               // job retries and redrives write existingStage.attempt + 1
  expectedVersion?: number;
}
```

## Custom Persistence Implementation

For non-Prisma databases or testing. Target `PersistenceCore` -- it is what the kernel actually calls. The contract includes `listRunsForPurge` / `deleteRun` (`run.purge`), the four definition-versioning methods (an adapter without the schema returns `false` / `null` / `[]` and ignores `serves`), `claimNextPendingRun`'s `serves` option, and `getSuspendedStages`'s `{ limit, serves }` -- the adapter must order oldest `nextPollAt` first and cap at `limit`, or the poller's `maxChecks` window fills with rows it cannot act on:

```typescript
import type { PersistenceCore } from "@bratsos/workflow-engine";

class CustomPersistence implements PersistenceCore {
  private runs = new Map<string, WorkflowRunRecord>();
  private stages = new Map<string, WorkflowStageRecord>();

  async createRun(data: CreateRunInput): Promise<WorkflowRunRecord> {
    const run: WorkflowRunRecord = {
      id: data.id ?? crypto.randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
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
      definitionVersion: data.definitionVersion ?? null,
      redriveCount: 0,
    };
    this.runs.set(run.id, run);
    return run;
  }

  async updateRun(id: string, data: UpdateRunInput): Promise<void> {
    const run = this.runs.get(id);
    if (!run) throw new Error(`Run ${id} not found`);
    Object.assign(run, data, { updatedAt: new Date() });
  }

  async getRun(id: string): Promise<WorkflowRunRecord | null> {
    return this.runs.get(id) ?? null;
  }

  // ... implement other methods
}
```

### Conformance suites

`@bratsos/workflow-engine/testing` exports one shared suite per port, and each
takes the test primitives as its third argument (`ConformanceTestApi`:
`{ describe, it, expect, beforeEach }`) so the entry imports nothing from
vitest:

```typescript
import { describe, it, expect, beforeEach } from "vitest";
import {
  persistenceConformanceSuite,
  jobQueueConformanceSuite,
  aiCallLoggerConformanceSuite,
  stepLedgerConformanceSuite,
} from "@bratsos/workflow-engine/testing";

const api = { describe, it, expect, beforeEach };
persistenceConformanceSuite("my-persistence", () => createMyPersistence(), api);
jobQueueConformanceSuite("my-queue", () => createMyQueue(), api);
aiCallLoggerConformanceSuite("my-logger", () => createMyLogger(), api);
stepLedgerConformanceSuite("my-ledger", () => createMyLedger(), api);
```

The first three take a factory returning the adapter plus an optional
argument-less `clear()` (`ResettableFixture`); `stepLedgerConformanceSuite`
takes a `StepLedgerFactory` returning a `StepLedgerFixture`
(`StepLedger & { reset?: () => Promise<void> }`) instead, because `StepLedger`
has a `clear(stageRecordId)` of its own. The suites cover `listRunsForPurge` /
`deleteRun`, the outbox claim/release pair, the fenced and unfenced job
acknowledgements, `enqueueParallel`'s idempotency, `deleteByRunAndStages`,
`clearExcept`, `compareAndSet` with and without a pinned attempt, the
`StepRecordPatch` null rule, and the optional `getActiveWorkStats` /
`getJobStats` (an adapter without them passes: the tests return early when the method is absent and are not reported as skipped).

The Prisma adapters serve `getActiveWorkStats` and `getJobStats` from the
`status`-led indexes (`workflow_runs`, `workflow_stages`, `job_queue`) and from
`outbox_events_publishedAt_idx` / `outbox_events_dlqAt_idx` when the tables
were never analysed or their statistics are current. Statistics that are out of date are the exception on PostgreSQL. When `ANALYZE` ran while most rows were active and the tables then grew by terminal rows without another (autovacuum off or behind, or a bulk load after the last `ANALYZE`), the planner still believes most rows are active and reads the whole table for the runs, jobs and unpublished-outbox counts: on Prisma 7 with 100,000 terminal rows per table, these counts used 1,725, 1,640 and 1,430 buffers, respectively (177, 165 and 144 at 10,000). The stage count used 10 buffers in this Prisma 7 measurement. The due-stage and dead-letter counts each used 3. Planner choices depend on the stored estimates. `ANALYZE workflow_runs, workflow_stages, job_queue, outbox_events` restores the index plans. SQLite is bounded in that state too: its statements mark the active-status, unpublished, due and dead-letter terms as rare with `likelihood()`, so the planner searches the index whatever `sqlite_stat1` says (asserted at 10,000 and 100,000 rows on Prisma 6, 7 and 8). The unpublished count uses a disjunct to keep the planner off the broad `dlqAt IS NULL` range. The dead-letter count starts at the first non-NULL `dlqAt` entry. On PostgreSQL it uses a bounded date range from 1970-01-01 through 9999-12-31, so a dead letter stamped before 1970 by a test clock is excluded.

Delivery uses a separate claim statement which seeks to the first live event of each run, then seeks strictly past the run. It skips runs with live leases and uses the rotation rank persisted in `deliveryClaim` to resume across flusher instances. SQLite uses the same sequence index to list unpublished events. The claim and inspection accept either raw-read method. On SQLite the adapter checks date storage before either operation, and before owner verification or acknowledgement. `stats-query-plans.test.ts` verifies stats, claims and owner-guarded writes as an ordinary PostgreSQL role and checks SQLite plans. It covers 0, 10,000 and 100,000 rows, stale statistics, dense and wide backlogs, and live claims.

Two suites wait on real time (no injectable clock, no "flush pending writes"
call), so keep the runner's per-test timeout at its 5 s default or higher.
`aiCallLoggerConformanceSuite` polls every 20 ms for a fire-and-forget
`logCall` write to become visible, for at most 4 s (it slept a fixed 100 ms
before). `jobQueueConformanceSuite`'s heartbeat test ("a touched
(heartbeating) job survives `releaseStaleJobs` ...") sleeps 200 ms, and when a
loaded machine stretched the gap between `touchJob` and `releaseStaleJobs` to
half its 100 ms window it repeats on fresh jobs with a 300 ms and then a 900 ms
threshold (2.6 s of sleeping at most); an adapter whose `touchJob` does not
refresh the lease still fails on the first attempt.

## Database Migrations

After adding the Prisma schema:

```bash
# Generate migration
npx prisma migrate dev --name add_workflow_tables

# Apply to production
npx prisma migrate deploy

# Generate Prisma client
npx prisma generate
```

On Prisma 8 edit `prisma/contract.prisma`, run `npx prisma contract emit`, then `npx prisma db update` (no migration history) or `npx prisma migration plan` and `npx prisma db migrate --advance-ref db`, because plain `db migrate` leaves the next `migration plan` failing with `MIGRATION.PLAN_ORIGIN_UNKNOWN`. The error prints three commands; run the first or the second: `npx prisma migration ref set db <contract>`, or `npx prisma migration plan --from <contract>`, where `<contract>` is the hash `npx prisma migration status` shows next to `@db`. Do not run the third, `migration plan --from @empty`, on a database that already has the tables: it plans every table again. Only on the pinned PostgreSQL RC, re-apply `mixed-order-indexes.sql` after any step that recreates one of the six descending indexes (renaming one in the contract, or a manual `DROP INDEX` then `db update`; the recreated index is ascending and `db verify --strict` does not notice).

## Transactional enqueue from SQL (PostgreSQL)

`workflow_engine_enqueue` creates a workflow run from SQL, inside the caller's
own transaction, so a database trigger or a non-TypeScript service can schedule
work atomically with the rows that justify it. It ships as SQL in the package
(`sql/enqueue.sql`), not as something the engine creates at runtime, so the
consumer's migration owns it.

The script defines seven- and nine-argument forms of `workflow_engine_enqueue`.
Use the nine-argument form to pass a tenant or labels. Table names resolve
through the caller's search path. For psql, remove Prisma-only parameters
such as `schema` and `statement_cache_size` from the connection string.
Select a non-public engine schema with `PGOPTIONS='-c search_path=<schema>'`.

To restrict execution to the application role, apply the grants for both
signatures in the same transaction as the install.

```bash
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction \
  -f node_modules/@bratsos/workflow-engine/sql/enqueue.sql \
  -c 'REVOKE EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text) FROM PUBLIC' \
  -c 'REVOKE EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text, text, jsonb) FROM PUBLIC' \
  -c 'GRANT EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text) TO app_role' \
  -c 'GRANT EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text, text, jsonb) TO app_role'
```

With column-level permissions, include the grants below alongside the
other columns the function uses. Both signatures write these columns
even when tenant and labels are NULL. Missing grants can let a replay
succeed while a new key fails with SQLSTATE `42501`. Table-wide `INSERT`
on `workflow_runs` and `UPDATE` on `idempotency_keys` cover these columns.

```sql
GRANT INSERT ("tenantId", labels) ON workflow_runs TO app_role;
GRANT UPDATE ("workflowRunId") ON idempotency_keys TO app_role;
```

The same function works on Prisma 8. The call through a Prisma 8 transaction
is under [Prisma 8](#prisma-8).

```sql
-- All nine arguments, no defaults. NULL config stores '{}', NULL priority
-- stores 5, and NULL tenant and labels store no attribution.
workflow_engine_enqueue(
  p_idempotency_key    text,
  p_workflow_id        text,
  p_workflow_name      text,
  p_input              jsonb,
  p_config             jsonb,
  p_priority           integer,
  p_definition_version text,
  p_tenant_id          text,
  p_labels             jsonb
) RETURNS text

-- The seven-argument form stores NULL tenant and labels.
workflow_engine_enqueue(
  p_idempotency_key    text,
  p_workflow_id        text,
  p_workflow_name      text,
  p_input              jsonb,
  p_config             jsonb   DEFAULT '{}'::jsonb,
  p_priority           integer DEFAULT 5,
  p_definition_version text    DEFAULT NULL
) RETURNS text
```

It writes exactly what `run.create` writes, in the same order — the idempotency
key, the run, the `workflow:created` outbox event — and leaves the run `PENDING`
for `run.claimPending`. Both paths store optional `tenantId` and `labels`
(in SQL through the nine-argument form; NULL stores neither). Labels form a flat string map whose
keys may use ordinary strings such as `constructor`. Both paths reject
`__proto__` because some Prisma versions discard it. Label keys and values
use well-formed Unicode without null characters. Both attribute the key
to the run and send
its ID to `workflow_engine_runs` when the transaction commits. Replaying one
key returns the same run ID without a new notification. Rollback discards
the notification. A caller-owned PostgreSQL transaction view can forward
either a raw query or a raw execute method. A view with only model delegates
can create runs with definition versioning disabled. Hosts discover these
runs through polling.

`sql-enqueue.test.ts` (gated on `DATABASE_URL`) creates one run each way and
asserts the rows, idempotency results and outbox events agree, and that both
execute to the same output; that is what stops the two paths drifting.

Three things it cannot do:

- **Validate the input.** No Zod in SQL. Bad input fails at the first stage as
  a failed run rather than at enqueue.
- **Stamp the definition version.** It is a SHA-256 of the TypeScript
  definition snapshot. The default is an unpinned run (`definitionVersion`
  NULL), claimable by any host. Pass `p_definition_version` when the caller
  knows it; the function refuses unless the `workflow_definitions` row already
  exists, because pinning to an unregistered version strands the run.
- **Merge stage config defaults.** It stores `p_config` verbatim. Behaviour is
  unaffected because each stage re-parses its config slice through its own
  schema at execution, applying the same defaults; only the stored column
  differs.

Requires PostgreSQL 13+ (built-in `gen_random_uuid()`).

## Performance Considerations

### Indexes

The schema includes indexes for common query patterns (on the pinned Prisma 8 RC the six with a `DESC` column come from `mixed-order-indexes.sql`):
- `(status, priority DESC, createdAt)` on `workflow_runs` and `job_queue` - the run claim and the dequeue. PostgreSQL uses `FOR UPDATE SKIP LOCKED`. Delayed, locked and unserved work can still cost extra probes
- `(createdAt DESC, id DESC)` and its `status`, `workflowId` and `tenantId` prefixes on `workflow_runs` - newest-first listings, keyset paginated
- `(tenantId, createdAt)`, `(workflowRunId)`, `(createdAt)` and `(textExpiresAt)` on `ai_calls` support attribution and retention
- `(workflowRunId)` and `(createdAt)` on `idempotency_keys` - run attribution and key age
- `(definitionVersion)` and `(status, workflowId, definitionVersion)` on `workflow_runs` - version lookups and the version-filtered claim
- `nextPollAt` - for suspended stage polling (`stage.pollSuspended` reads `SUSPENDED` rows with `nextPollAt <= now`, then claims each by moving `nextPollAt` forward with `expectedVersion`; a custom adapter needs the version guard on `updateStage` for two orchestrators to poll safely)
- `(status, nextPollAt)` on stages, `(stageRecordId, seq)` on steps and `(workflowRunId, createdAt, id)` on logs and annotations support ordered reads
- `dlqAt` on `outbox_events` - the dead-letter view. Preserve the separate delivery indexes and check the plan with retained history

See [Query indexes](17-database-performance.md#query-indexes) for the ordered reads, retention predicates and optional prefix lookups. Measure both read and write costs.

### Job Queue Atomicity

Use the shipped queue for production. A simplified select followed by an unconditional update can claim delayed work or replace a newer lease. PostgreSQL uses a priority-ordered locking claim with SKIP LOCKED and UTC database time. SQLite selects an eligible candidate and conditionally updates it with bounded retries. Apply due times, served definitions and concurrency controls before limiting candidates.

A job can be delivered again after a crash or expired lease. Pass the original attempt and start stamp back to heartbeat and acknowledgement methods, respect superseded results, and make external effects idempotent. Keep job publication after the workflow transaction commits. For fast paths in custom adapters, see [Database performance](17-database-performance.md).
