---
sidebar_position: 2
title: Custom Adapters
---

# Custom Adapters

If your infrastructure cannot use PostgreSQL/SQLite or Prisma, you can write custom persistence adapters. **workflow-engine** exposes clean interfaces for the persistence layer, the job queue, the step ledger, and the AI logger.

**Aside on the built-in Prisma adapters:** `PrismaWorkflowPersistence`, `PrismaJobQueue`, `PrismaStepLedger` and `PrismaAICallLogger` (the ones you're opting out of by writing a custom adapter) require a structural type (`EnginePrismaClient`) that isn't exported from any public entry point, so you never reference it by name. Any real Prisma-generated client (6.x or 7.x), or a Prisma 8 client wrapped with `fromPrisma8`, satisfies it automatically, since it only requires the delegates the adapters actually call — `workflowRun`, `workflowStage`, `workflowStep`, `workflowLog`, `workflowArtifact`, `workflowAnnotation`, `outboxEvent`, `idempotencyKey`, `jobQueue`, `aICall`, and `workflowDefinition` for definition versioning — plus optional `$transaction`/`$queryRaw`/`$executeRaw`/`$Enums`. The only visible effect is on hand-written mocks: a fake `PrismaClient`-shaped object missing a delegate the adapter calls fails to typecheck. A Prisma 8 client has none of those delegates: `fromPrisma8(db)` returns a client that does and satisfies the same type (see [Prisma 8](./prisma-setup.md#prisma-8)).

---

## Adapter Interfaces

To create a custom adapter, you must implement one or more of the following interfaces from the core package:

### 1. `WorkflowPersistence`
Responsible for storing workflow runs, stage states, logs, outbox events, and idempotency records.

```typescript
import type { 
  WorkflowPersistence, 
  CreateRunInput, 
  WorkflowRunRecord,
  UpdateRunInput,
  CreateStageInput,
  WorkflowStageRecord,
  UpsertStageInput,
  UpdateStageInput,
  CreateLogInput,
  SaveArtifactInput,
  CreateAnnotationInput,
  AnnotationFilters,
  WorkflowAnnotationRecord,
  CreateOutboxEventInput,
  OutboxRecord
} from "@bratsos/workflow-engine";

// Implement this class for your custom database (e.g. MongoDB, DynamoDB, Drizzle, etc.)
class MyCustomPersistence implements WorkflowPersistence {
  // Transaction wrapper
  async withTransaction<T>(fn: (tx: WorkflowPersistence) => Promise<T>): Promise<T> { ... }

  // Workflow Run Operations
  async createRun(data: CreateRunInput): Promise<WorkflowRunRecord> { ... }
  async updateRun(id: string, data: UpdateRunInput): Promise<void> { ... }
  async getRun(id: string): Promise<WorkflowRunRecord | null> { ... }
  async getRunStatus(id: string): Promise<Status | null> { ... }
  async getStuckRuns(stuckSince: Date): Promise<WorkflowRunRecord[]> { ... }
  async claimNextPendingRun(options?: { now?: Date; serves?: readonly ServedDefinition[] }): Promise<WorkflowRunRecord | null> { ... }
  // Retention (run.purge)
  async listRunsForPurge(cutoff: Date, statuses: readonly Status[], limit: number): Promise<...> { ... }
  async deleteRun(id: string, cutoff: Date, statuses: readonly PurgeableRunStatus[]): Promise<boolean> { ... }
  // Definition versioning
  supportsDefinitionVersioning(): boolean { ... }
  async insertDefinitionIfAbsent(...): Promise<...> { ... }
  async getDefinition(workflowId: string, version: string): Promise<... | null> { ... }
  async countRunsByDefinitionVersion(...): Promise<...> { ... }
  // Observability (engine.stats)
  async getActiveWorkStats(now: Date): Promise<ActiveWorkStats> { ... } // optional, see "Active-work stats"

  // Stages
  async createStage / upsertStage / updateStage / getStage / getStagesByRun / deleteStage
  async getSuspendedStages(beforeDate: Date, options?: { limit?, serves?, includeSettlements? }): Promise<WorkflowStageRecord[]> { ... }

  // Logs, annotations, outbox, idempotency
  async createLog / appendAnnotations / listAnnotations
  async appendOutboxEvents / getUnpublishedOutboxEvents / claimOutboxDelivery / isOutboxDeliveryClaimActive?
  async completeOutboxDelivery / failOutboxDelivery
  async markOutboxEventsPublished / incrementOutboxRetryCount / moveOutboxEventToDLQ / replayDLQEvents
  async acquireIdempotencyKey / completeIdempotencyKey / releaseIdempotencyKey
}
```

Points that are easy to get wrong, all covered by the conformance suite:

* **`claimNextPendingRun({ serves })`**: a pinned run is claimable only by a caller presenting its `(workflowId, version)` pair; an *unpinned* run (`definitionVersion` null) only by a caller whose `serves` names its workflow; an empty `serves` claims nothing. Omit `serves` (or pass `"all"`) for the version-blind predicate. Bind the `now` the kernel passes rather than the database's `NOW()`.
* **`getSuspendedStages(beforeDate, { limit, serves, includeSettlements })`** owns both narrowings: oldest `nextPollAt` first, capped at `limit`, and only stages of runs the caller serves. An adapter without a `definitionVersion` column may ignore `serves`. When `includeSettlements` is true, also return `COMPLETED` and `FAILED` stages with a due `nextPollAt`; the poller uses those rows to retry job settlement without executing a stage again.
* **Outbox delivery:** implement `claimOutboxDelivery(limit, claim, now, excludedRunIds, signal?)`, `completeOutboxDelivery(id, claim, now)` and `failOutboxDelivery(id, claim, maxRetries, now)`. `createKernel` rejects an adapter missing any of them. `isOutboxDeliveryClaimActive(id, claim, now)` is optional: the kernel never calls it, and `persistenceConformanceSuite` checks it only when present. Claims must be atomic, unique to the owner, and expire; never claim a later live event of a run while its earlier event remains unpublished. A claim is encoded as an ISO expiry, `|`, and a unique owner. Excluded runs must not be claimed. `completeOutboxDelivery` writes `publishedAt` only for its own claim and an unstamped live row. `failOutboxDelivery` atomically increments retries, clears its own claim, and sets `dlqAt` when the budget is exhausted; return `lost` if ownership or the live state changed. All writes must be indexed by event ID. Rotate service among ready runs so a repeatedly failing head cannot starve a different run. Honor the optional abort signal before starting each additional claim write.
* **Claim selection:** Read a bounded page of run heads. A page can also hold a claimed run's next live events, adjacent and in sequence order; the kernel delivers a run's events one after another and stops the run at its first failure, so `failOutboxDelivery` must release that run's other events under the same claim. Different runs in the page can reach the sink concurrently. `claimOutboxDelivery` must return only rows it now owns: the kernel emits them without reading ownership again. The optional `completeOutboxDeliveries(ids, claim, now)` lets the kernel acknowledge the events accepted together with one call; without it the kernel calls `completeOutboxDelivery` per event. Return the persisted retry count from acquisition. Live or retrying predecessors block successors at claim time. Order is decided at claim time. A replayed dead letter is delivered after later events of its run already claimed or published before replay. After replay, later unclaimed events wait behind it. Skip blocked runs without reading their backlogs.
* **Caller transactions:** Mark an uncommitted view with `outboxDeliveryDeferred: true`. The kernel defers delivery on that view until the application calls the root-client flush after commit.
* **Replay:** `replayDLQEvents` clears `dlqAt`, `retryCount`, any legacy `publishedAt` and the claim. A dead letter no longer blocks later events. Events are delivered at least once while retries remain. Delivery can duplicate whenever the sink effect happens without a durable acknowledgement. Examples include a crash or write error after acceptance, an emit in flight at expiry, a sink that commits and then rejects, and partial plugin success. Deduplicate using the outbox `eventId` supplied to the sink or plugin. `workflowRunId` and `sequence` order events within a run, but are not a permanent identity: after an operator deletes the newest outbox rows, the Prisma store can reuse a sequence. Failures exhaust the retry budget and move the event to the DLQ; `plugin.replayDLQ` makes it eligible again. The engine’s progress never depends on the sink. After age-based `run.purge`, a flush skips a live claim until it completes or expires, skips published rows, and skips dead letters until replay. Targeted purge deletes all outbox events of erased runs. `engine.prune` deletes old published events of terminal runs. The published `persistenceConformanceSuite` checks ownership, expiry, concurrent claims and replay.
* **`listRunsForPurge` / `deleteRun`** back `run.purge`; `deleteRun` must take stages, logs, artifacts and annotations with the run, and must recheck `cutoff` and `statuses` in the delete itself: a run redriven after it was listed stays, and the method returns `false`.
* **Targeted erasure:** Implement `purgeRun`, `purgeJobKeys`, `listArchivedStageRecordIds` and the writer registration methods to support run IDs. `purgeRun` runs in a transaction and deletes the run row last, only while its status and version match the fence, and throws otherwise so the transaction rolls back. With no fence (the run is already gone), it deletes the rows that outlive a run. `beginRunWrite` admits a writer only while the run exists and has not ended, in one statement that waits for a concurrent status change; `refreshRunWrite` renews the lease and reports whether the registration still exists with its lease unlapsed (a lapsed lease is never renewed: erasure may already have seen no writer); `hasRunWriters` counts registrations refreshed within `RUN_WRITE_LEASE_MS`. `beginRunWrite` also takes `endedOk`, which admits a run that has ended unless `run.purge` has marked it for erasure (an idempotency key of command type `RUN_ERASURE_COMMAND` stamped with the run): insert the registration first, then look for the mark, and release the registration when it is there. An adapter that ignores `endedOk` refuses an ended run, and the late signal then writes nothing. `purgeRun` leaves the mark until the run row is gone and does not count it. `listArchivedStageRecordIds` returns the stage records named by the run's `run.supersededAttempt` annotations, excluding records another run names. Tenant requests also use `listTenantRunsForPurge`. Blob stores and pluggable ledgers return atomic counts through `deleteForPurge`. Asynchronous AI loggers return the write promise from `logCall`. `acquireIdempotencyKey` stamps `options.workflowRunId` on the key; `completeIdempotencyKey` and `releaseIdempotencyKey` take the acquisition time as an optional last argument and then complete or delete only the in-progress row created at that time, and completion never creates a row.
* **Table retention:** `pruneOutbox` and `pruneIdempotencyKeys` apply each requested limit and return affected row counts. `pruneIdempotencyKeys` also removes run writer registrations not refreshed for ten leases (`10 * RUN_WRITE_LEASE_MS`, so that a host whose clock runs ahead cannot remove a live one), within the same limit. AI retention uses the separate `AICallLogger` port.
* **`UpdateStageInput`** accepts `null` for `errorMessage`, `completedAt` and `duration` (a redrive clears them when it reopens a stage) and carries `attempt`.
* An adapter without the versioning schema returns `false` / `null` / `[]` from the four definition methods and ignores `serves`; runs then stay unpinned.

### 2. `JobQueue`
Responsible for scheduling, claiming (dequeuing), heartbeating, and cancelling active background jobs.

```typescript
import type {
  JobQueue,
  EnqueueJobInput,
  DequeueResult,
  JobRecord,
  JobAckFence,
  JobAckOutcome,
} from "@bratsos/workflow-engine";

class MyCustomJobQueue implements JobQueue {
  async enqueueParallel(jobs: EnqueueJobInput[]): Promise<string[]> { ... } // idempotent on (workflowRunId, stageId)
  async deleteByRunAndStages(workflowRunId: string, stageIds: string[]): Promise<number> { ... }
  async dequeue(options?: DequeueOptions): Promise<DequeueResult | null> { ... }
  async complete(jobId: string, fence?: JobAckFence): Promise<JobAckOutcome> { ... }
  async suspend(jobId: string, nextPollAt: Date, fence?: JobAckFence): Promise<JobAckOutcome> { ... }
  async fail(jobId: string, error: string, shouldRetry?: boolean, fence?: JobAckFence): Promise<JobAckOutcome> { ... }
  async defer(jobId: string, nextPollAt: Date, reason: string, fence?: JobAckFence): Promise<JobAckOutcome> { ... } // optional, see below
  async releaseStaleJobs(staleThresholdMs?: number): Promise<number> { ... }
  async expireRunawayJobs(absoluteTimeoutMs: number): Promise<number> { ... } // optional, absolute lease tier
  async expireExplicitDeadlines(): Promise<number> { ... } // optional, used with a zero host fallback
  async cancelByRun(workflowRunId: string, jobIds?: readonly string[]): Promise<number> { ... }
  async getJobsByWorkflowRun(workflowRunId: string, options?: { includePayload?: boolean }): Promise<JobRecord[]> { ... }
  async touchJob(jobId: string, leaseMs?: number, fence?: JobAckFence): Promise<void> { ... } // Heartbeat lock
  async getJobStats(): Promise<JobQueueStats> { ... } // optional, see "Active-work stats"
  adoptWorkerId(workerId: string): string { ... } // optional: take the host's workerId on start()
  async verifyStorage(): Promise<void> { ... } // optional: reject if the storage may not be used; a host's start() calls it
  readonly fairnessGroupBy?: string | null;         // optional: read by createSpillingJobTransport
}
```

Use `enqueueParallel([job])` for a single job. `enqueueParallel` must be idempotent on `(workflowRunId, stageId)` — replace any row already queued for the pair and reset its attempt, status, worker, lock and error — and `deleteByRunAndStages` retires the rows of stage records a redrive deletes. Both are in the conformance suite.

Give each replacement job a fresh ID. When `cancelByRun` receives `jobIds`, restrict the write to pending or suspended jobs in that run whose IDs are listed. An empty list matches nothing. Omitting the list targets all pending or suspended jobs in the run. This lets a cancellation finish after a redrive without cancelling its replacement jobs.

#### Declining a job: `dequeue(options)` and `defer`

`dequeue` takes an optional `{ serves }` — the `(workflowId, version)` pairs
the calling host presents. A job carries its run's definition version on its
payload as `_definitionVersion` (and its workflow as `_workflowId`), so the
filter is expressible without joining anything: claim a job when its version
is in `serves`, or when it has no version and `serves` names its workflow.
Claim nothing for an empty `serves`.

A transport that cannot select — a push queue you do not control the
ordering of — may ignore `serves` entirely. The kernel's backstop then
applies: `job.execute` returns a ghost with `ghostReason: "version"`, and
the host calls `defer(jobId, nextPollAt, reason, fence)` instead of `fail`.
`defer` puts the job back `PENDING` with a later `nextPollAt` **and gives
back the attempt the dequeue counted**. That distinction matters: a version
mismatch lasts for a whole deploy, so re-delivering it through the retry
budget takes the job row terminal in about fifteen seconds. Declining work
is not failing it. `defer` is optional; without it the host falls back to
`fail(..., true)`, which is correct but bounded by the budget.

The kernel releases the idempotency key for a version refusal. To handle cached refusals, check `options.canReplay?.(result)` in `acquireIdempotencyKey`. If the predicate returns `false`, atomically replace that exact cached result with an in-progress acquisition. Only one caller can win. Keep the usual replay behavior when the predicate is absent or returns `true`.

#### Fenced acknowledgements

A deferred job can be reclaimed with the same attempt number. Advance `startedAt` by at least one millisecond from the previous claim when necessary to keep the fence unique. Return the timestamp stored by the claim.

`dequeue()` returns a `startedAt` alongside `attempt`: together they are the
*attempt stamp* of that claim. A worker that stalls long enough for
`releaseStaleJobs` to rescue its job — and for a second worker to claim it —
must not be able to mark the newer attempt COMPLETED or FAILED when it
finally wakes up. `complete`, `fail`, `suspend` and `defer` therefore accept an
optional `JobAckFence` (`{ startedAt, attempt }`, taken straight from the
`DequeueResult`) and must condition the write on the job still being the
`RUNNING` attempt that fence describes:

```sql
UPDATE jobs SET ... WHERE id = $1 AND status = 'RUNNING'
                      AND "startedAt" = $2 AND attempt = $3
```

When a fenced write matches nothing, return `"superseded"`. This includes `defer` after the job was deleted. An unfenced call for a missing job still throws.

When `touchJob` receives a fence, refresh only the running claim with that `startedAt` and `attempt`. A late heartbeat must leave a replacement lease unchanged.

#### Per-group fairness

`EnqueueJobInput.groupKey` names the fairness group a job belongs to — usually a
tenant. A transport that supports fairness stores it (the built-in adapters put
it on the payload as `_groupKey`, and strip it again before the payload reaches
a stage) and, when configured with a `JobQueueFairness`, excludes from the claim
any group already holding `maxConcurrentPerGroup` jobs in `RUNNING`.

It has to be a cap rather than a reordering: whatever rule ranks the pending
rows, a flooding group's next row is re-ranked to the front the instant its
previous one is claimed, so a quiet group still waits behind the whole flood.
Excluding a group already at its share is what actually breaks the starvation.

Fairness is opt-in and off by default because it costs materially more on a deep
queue than the default claim — see the measured numbers in the engine's
persistence reference.

#### Two-tier lease expiry

`releaseStaleJobs` requeues jobs past their explicit lease deadline. For an
inherited lease it uses `lockedAt`, which `touchJob` refreshes.
`expireRunawayJobs(absoluteTimeoutMs)` fails running jobs past their explicit
absolute deadline. For jobs without one, it uses the host fallback measured
from `startedAt`. Implement optional `expireExplicitDeadlines()` to enforce
explicit deadlines when the host fallback is zero.

Write the two outcomes so they can be told apart afterwards: stamp `lastError`
with the exported `LEASE_HEARTBEAT_LOST` prefix when reclaiming a lease and
`LEASE_ABSOLUTE_CAP` when expiring a runaway. `jobQueueConformanceSuite` checks
both, skipping the absolute tier when the method is absent.

### 3. `StepLedger`
Responsible for the durable step rows behind `ctx.step.*` — one row per `(stageRecordId, stepId)`.

```typescript
import type { StepLedger, StepRecord, StepRecordPatch, StepRecordExpectation } from "@bratsos/workflow-engine";

class MyCustomStepLedger implements StepLedger {
  async claim(record: Omit<StepRecord, "createdAt" | "updatedAt">): Promise<{ created: boolean; record: StepRecord }> { ... } // insert-if-absent; existing rows win without throwing
  async get(stageRecordId: string, stepId: string): Promise<StepRecord | null> { ... }
  async update(stageRecordId: string, stepId: string, patch: StepRecordPatch): Promise<StepRecord> { ... }
  async compareAndSet(stageRecordId: string, stepId: string, expected: StepRecordExpectation, patch: StepRecordPatch): Promise<{ applied: boolean; record: StepRecord | null }> { ... }
  async list(stageRecordId: string): Promise<StepRecord[]> { ... }
  async clear(stageRecordId: string): Promise<void> { ... }
  async clearExcept(stageRecordId: string, keepStepIds: string[]): Promise<void> { ... } // optional, see below
}
```

* **`claim` must not throw on a conflict.** A replay re-claims every completed step; on Postgres a caught unique violation aborts a consumer's enclosing transaction, so insert with `ON CONFLICT DO NOTHING` (or the equivalent) and read the row back.
* **`StepRecordPatch` has one rule.** A key that is absent, or present holding `undefined`, leaves that column alone; any other value — **`null` included** — is written. A ledger that skips nullish values records "completed with no value" as "unchanged", and the previous attempt's result then replays forever.
* **`compareAndSet`** conditions the write on the row still matching `expected` (`status`, and `attempt` when given — `attempt` is optional and must match any attempt when omitted). It is what makes a step's outcome first-write-wins when two workers reach the same body.
* **`clearExcept`** is optional. It is what lets a redrive, or a fresh attempt of a terminally failed stage, keep the rows that name an external effect while dropping the rest; a ledger without it falls back to `clear`, and the kernel logs every external key it is about to drop.
* The kernel wraps whatever ledger it is given for [claim-check spilling](../core-concepts/kernel-and-ports.md#durable-step-results-automatic) of large results; the port sees plain JSON either way.

### 4. `AICallLogger`
Responsible for tracking LLM prompt/response pairs, token usage, and cost stats.

```typescript
import type { AICallLogger, CreateAICallInput, AIHelperStats } from "@bratsos/workflow-engine";

class MyCustomAICallLogger implements AICallLogger {
  logCall(call: CreateAICallInput): void { ... }
  async logBatchResults(batchId: string, results: CreateAICallInput[]): Promise<void> { ... }
  async getStats(topicPrefix: string): Promise<AIHelperStats> { ... }
  async isRecorded(batchId: string): Promise<boolean> { ... }
  async listCalls(topicPrefix: string): Promise<AICallRecord[]> { ... } // optional, see below
}
```

* **`listCalls`** is optional. It returns the rows under a topic prefix, oldest first, with every cost figure `CreateAICallInput` carries (`cost`, `estimatedCost`, `reportedCost`, `costSource`, `servedBy`, `cachedInputTokens`, `reasoningTokens`) as recorded. An adapter that stores only `cost` still gives `getStats` and the run cost rollup the right total; it just cannot show the registry estimate beside the provider's bill afterwards.

### Active-work stats

`engine.stats` reads two optional methods: `Persistence.getActiveWorkStats(now)` and `JobQueue.getJobStats()` (`JobTransport` has the same one). Both are read-only and count `PENDING`, `RUNNING` and `SUSPENDED` rows, unpublished outbox events and dead letters. For SQL adapters, provide index paths that lead with `status`, `publishedAt` or `dlqAt` so the counts follow active work. A PostgreSQL planner with stale estimates can still scan terminal history until the next `ANALYZE`. Verify plans at scale and document any such limit.

```typescript
import type { ActiveWorkStats, JobQueueStats } from "@bratsos/workflow-engine";

// getActiveWorkStats(now) returns:
//   runs:   { byStatus: { PENDING, RUNNING, SUSPENDED }, oldestPendingCreatedAt: Date | null }
//   stages: { byStatus, suspendedDue, oldestSuspendedDueAt }   // SUSPENDED and nextPollAt <= now
//   outbox: { unpublished, oldestUnpublishedAt, deadLettered } // oldest by occurredAt
// getJobStats() returns:
//   { byStatus: { PENDING, RUNNING, SUSPENDED }, oldestPendingCreatedAt: Date | null }
```

* **`byStatus` has all three keys**, `0` for a status with no rows; never a key for a terminal status.
* **`unpublished` and `deadLettered` are disjoint.** `unpublished` includes claimed and unclaimed rows (`publishedAt` and `dlqAt` both null); an event in the dead-letter queue is only in `deadLettered`, and does not count toward `oldestUnpublishedAt`.
* **`suspendedDue` uses `getSuspendedStages`'s predicate**: `status = SUSPENDED` and `nextPollAt <= now`, with the `now` the kernel passes. Settled stages that still carry a deadline are not counted.
* **Omit a method and its sections are `{ available: false }`** in the `engine.stats` result (`runs`, `stages` and `outbox` for persistence, `jobs` for the queue). The command never throws for a missing method, and never reports a missing figure as zero.
* **Check your plan, with and without statistics.** A filter that is true of every terminal row (`dlqAt IS NULL`, say) can make a planner drive the query from the wrong index and read them all, and PostgreSQL with no statistics (a fresh bulk load, a table never analysed) estimates `IS NULL` at 0.5%, a one-sided range at a third of the table and a two-sided one at 0.5%, so the plan can change with the table's size. The built-in adapters' notes in `PrismaWorkflowPersistence.getActiveWorkStats` and `LIVE_OUTBOX` list what was measured. If you wrap a transport, forward `getJobStats` only when the inner transport has it, as `createSpillingJobTransport` does.

The conformance suites cover both methods. An adapter that omits one passes them without the method being checked: the tests return early when it is absent; they are not reported as skipped.

---

## Conformance Testing

To ensure that your custom adapter behaves exactly like the built-in Prisma and in-memory implementations (with identical lock mechanics, retry defaults, status mutations, fenced acknowledgements, and concurrency version-increment behaviors), **workflow-engine** exports test suite runners:

* **`persistenceConformanceSuite`**
* **`jobQueueConformanceSuite`**
* **`stepLedgerConformanceSuite`**
* **`aiCallLoggerConformanceSuite`**

They register test specs dynamically inside your test suite. `@bratsos/workflow-engine/testing` imports nothing from vitest, so each suite takes the test primitives as a third argument (`ConformanceTestApi`: `{ describe, it, expect, beforeEach }`) — pass vitest's, Jest's, or `node:test`'s.

### Writing a Conformance Test File

Create a `my-adapter.conformance.test.ts` file in your workspace:

```typescript
// my-adapter.conformance.test.ts
import { describe, it, expect, beforeEach } from "vitest";
import {
  persistenceConformanceSuite,
  jobQueueConformanceSuite,
  stepLedgerConformanceSuite,
  aiCallLoggerConformanceSuite,
} from "@bratsos/workflow-engine/testing";
import { MyCustomPersistence } from "./my-custom-persistence";
import { MyCustomJobQueue } from "./my-custom-job-queue";
import { MyCustomStepLedger } from "./my-custom-step-ledger";
import { MyCustomAICallLogger } from "./my-custom-ai-logger";

const api = { describe, it, expect, beforeEach };

// Call each suite at the top-level.
// The second argument is a factory function returning a fresh adapter instance.
persistenceConformanceSuite("MyCustomPersistence", () => new MyCustomPersistence(), api);
jobQueueConformanceSuite("MyCustomJobQueue", () => new MyCustomJobQueue(), api);
stepLedgerConformanceSuite("MyCustomStepLedger", () => new MyCustomStepLedger(), api);
aiCallLoggerConformanceSuite("MyCustomAICallLogger", () => new MyCustomAICallLogger(), api);
```

`stepLedgerConformanceSuite` takes a `StepLedgerFixture` (`StepLedger & { reset?: () => Promise<void> }`) rather than the `ResettableFixture` below, because `StepLedger` has a `clear(stageRecordId)` of its own. It covers `clearExcept` (skipped when absent), `compareAndSet` with and without a pinned attempt, and result nulling.

### Resetting Fixtures Between Tests: `clear` vs `reset`

Each suite's `beforeEach` resets the adapter to a clean slate before every test. The factory's return type allows either a synchronous `clear()` — what the in-memory examples above use — or an async `reset()`, and prefers `reset()` when the fixture provides one:

```typescript
export interface ResettableFixture {
  clear?: () => void;
  reset?: () => Promise<void>;
}

export type PersistenceFactory = () => WorkflowPersistence & ResettableFixture;
// JobQueueFactory / AILoggerFactory follow the same &ResettableFixture pattern.
```

For a real-database adapter, attach an async `reset` that truncates the underlying tables instead of relying on `clear`:

```typescript
persistenceConformanceSuite("MyCustomPersistence (real database)", () => {
  const adapter = new MyCustomPersistence(pool);
  return Object.assign(adapter, {
    reset: async () => {
      await pool.query(`TRUNCATE TABLE workflow_runs, workflow_stages CASCADE`);
    },
  });
});
```

**Foreign-key-safe seeding:** before creating any stage, log, artifact, or annotation row, the suite first seeds a parent `WorkflowRun` row if one doesn't already exist for the referenced run id. Real schemas (e.g. Postgres) enforce a mandatory foreign key from those child tables to their parent run, even though an in-memory fake might not care — so your adapter needs to actually support that FK relationship (accept the parent row the suite seeds, rather than rejecting or ignoring it) for the suite to pass cleanly.

This isn't just a convenience for third-party adapter authors — the exact same suite is what proves this project's own Prisma+Postgres adapters are correct in CI, run against a real `postgres:16` service container.

### Execution
Run the test file via your local package testing framework (e.g., `vitest`):

```bash
npx vitest run my-adapter.conformance.test.ts
```

If a test block fails, the assertion will pinpoint where your adapter's state mutations, concurrency handling, or lease reaping behavior diverges from the core engine's specifications.

### Timing in the suites

Two suites wait on real time to cover lease expiry and visibility of asynchronous writes. The AI logger can implement `flush`, but conformance also covers adapters that omit this optional method. Keep your runner's per-test timeout at its 5 second default or higher.

* **`aiCallLoggerConformanceSuite`** reads back after a fire-and-forget `logCall` by polling every 20 ms until the write is visible, for at most 4 seconds. An adapter whose write is already visible pays nothing; one that never makes it visible fails with the value the read returned.
* **`jobQueueConformanceSuite`**: the test "a touched (heartbeating) job survives releaseStaleJobs while an untouched stale job is reclaimed" sleeps 200 ms, touches one job and reaps with a 100 ms threshold. It measures the time between the touch and the reap. If that reached half the window on a loaded machine, it repeats the scenario on fresh jobs with a 300 ms and then a 900 ms threshold (2.6 seconds of sleeping at most), and fails only if the survivor was reclaimed although the reap came within half a window of the touch, or if all three attempts were too slow to judge. An adapter whose `touchJob` does not refresh the lease fails on the first attempt.

## Optional batch operations

- `claimPendingRuns(limit, options)` must enforce the same locks, clock, eligibility and priority order as repeated single claims. Return `undefined` for fallback. An empty array means no eligible runs.
- `insertPendingStages(stages, mode)` operates inside the run transaction. Return a set containing only newly inserted stage IDs. Conflicting stages still go through single upserts so their versions and statuses are checked.
- `getCompletedStageOutputs(runId)` returns stage IDs and output data in execution order. `BlobStore.getMany(keys)` returns a map of found keys to values. Preserve custom decoding, tenant scope and transaction reads. `deleteManyForPurge(keys)` counts exact keys actually removed.
- `getLegacyRunMetadata(id)` projects ID, creation time and metadata for virtual `legacy.metadata.*` annotations. Use the same access checks as `getRun`.
- `StepLedger.clearForAgePurge(stageRecordIds, releaseSignals)` must await key release with the matching signal stage and step IDs before deleting their rows. Return true when handled or false without making changes for individual cleanup. The kernel handles blob prefixes separately. `releaseSignalWakeKeys(keys)` must restrict deletion to exact keys under `step.signal.wake`.
- Treat `JobReadOptions` as narrowing hints. Keep the original result shape for ordinary reads and preserve workflow identity even on legacy jobs. The reaper's `skipWaiting` hint can omit a waiting run only when no pending sibling needs repair. Age purge can skip initial stage IDs when `includeStageRecordIds` is false because it refreshes them after commit.

See [Database performance](./database-performance.md) for query indexes and plan checks.
