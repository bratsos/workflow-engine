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

- If the project has none yet: use **Prisma 7**. Prisma 6 receives only security patches until 2026-11-19 (https://www.prisma.io/docs/orm/release-status).
- **The standard CI suite pins Prisma 8 release candidates.** For the same setup, use `prisma@8.0.0-rc.29` with `@prisma/orm-postgres@8.0.0-rc.21` or `@prisma/orm-sqlite@8.0.0-rc.21`. The PostgreSQL target needs Node 22.18+/24.11+/26+, TypeScript 5.9+ and PostgreSQL 15+; see the Prisma 8 SQLite section for that target's tested Node floor.
- **SQLite works on Prisma 6, 7 and 8.** On Prisma 8, `fromPrisma8(db)` reads `contract.target`; pass `{ databaseType: "sqlite" }` to SQLite-aware adapters, with no new option to `fromPrisma8`.
- **Prisma 6/7 SQLite uses a converted copy of the complete shipped schema.** Use the clean-room converter and exact installs in the [Prisma Setup guide](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#2-sqlite-setup-prisma-6-7-and-8): Prisma 6.19.3 uses the native client with `connection_limit=1`; Prisma 7.10.1 uses `@prisma/adapter-better-sqlite3`.
- `npx prisma` without a local `prisma` dependency runs Prisma 8. In a 6 or 7 project, make sure `prisma` is a local dependency before running any `npx prisma` command.
- Prisma 8 has no `generate`, `migrate dev` or `db push`; do not suggest them there.

## ⚠️ Pre-Setup Checklist

Before creating persistence instances, verify your Prisma schema:

- [ ] `WorkflowRun` model exists with `duration` field (not `durationMs`) and a `version` field for optimistic concurrency
- [ ] `WorkflowStage` model exists with `duration` field (not `durationMs`), `version`, and `attempt` fields
- [ ] `WorkflowLog` model exists (required for `ctx.log()`)
- [ ] `WorkflowArtifact` model exists (required for stage outputs)
- [ ] `WorkflowAnnotation` model exists (required for `kernel.annotations` / `ctx.annotate()`)
- [ ] `WorkflowStep` model exists (required by `createPrismaStepLedger` / `ctx.step.*`; part of `EnginePrismaClient` since 1.0)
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
| `PrismaClient is not assignable to EnginePrismaClient` (a wall of them) | A required delegate is missing, after 1.0 almost always `workflowStep` | Add the model, run `prisma generate` |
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
- **`WorkflowPersistence`** -- `PersistenceCore` plus a `withTransaction` whose callback receives the full `WorkflowPersistence` surface. Since 1.0 it is nothing more than that: the pre-1.0 `ArtifactPersistence` methods (`saveArtifact`, `loadArtifact`, `saveStageOutput`, ... -- replaced by the `BlobStore` port, see [03-runtime-setup.md](03-runtime-setup.md)) and the eight legacy query methods (`getRunsByStatus`, `claimPendingRun`, `getStageById`, ...) are no longer part of the contract. The built-in adapters still carry them as plain class methods.

**New implementers only need `PersistenceCore`**; a custom adapter is checked by `persistenceConformanceSuite` (see "Conformance suites" below).

### PersistenceCore (what the kernel actually calls)

```typescript
interface PersistenceCore {
  withTransaction<T>(fn: (tx: PersistenceCore) => Promise<T>): Promise<T>;

  // WorkflowRun operations
  createRun(data: CreateRunInput): Promise<WorkflowRunRecord>;
  updateRun(id: string, data: UpdateRunInput): Promise<void>;   // version increments on every call, regardless of expectedVersion
  getRun(id: string): Promise<WorkflowRunRecord | null>;
  getRunStatus(id: string): Promise<Status | null>;
  getStuckRuns(stuckSince: Date): Promise<WorkflowRunRecord[]>;
  listRunsForPurge(cutoff: Date, statuses: readonly PurgeableRunStatus[], limit: number): Promise<PurgeableRun[]>;   // run.purge: terminal runs finished at or before cutoff, oldest first, with their stage record ids
  deleteRun(id: string, cutoff: Date, statuses: readonly PurgeableRunStatus[]): Promise<boolean>;   // run.purge: the run and what cascades from it (stages, logs, artifacts, annotations, and workflow_steps through the cascade; not outbox_events, which has no foreign key), in one atomic statement and only while the run still matches listRunsForPurge(cutoff, statuses); returns whether it deleted, so a missing id or a reopened run gives false
  claimNextPendingRun(options?: {
    now?: Date;                                                 // the kernel clock's time, written as startedAt/updatedAt
    serves?: readonly ServedDefinition[];                       // definition versions this build serves; omit to claim any run
  }): Promise<WorkflowRunRecord | null>;                        // atomic FOR UPDATE SKIP LOCKED claim

  // Definition versioning (1.0). An adapter with no versioning tables
  // returns false / null / [] here and ignores `serves`; the engine then
  // behaves exactly as it did before versioning existed. See
  // 13-definition-versioning.md.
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
  moveOutboxEventToDLQ(id: string): Promise<void>;  // clears a legacy stamp and claim when moving to DLQ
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

A version mismatch belongs to the worker that declined the job. The kernel releases its idempotency key because a host serving the pinned version can receive the same attempt. To recover a refusal cached by an older host, check `options.canReplay?.(result)` on a completed record. If it returns `false`, atomically replace the exact record you read with an in-progress acquisition. Only the winner returns `"acquired"`. Preserve normal replay when the predicate is absent or returns `true`.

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

`JobQueue` is the same shape as the kernel's `JobTransport` port; the built-in
adapters satisfy both. The single-job `enqueue` is no longer on the port
(`enqueueParallel([job])`); the built-in adapters keep it as a plain method.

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
  getJobsByWorkflowRun(workflowRunId: string, options?: { includePayload?: boolean }): Promise<JobRecord[]>;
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
  the insert (which also collapses duplicates a pre-1.0 schema may already hold);
  the new row therefore has a new `id`. `run.rerunFrom` and `run.reapStuck`'s
  PENDING-without-job recovery sweep both re-enqueue stages that still carry a
  terminal job row from a previous execution, so an implementation that inserts
  unconditionally either accumulates duplicates or fails against the unique.
- **`deleteByRunAndStages` retires rows outright.** `run.rerunFrom` calls it for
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

Fairness is materially more expensive on a deep queue -- the claim joins the
candidate rows against a per-group count of everything RUNNING, where the
default statement stops at the first index entry -- which is why it is opt-in
and off by default. On a shallow queue it is free. It is PostgreSQL only;
constructing a SQLite queue with `fairness` throws at wiring time rather than
silently ignoring it.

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
  logCall(call: CreateAICallInput): void;
  logBatchResults(batchId: string, results: CreateAICallInput[]): Promise<void>;
  getStats(topicPrefix: string): Promise<AIHelperStats>;
  isRecorded(batchId: string): Promise<boolean>;
  // Optional: the rows under a prefix, oldest first, with every cost figure
  // (cost, estimatedCost, reportedCost, costSource, servedBy, cachedInputTokens,
  // reasoningTokens) as recorded. The built-in adapters implement it.
  listCalls?(topicPrefix: string): Promise<AICallRecord[]>;
}
```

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
  clear(stageRecordId: string): Promise<void>;
  /** Optional: delete every row of the stage record except `keepStepIds`. A ledger without it falls back to `clear`. */
  clearExcept?(stageRecordId: string, keepStepIds: string[]): Promise<void>;
}
```

`StepRecordPatch` (`status`, `attempt`, `leaseExpiresAt`, `deadlineAt`, `result`,
`error`, `waitState`) follows one rule for every field: a key that is absent, or
present holding `undefined`, leaves that column alone; any other value,
**`null` included**, is written. `{ result: null }` therefore records "completed
with no value" and must overwrite whatever the row held. A ledger that skips
nullish values replays the previous attempt's result forever, which is exactly
what the bundled Prisma ledger did before 1.0.0-alpha.10;
`stepLedgerConformanceSuite` holds any implementation to the rule, and to
`compareAndSet` with and without a pinned `attempt`. `claim` on Postgres must
not raise a unique violation on a replay (it aborts a consumer's enclosing
transaction); `PrismaStepLedger` inserts through
`createMany({ skipDuplicates: true })` and reads the row back.

The kernel wraps whatever ledger it is given with the claim-check spill
(`spillThresholdBytes`, see [15-large-payloads.md](15-large-payloads.md)), so
the port itself never sees a result above the threshold.

## BlobStore Interface

```typescript
interface BlobStore {
  put(key: string, data: unknown): Promise<void>;
  get(key: string): Promise<unknown>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}
```

Stage outputs and replay inputs are read from the blob store by **every process
that executes or polls a run**, so the store must be shared across them.
`createPrismaBlobStore(prisma)` makes Prisma that shared store without object
storage (the optional `WorkflowBlob` model below); it needs only the
`workflowBlob` delegate, not a change to `EnginePrismaClient`. A replay whose
blob store lacks a completed stage's output fails naming the blob key and the
shared-store requirement.

## Prisma Schema

The authoritative copy of this schema lives in the package [README](../../../README.md#getting-started) and in `prisma/schema.prisma`. If this block and the README ever disagree, trust the README / `prisma/schema.prisma`.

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

  // The definition version this run is pinned to. NULL means the run was
  // created before the consumer migrated to definition versioning: it is
  // claimable and executable by any host, exactly as before. See
  // `workflow_definitions` for the structure the version identifies.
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
  // and a page is one index range scan with no sort node. These replace
  // the bare @@index([status]) / @@index([workflowId]): a composite whose
  // leading column is the same serves every lookup the single-column
  // index served.
  @@index([createdAt(sort: Desc), id(sort: Desc)])
  @@index([status, createdAt(sort: Desc), id(sort: Desc)])
  @@index([workflowId, createdAt(sort: Desc), id(sort: Desc)])
  @@index([tenantId, createdAt(sort: Desc), id(sort: Desc)])
  // The claim: status = 'PENDING' ORDER BY priority DESC, "createdAt" ASC
  // LIMIT 1 FOR UPDATE SKIP LOCKED, run maxClaimsPerTick times per tick
  // per host. The same shape job_queue already indexes, and it needs its
  // own: the (status, createdAt DESC, id DESC) index above cannot serve it
  // because priority is not in it, so the claim reads every PENDING row
  // and top-N sorts it. Measured on Postgres 16, 300k runs / 60k pending:
  // 11.8-15.1 ms before, 0.008-0.022 ms after, for 9 MB of index.
  @@index([status, priority(sort: Desc), createdAt])
  // Definition versioning. The first serves a lookup narrowed to one
  // version with no workflow. The second is the narrow stand-in for the
  // @@index([status]) the list orderings above replaced -- a status count
  // runs index-only off it (3.3 ms at 60k rows, against a heap scan) --
  // and it also narrows the version-filtered claim. It does NOT cover
  // `run.listVersions`: that handler passes no status filter and its
  // aggregate asks for a MIN(createdAt) the index does not carry, so all
  // three of its shapes plan a parallel sequential scan whatever is here.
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
  @@index([status])
  @@index([nextPollAt])
  @@map("workflow_stages")
}
```

`attempt` counts the executions of this stage row: 0 for the original execution, incremented by each job retry and by each `run.redrive` / `run.rerunFrom` that reopens or recreates the stage. Annotations written by `ctx.annotate(...)` during a stage inherit its `attempt` value so a later query can distinguish decisions made on different attempts of the same logical stage.

### WorkflowStep Model

```prisma
model WorkflowStep {
  id            String   @id @default(cuid())
  stageRecordId String
  // Foreign key "workflow_steps_stageRecordId_fkey" ON DELETE CASCADE, so
  // deleting a stage record, or the run above it, removes its ledger rows
  // instead of orphaning them. A table created from an earlier 1.0 alpha
  // lacks it -- the 0.13 -> 1.0 guide has the guarded ADD CONSTRAINT.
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
  // found from the row after a crash. NULL for wait/signal/sleep rows and
  // for rows written before 1.0.0-alpha.9.
  externalKey    String?
  result        Json?
  error         String?
  waitState     Json?
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt

  @@unique([stageRecordId, stepId])
  @@index([stageRecordId])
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

  @@index([workflowRunId])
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
  @@index([workflowRunId, createdAt])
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

  // One job row per stage per run. `run.redrive` retires the rows of the
  // stages it replaces or reopens, and every enqueue path is idempotent on
  // this pair, so
  // the invariant is declared here rather than left implicit. Adding it to
  // an existing database requires collapsing any duplicate rows first --
  // see the 0.13 -> 1.0 migration guide.
  @@unique([workflowRunId, stageId])
  // The dequeue: status = 'PENDING' ORDER BY priority DESC, "createdAt" ASC
  // LIMIT 1 FOR UPDATE SKIP LOCKED. This replaces the bare
  // @@index([status, priority]) -- a composite whose leading columns are
  // the same serves every lookup that one served. Carrying the createdAt
  // tiebreak is what removes the sort node: without it a deep queue reads
  // and sorts every PENDING row on every claim (measured on Postgres 16,
  // flat priorities: 0.55 ms at 1,000 ready rows, 26.7 ms at 50,000; with
  // it, 0.03 ms and 0.04 ms -- flat with depth).
  //
  // It costs more on disk than the index it replaces, and the reason is
  // worth knowing: (status, priority) is almost entirely duplicate keys,
  // which btree deduplication collapses, while adding createdAt makes
  // every key distinct. Measured at 150,000 rows: 1 MB -> 10 MB.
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

`@@unique([workflowRunId, stageId])` is required as of 1.0.0-alpha.7. Adding it to
an existing database fails while duplicate rows are present; collapse them first
(keep the newest row per pair) -- the [0.13 -> 1.0 guide](../migrations/migrate-0.13-to-1.0.md#database-checklist) has the SQL.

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
  pruneTerminal Boolean   @default(false)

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

Events commit with their state changes. Events are delivered at least once while retries remain. Delivery can duplicate whenever the sink effect happens without a durable acknowledgement. Examples include a crash or write error after acceptance, an emit in flight at expiry, a sink that commits and then rejects, and partial plugin success. Deduplicate using the outbox `eventId` supplied to the sink or plugin. `workflowRunId` and `sequence` order events within a run, but are not a permanent identity: after an operator deletes the newest outbox rows, the Prisma store can reuse a sequence. Failures exhaust the retry budget and move the event to the DLQ; `plugin.replayDLQ` makes it eligible again. The engine’s progress never depends on the sink. Age-based purge leaves outbox rows. Targeted purge deletes them and `engine.prune` removes old published events of terminal runs. For a purged run, a flush skips a live claim until it completes or expires, skips published rows, and skips dead letters until replay; only an operator removes rows with SQL. Claims are stored in `deliveryClaim`, not `publishedAt`; custom adapters must implement the four delivery methods above. Claim via a bounded page of run heads, return each acquired row with its persisted retry count, and mark uncommitted transaction views with `outboxDeliveryDeferred: true` for a later root flush. See 03-runtime-setup.md for expiry, ordering and upgrade boundaries.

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
  cost          Float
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

// SQLite - uses optimistic locking instead of FOR UPDATE SKIP LOCKED
const persistence = createPrismaWorkflowPersistence(prisma, {
  databaseType: "sqlite"
});
const jobQueue = createPrismaJobQueue(prisma, {
  databaseType: "sqlite",
  workerId: "my-worker-id"  // optional
});
```

`PrismaWorkflowPersistence`, `PrismaJobQueue`, `PrismaAICallLogger`, `PrismaStepLedger` and `createEnumHelper` do not accept `prisma: any`. They require a structural `EnginePrismaClient` shape (a type exported from `@bratsos/workflow-engine/persistence/prisma`, which you rarely need to write by name). Any real Prisma-generated client (6.x or 7.x) satisfies it automatically; a Prisma 8 client has no delegates, so `fromPrisma8(db)` returns one that does (its type extends this shape, with the raw members required). The shape only requires the delegates the adapters actually call plus optional `$transaction`/`$queryRaw`/`$queryRawUnsafe`/`$executeRaw`/`$Enums`. The required delegates are exactly: `workflowRun`, `workflowStage`, `workflowStep`, `workflowLog`, `workflowArtifact`, `workflowAnnotation`, `outboxEvent`, `idempotencyKey`, `jobQueue`, `aICall`; `workflowDefinition` is optional (its absence turns definition versioning off rather than failing to start), and `createPrismaBlobStore` needs only `workflowBlob`. **A wall of `PrismaClient is not assignable to EnginePrismaClient` errors means one of those models is missing from your schema** (after an upgrade to 1.0 it is almost always `WorkflowStep`): add the model, run `prisma generate`, and the error goes away. The only other visible effect is on hand-written mocks/fakes: a `PrismaClient`-shaped test double missing a delegate the adapter actually calls fails to typecheck, where it previously compiled silently under `any`. No runtime behavior change.

If your schema names the status enum differently (for example `WorkflowStatus`, with or without `@@map`), pass it: the Postgres claim path casts with `::"<name>"` (since 0.11) and fails with `42704 type "Status" does not exist` otherwise. The persistence also accepts a `now` clock; the raw claim statement binds that clock's reading as an ISO string (converted with `AT TIME ZONE 'UTC'`) instead of `NOW()`. The job queue accepts `now` too, but on PostgreSQL the lease stamps (`lockedAt`, `startedAt`) come from the database clock and `staleLeaseThresholdMs` is measured there; `now` only feeds the SQLite dequeue and the timestamps written outside the raw statement.

```typescript
const persistence = createPrismaWorkflowPersistence(prisma, {
  statusEnumName: "WorkflowStatus",   // default "Status"
  now: () => clock.now(),             // default () => new Date()
  definitionVersioning: undefined,    // unset: detect from the generated client, then confirm against the database once
});
```

Definition registration requires `$executeRaw` on injected clients. Keep `@@map("workflow_definitions")` and its shipped column names: the raw SQL does not support remapping that table or its columns.

`definitionVersioning` is the escape hatch that skips both checks: `false` for a client whose schema carries the models against a database deliberately left unmigrated, `true` for a model surface the structural detection cannot see (a hand-written wrapper, a proxy). Left unset, the client is checked synchronously for a `workflowDefinition` delegate and the database is confirmed once, lazily, through a catalogue read (`to_regclass` / `pg_attribute` on Postgres, `sqlite_master` / `pragma_table_info` on SQLite) that answers "absent" instead of raising, so it cannot abort a transaction the kernel is running inside.

## Database Type Options

The Prisma implementations support both PostgreSQL and SQLite:

| Database | Locking Strategy | Use Case |
|----------|-----------------|----------|
| `postgresql` (default) | `FOR UPDATE SKIP LOCKED` | Production, multi-worker |
| `sqlite` | Transaction-based claiming; Prisma 8 serializes writes per root client | Development, one process per file |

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
  now?: () => Date;             // SQLite dequeue and non-raw writes only; Postgres lease stamps use the database clock
  fairness?: JobQueueFairness;  // Postgres only; see "Per-group fairness"
}

interface PrismaStepLedgerOptions {
  databaseType?: DatabaseType;  // "sqlite" keeps the create-and-catch claim; Postgres uses createMany({ skipDuplicates: true })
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

As of 1.0.0-alpha.7 / host-node 0.4.4, `createNodeHost(...).start()` offers its
`workerId` to the transport (`JobTransport.adoptWorkerId`, optional on the port).
So:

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

A SQLite file belongs to the Prisma major that created it: Prisma 6 stores `DateTime` as integer epoch milliseconds, Prisma 7 and 8 as ISO text, and SQLite orders every integer before every text value, so a date comparison between the two is decided by the type. Read through another major, a Prisma 6 file made `listRunsForPurge` return a run completed a moment ago (retention would delete it), `getStuckRuns` return a run updated a moment ago (`run.reapStuck` would fail it) and `getSuspendedStages` return a stage not due for an hour; a Prisma 7 file read through Prisma 6 never returned a stage whose deadline had passed. Use one Prisma major per file. The SQLite adapters enforce the integer/text half of this and fail closed: `PrismaWorkflowPersistence`, `PrismaJobQueue`, `PrismaStepLedger`, `PrismaAICallLogger` and the console read port check before every method (the blob store compares no dates). The check is one statement through the client's tagged `$queryRaw`, or `$queryRawUnsafe` when that is all it has: the oldest and newest stored value of every date column an index leads with (`workflow_runs.createdAt`, `outbox_events.publishedAt` and `dlqAt`, `workflow_stages.nextPollAt`, `job_queue.nextPollAt`), the date of one row of each table no run implies (`job_queue.createdAt`, `outbox_events.occurredAt`, `idempotency_keys.createdAt`, `ai_calls.createdAt`), and a `Date` as the client binds it; it compares numeric INTEGER and REAL as the same class (including better-sqlite3's `unixepoch-ms`), and compares the form when both are text (digits replaced, so Prisma 7's `+00:00` differs from Prisma 8's `Z`). Outcomes: a foreign class or form throws `SqliteDateStorageError` (`code: "SQLITE_DATE_STORAGE_MISMATCH"`, `kind` `"class"` or `"form"`, `column`) before reading or writing, and the next call checks again (a refusal is not remembered, so a fixed file runs without a restart); a date in SQLite's own form (`2026-11-18 06:30:09`, written by `CURRENT_TIMESTAMP`, `datetime('now')` or the Prisma 6/7 `createdAt` column default when an insert leaves the column out; never by the engine) anywhere in an indexed date column (a walk of one index seek per stored day) throws it with `kind: "sqlite-timestamp"` and `recovery`, the statement that rewrites those rows: Prisma 6 `UPDATE "workflow_runs" SET "createdAt" = CAST(ROUND((julianday("createdAt") - 2440587.5) * 86400000) AS INTEGER) WHERE typeof("createdAt") = 'text' AND substr("createdAt", 11, 1) = ' '`, Prisma 7 `UPDATE "workflow_runs" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt") WHERE substr("createdAt", 11, 1) = ' '`, Prisma 8 the same with `%fZ`; run it for each date column other SQL writes, then retry; dates all of this client's class and form pass, remembered for the client (not when a Prisma 8 root's connection is inside a transaction the consumer opened, whose uncommitted rows the check saw); no stored date at all runs the call and checks again on the next one (safe: every table is sampled or belongs to a run whose date is read, so no row exists that the call could compare); a check that fails (database error, missing table) throws `SqliteDateStorageUnverifiedError` (`reason: "probe-failed"`, the original rejection as `cause`), runs nothing, and the next call checks again. The message uses `Unprintable error` when the rejection cannot be formatted. A client with neither raw read throws `SqliteDateStorageUnverifiedError` (`reason: "no-raw-query"`) on every call. Refused in all six cross directions, on real files, for every adapter, the console and both hosts, cold and with a process that had started on the empty file before the other major wrote. Prerequisite: one Prisma major per file, also while it is empty: two majors starting on an empty file cannot be told apart until one writes; after that, the other refuses on its next call. Cost: one statement until a check is conclusive, p50 under 0.5 ms with 100,000 rows per table. `createNodeHost(...).start()` rejects with either error before it installs anything (a `stop()` during the check cancels the start), and the serverless host's entry points check on every call (through the optional `JobTransport.verifyStorage()`). Not seen: the other ISO form (`+00:00` among `Z`) on rows strictly between the oldest and newest of an indexed column, and rows of a sampled table other than the one read, SQLite's own form included; such a row is seen, and the file refused, once it becomes the oldest, newest or read row (for example after `run.purge`). The other date columns are not read at all (`workflow_runs.updatedAt`, `startedAt` and `completedAt`, every `workflow_stages` date but `nextPollAt`, `job_queue.lockedAt`, `startedAt` and `completedAt`, and every date column of other tables): another form there, such as SQLite's `CURRENT_TIMESTAMP` text in `workflow_runs.updatedAt`, passes the check, and a filter on that column then compares by storage type. For a major switch, follow the [SQLite major-switch procedure](https://workflow-engine.dev/persistence/prisma-setup#switching-sqlite-prisma-majors). A drained file has no unpublished events or live delivery claims, and dead letters have been resolved or explicitly selected for deletion. The procedure then purges runs and clears the outbox, idempotency and AI tables. The linked procedure checks for orphaned jobs and for TEXT-affinity files before switching to a numeric writer, including 8 → 7 → 6. Apply SQLite schema changes in a separate process with all engine clients closed. A probe that never settles keeps operations sharing the client pending.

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

Like a Prisma 6 or 7 `tx`, the result has no `$transaction`: no nested transactions, and `enqueue` and `enqueueParallel` throw. To enqueue inside the transaction, use `workflow_engine_enqueue` (see [installation and upgrade](#transactional-enqueue-from-sql-postgresql)) through the transaction's raw lane, which takes strings, numbers and booleans and rejects a `Date` or an array, so the input goes in as JSON text:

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

The Prisma 8 SQLite wrapper queues every engine write made through one root client; root reads remain available. Several root clients of one file in one process (a `fromPrisma8(db)` over each of several `db` objects) share one write queue, keyed by the file `PRAGMA database_list` reports, so symlinked and relative paths join it too. A queued write that waited behind another first yields to the event loop, so timers keep firing during a burst. Each autocommit write first holds back the other roots' reads in flight, as described below for commits; an adapter transaction does so only at its commit, so its callback can read through another root of the file. A write through another root inside a transaction's callback waits for that transaction (SQLite has one writer) and fails it with `P2028` at its deadline; use the transaction client. A raw `BEGIN` left open on a root before its first adapter call makes engine writes on that root wait for it, for at most 5 s, and then fail with a busy error. On another root of the file they wait only while it can hold their commit back: on a rollback journal for as long as it is open, in WAL only once it has written (a read-only one blocks no writer there). Held engine writes wait without blocking the event loop and resume in call order; a statement of that transaction that may write first waits for the engine write in progress, so it never meets one between the check and its commit. The error names the connection: `the SQLite root connection is inside a transaction ...` for the write's own root, `another SQLite root connection of this process on the same file ...` for another root. Closing a client (`db.close()`) ends its raw transaction, so writes waiting on it go at once, and removes its root from the file's queue; the file keeps the queue until the writes queued on it, a `$transaction` included, have run, so a root opened meanwhile still waits behind them. Three cases are not coordinated, as before this queue: a database `ATTACH`ed to a root under another root's file name (it is keyed by its main file only), your own `db.transaction(...)` on any root, and a read your code iterates on another root and pauses: on a rollback-journal file an engine write then waits the busy timeout synchronously and fails `database is locked`. Use WAL for those. A consumer's direct `db.transaction(...)` call is outside that queue and can still contend with an engine write. On Prisma 8 such an engine call through the root client waits up to the root connection's `busy_timeout` (5 s by default) and then fails with a transient SQLite busy error. A failed root write leaves nothing behind, and every later root write commits: a root statement that is not provably a read (`SELECT`, `VALUES`, `EXPLAIN`, or `WITH` ending in `SELECT` or `VALUES`) waits in the root write queue, and only its turn in the queue runs it, inside `BEGIN IMMEDIATE` when it returns rows, through the driver's `execute` when it returns none, and as it is when it is a `PRAGMA` that returns rows (none of SQLite's opens a write transaction). A root read that fails this way at its first step is a limit of the Prisma 8 SQLite driver: `node:sqlite` does not reset that statement, the adapter cannot reach it, and it stays active on the root connection until it is garbage collected (within milliseconds under steady root traffic; after seconds, or not until the next collection, in an idle process). Until then, with a rollback journal the root holds its read lock, so other connections, the adapter's own `$transaction` connections included, cannot commit (they fail busy after their own timeout) while root writes still commit; in WAL the root reads a stale snapshot, its writes fail with `SQLITE_BUSY_SNAPSHOT` (errcode 517) once another connection has committed, and checkpoints are held back. No write is acknowledged and then lost. The driver also hands every root read's rows over one at a time across microtasks, holding the read lock in between (a read of one row for 17 microtasks, about 14 more per row, whatever the row width). So on a rollback-journal file an adapter transaction (`$transaction`, the kernel's transactions, a `createMany` split into chunks) waits before its commit for the root reads in flight, and root reads that start meanwhile wait for that commit; without this its COMMIT on another connection of the same process waited its busy timeout synchronously and failed with `Transaction commit failed`. Root reads therefore stay available except while such a commit waits, and WAL files skip the wait (when reads are in flight the adapter reads `PRAGMA journal_mode` at that commit, so a mode changed later is followed). In WAL, a root write that fails `SQLITE_BUSY_SNAPSHOT` because a root read in flight still holds an older snapshot waits for those reads and runs once more. Every one of these waits is bounded, and none waits on a read that is not moving. The wrapper's own reads are waited for up to 5 s (the default busy timeout); the commit then gets only what is left of those 5 s, so it fails no later than it would without the wait. A read that your code iterates (`for await` over `db.orm`, `db.query`, or an iterator you leave unfinished) is waited for only while it keeps handing over rows: once a whole event-loop turn passes without a row, its consumer holds it, perhaps while awaiting this very write, and the write goes ahead at once. A write you await inside such a loop is therefore not delayed by the loop's read; on a rollback-journal file an adapter transaction committed under a read your code holds open fails with `Transaction commit failed` after the busy timeout, as it would without the wrapper (finish or `return()` the iterator, or use WAL). Each wait releases the reads it held back when it ends, whatever its outcome, so one stuck caller never stops the others. A consumer's own `db.transaction(...)` is outside this: on a rollback-journal file its COMMIT fails with `Transaction commit failed` when a root read is in flight in the same process. Concurrent work in one process with your own transactions needs WAL. This covers every statement on the client's root connection, whatever API sends it: the wrapper, `db.orm`, `db.sql`, `db.query`/`db.execute` with `db.raw`, and prepared statements. The wrapper takes over the root driver of the client you pass (`db.runtime().driver`, which Prisma 8 rc.21 does not type) at its first call, not when it is built, so `db.connect()` before or after `fromPrisma8(db)` behaves as without it. Statements you send through `db.orm`, `db.sql`, `db.query` or `db.execute` before that first call are not coordinated. A read from then that is still returning rows is not counted: on a rollback-journal file an adapter commit then fails with `Transaction commit failed` after the busy timeout, and in WAL the engine's write fails `SQLITE_BUSY_SNAPSHOT`, as without the wrapper. Neither is a read you start inside a transaction opened then and still hold after its `COMMIT`: an engine write during it fails after the busy timeout (`Transaction commit failed` on a rollback journal, `database is locked` in WAL), as without the wrapper. A write sent then runs at once, outside the write queue, as without the wrapper. A `BEGIN` or `SAVEPOINT` sent then runs, and is handled as described below. The driver is shared by every wrapper and every copy of the engine over that client: a read through any of them is counted as above, and a statement that may write runs in the wrapper's write queue, one at a time with the engine's. A root write that returns rows also holds root reads back until it commits, so no read sees rows that a failed COMMIT then takes back. Opening a transaction on the root (`BEGIN` or `SAVEPOINT`, through the wrapper, `db.execute` or `db.query`) is refused with `fromPrisma8: BEGIN on the root ... Use $transaction`, because other callers' writes would join it: use `$transaction(...)` or `db.transaction(...)`, where savepoints are allowed. Ending one (`COMMIT`, `END`, `ROLLBACK`, `ROLLBACK TO`, `RELEASE`) is never refused. The wrapper reads the root connection's transaction state from the connection itself when it takes the driver over, and again after each of your statements while the root is in a transaction it did not open. Such a transaction can only come from a `BEGIN` or `SAVEPOINT` sent before the first adapter call. While it lasts, the statements you send through `db.execute` and `db.query` run inside it as they would without the wrapper; raw statements through the wrapper (`$executeRaw`, `$executeRawUnsafe`) count as engine writes, so send yours through `db.execute`. Every engine write (each adapter call on the root, each `$transaction`, each `kernel.dispatch`) waits for it to end, for at most 5 s. If it has not ended by then, the write fails with a busy error (`code: "SQLITE_BUSY"`): `fromPrisma8: the SQLite root connection is inside a transaction this adapter did not open ...`. An engine write never joins your transaction, so your `ROLLBACK`, or closing the client without `COMMIT`, never takes back a write the engine acknowledged. If a future Prisma 8 build has no such driver, the wrapper logs one warning (`fromPrisma8: this Prisma 8 build exposes no root driver ...`) and sees only its own reads: reads through `db.orm` or `db.query` then make an adapter commit fail on a rollback-journal file as described for your own transactions, writes sent there are not queued with the engine's, and raw transaction control through `db.execute` is not refused. It needs another connection to keep the root from reading for longer than the root's busy timeout: with a rollback journal, by holding the file's `EXCLUSIVE` or `PENDING` lock (`BEGIN EXCLUSIVE`, or a commit waiting for readers), not by an open transaction that has written, which leaves readers alone; in WAL, by holding the file in exclusive locking mode. The engine's own transactions in one process did not cause it in testing. Keep the default 5 s busy timeout or longer, prefer WAL, and keep other processes and tools off the file. Always build transactional ports over the passed transaction client. A root write or transaction from another caller waits for the active transaction and then runs, whether that transaction commits or rolls back. An adapter call made from inside a transaction's own callback belongs to it: it is rejected with `P2028` once that transaction rolls back, at the deadline if the callback is waiting on it. A `$transaction` started inside a callback, on that root client or on another root of the file, belongs to it too: it waits for the outer transaction, is rejected with `P2028` (`Transaction rolled back before an outer adapter write could run`) when that transaction rolls back at its deadline, and neither commits. Never start one there. A callback that enters an external `AsyncResource` loses that link, so its root write runs after the rollback and persists; use the transaction client for anything that must roll back with the transaction. On Prisma 6/7, the adapters serialize root writes through one client and observe its native SQLite transaction lifecycle after they are constructed, so a transaction opened on that client takes a turn in the same queue; create the root ports before starting consumer transactions. On SQLite on Prisma 6 and 7, `maxWait` does not bound the time a raw transaction waits in that queue; everything ahead of it has a deadline. Direct writes through an unwrapped consumer client remain the consumer’s responsibility: on Prisma 7 one made during an open transaction runs on that transaction's connection and goes with its rollback. Calling a root port inside a raw `client.$transaction(fn)` used to commit with that transaction on Prisma 7 by accident of the shared connection; it now fails with `P2028` after 5 s while the adapter write persists alone. Build ports over `tx`. Run one process per SQLite file. Multiple processes sharing a SQLite file are unsupported; use PostgreSQL for production or multi-process deployments. SQLite has no `statement_timeout`, and the console cannot cancel an SQLite query with `statementTimeoutMs`. The SQL enqueue function described below is PostgreSQL-only.

Change `journal_mode` on a database the engine is using only through the wrapped client's root connection, after the adapter's first call and outside a `$transaction` callback (sent from inside one, the statement waits for that transaction and times out). In the SQLite that `node:sqlite` ships on Node 22 and 24, a connection that leaves WAL keeps its page cache as of its last read, and its next write then loses rows that another connection committed. The wrapper drops the root connection's page cache, attached databases included, after any root statement that names `journal_mode`, however it is spelled and whichever API sends it (the wrapper, `db.query`, `db.orm`, `db.sql`). A mode change from any other connection or process (the `sqlite3` tool, a plain Prisma 8 client), or sent to the root before the adapter's first call, is not covered: it can lose rows the engine committed, so make it before the engine starts.

Known limitation under Bun: changing `journal_mode` at runtime, or leaving WAL, after the engine has committed a transaction can fail with `database is locked`. Bun's `node:sqlite` `close()` leaves a connection (its locks and WAL membership) open until its statements are collected, and the Prisma 8 driver gives each transaction a connection of its own. Staying in one journal mode is unaffected; set it before the engine starts.

Use this contract for a fresh Prisma 8 file. For an existing file, follow the [SQLite major-switch procedure](https://workflow-engine.dev/persistence/prisma-setup#switching-sqlite-prisma-majors).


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

// Deprecated aliases (use Status instead)
type WorkflowStatus = Status;
type WorkflowStageStatus = Status;
type JobStatus = Status;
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
  definitionVersion: string | null;   // null for a run created before the migration; claimable by any host that holds its workflow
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

For non-Prisma databases or testing. Target `PersistenceCore` -- it is what the kernel actually calls. Since 1.0 that includes `listRunsForPurge` / `deleteRun` (`run.purge`), the four definition-versioning methods (an adapter without the schema returns `false` / `null` / `[]` and ignores `serves`), `claimNextPendingRun`'s `serves` option, and `getSuspendedStages`'s `{ limit, serves }` -- the adapter must order oldest `nextPollAt` first and cap at `limit`, or the poller's `maxChecks` window fills with rows it cannot act on:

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

Delivery uses a separate claim statement which seeks to the first live event of each run, then seeks strictly past the run. It skips runs with live leases and resumes after the last run claimed by that adapter instance. SQLite uses the same sequence index to list unpublished events. The claim and inspection accept either raw-read method. On SQLite the adapter checks date storage before either operation, and before owner verification or acknowledgement. `stats-query-plans.test.ts` verifies stats, claims and owner-guarded writes as an ordinary PostgreSQL role and checks SQLite plans. It covers 0, 10,000 and 100,000 rows, stale statistics, dense and wide backlogs, and live claims.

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

The same file installs and upgrades. It is idempotent and drops nothing:
it creates the nine-argument overload, then replaces the released
seven-argument function in place, which keeps that function's owner, ACL
and the views or wrappers that depend on it. Table names resolve through
the caller's search path. psql takes a libpq connection string:
remove Prisma-only parameters such as `schema` and `statement_cache_size`,
and select a non-public engine schema with
`PGOPTIONS='-c search_path=<schema>'`.

A new function gets the database's default function ACL, which lets
`PUBLIC` execute it. Existing callers of the seven-argument function keep
their `EXECUTE` access; only roles that pass a tenant or labels need it on the
new overload. To restrict it to an application role, commit the `REVOKE` and
`GRANT` with the install:

```bash
# Omit both -c lines to keep the default ACL.
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction \
  -f node_modules/@bratsos/workflow-engine/sql/enqueue.sql \
  -c 'REVOKE EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text, text, jsonb) FROM PUBLIC' \
  -c 'GRANT EXECUTE ON FUNCTION workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text, text, jsonb) TO app_role'
```

A role that writes the engine tables through column-level grants, rather
than table-wide `INSERT` and `UPDATE`, also needs two column grants before
this file is installed or this engine version is deployed.
Both SQL signatures write these columns, even with NULL tenant and labels.
The engine writes `workflowRunId` whenever it completes an idempotency key,
and `tenantId` and `labels` when `run.create` receives them:

```sql
GRANT INSERT ("tenantId", labels) ON workflow_runs TO app_role;
GRANT UPDATE ("workflowRunId") ON idempotency_keys TO app_role;
```

Without them, replays still succeed but a new key fails with SQLSTATE
`42501`. Table-wide grants need nothing.

On a fresh install, run the same two statements for the seven-argument
signature `workflow_engine_enqueue(text, text, text, jsonb, jsonb, integer, text)`
as well. When upgrading, apply the table migrations in the
[migration guide](../migrations/migrate-0.13-to-1.0.md#tenant-attribution-and-sql-enqueue)
first.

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

-- The released signature. It stores NULL tenant and labels.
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
- `(status, priority DESC, createdAt)` on `workflow_runs` and `job_queue` - the run claim and the dequeue, `FOR UPDATE SKIP LOCKED`, flat with depth
- `(createdAt DESC, id DESC)` and its `status`, `workflowId` and `tenantId` prefixes on `workflow_runs` - newest-first listings, keyset paginated
- `(tenantId, createdAt)`, `(workflowRunId)`, `(createdAt)` and `(textExpiresAt)` on `ai_calls` support attribution and retention
- `(workflowRunId)` and `(createdAt)` on `idempotency_keys` - run attribution and key age
- `(definitionVersion)` and `(status, workflowId, definitionVersion)` on `workflow_runs` - version lookups and the version-filtered claim
- `nextPollAt` - for suspended stage polling (`stage.pollSuspended` reads `SUSPENDED` rows with `nextPollAt <= now`, then claims each by moving `nextPollAt` forward with `expectedVersion`; a custom adapter needs the version guard on `updateStage` for two orchestrators to poll safely)
- `workflowRunId` / `stageRecordId` - for stage/log/step lookups
- `dlqAt` on `outbox_events` - the dead-letter view (a partial `WHERE "dlqAt" IS NOT NULL` index is better where you write the migration by hand)

The 0.13 -> 1.0 guide has the `CREATE INDEX CONCURRENTLY` statements and the measurements behind them.

### Job Queue Atomicity

**PostgreSQL** uses `FOR UPDATE SKIP LOCKED` for atomic dequeue:

```sql
UPDATE job_queue
SET status = 'RUNNING', "workerId" = $1,
    "lockedAt" = now() AT TIME ZONE 'UTC', "startedAt" = now() AT TIME ZONE 'UTC',
    attempt = attempt + 1
WHERE id = (
  SELECT id FROM job_queue
  WHERE status = 'PENDING'
    AND ("nextPollAt" IS NULL OR "nextPollAt" <= now() AT TIME ZONE 'UTC')
    -- plus the `serves` predicate on payload._workflowId / _definitionVersion
  ORDER BY priority DESC, "createdAt" ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING id, "workflowRunId", "stageId", priority, attempt, "maxAttempts", payload, "startedAt";
```

The lease stamps come from the database clock, rendered as naive UTC (so
`staleLeaseThresholdMs` is a duration measured there, immune to a host whose
system clock is skewed), and `startedAt` is returned because it is the fence
the worker hands back -- see "Timestamps" and "Fenced acknowledgements" above.

**SQLite** uses optimistic locking with retry:

```typescript
// 1. Find PENDING job
const job = await prisma.jobQueue.findFirst({
  where: { status: "PENDING" },
  orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
});

// 2. Atomically claim it (fails if already claimed)
const result = await prisma.jobQueue.updateMany({
  where: { id: job.id, status: "PENDING" },
  data: { status: "RUNNING", workerId, lockedAt: new Date() },
});

// 3. If count === 0, another worker claimed it → retry
```

Both approaches ensure each job is processed by exactly one worker, even with multiple workers competing.
