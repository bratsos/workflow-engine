# Common Patterns

Best practices, recipes, and patterns for the command kernel.

## Idempotency

The `run.create` and `job.execute` commands support idempotency keys. Replaying a command with the same key returns the cached result without re-executing:

```typescript
const cmd = {
  type: "run.create" as const,
  idempotencyKey: "order-123-workflow",
  workflowId: "process-order",
  input: { orderId: "123" },
};

// First call creates the run
const first = await kernel.dispatch(cmd);

// Second call returns cached result (no duplicate run)
const second = await kernel.dispatch(cmd);
// first.workflowRunId === second.workflowRunId
```

Use deterministic keys derived from domain data (e.g., `order-${orderId}`) to prevent duplicate processing.

If the same key is currently executing, dispatch throws `IdempotencyInProgressError`. Retry with backoff instead of issuing parallel same-key commands.

## Transactional Outbox

Events commit with their state change in the transactional outbox. Events are delivered at least once while retries remain. Delivery can duplicate whenever the sink effect happens without a durable acknowledgement. Examples include a crash or write error after acceptance, an emit in flight at expiry, a sink that commits and then rejects, and partial plugin success. Deduplicate using the outbox `eventId` supplied to the sink or plugin. `workflowRunId` and `sequence` order events within a run, but are not a permanent identity: after an operator deletes the newest outbox rows, the Prisma store can reuse a sequence. Failures exhaust the retry budget and move the event to the DLQ; `plugin.replayDLQ` makes it eligible again. The engine’s progress never depends on the sink. After age-based `run.purge`, a flush skips a live claim until it completes or expires, skips published rows, and skips dead letters until replay. Targeted purge deletes all outbox events of erased runs. `engine.prune` deletes old published events of terminal runs. See 03-runtime-setup.md for claim expiry and ordering:

```typescript
// Events accumulate in the outbox as commands execute
await kernel.dispatch({ type: "run.create", ... });
await kernel.dispatch({ type: "job.execute", ... });

// Flush publishes all pending events
await kernel.dispatch({ type: "outbox.flush", maxEvents: 100 });
```

This ensures events are only published after the underlying database transaction succeeds, preventing lost or phantom events.

### Multi-phase transactions

Most commands execute inside a single database transaction (handler logic + outbox event writes). Two commands manage their own transactions to avoid holding connections during external I/O:

#### `job.execute`

Uses a 3-phase pattern so that long-running stage execution doesn't hold a DB connection:

1. **Phase 1 (Start):** Upsert stage to `RUNNING` + write `stage:started` outbox event in one transaction. Commits immediately so `RUNNING` status is visible to observers.
2. **Phase 2 (Execute):** `stageDef.execute()` runs outside any database transaction. Progress events are collected in memory.
3. **Phase 3 (Complete):** Update stage to `COMPLETED`/`SUSPENDED`/`FAILED` + write completion and progress outbox events in one transaction.

Phase 3 fences its stage write on the version Phase 1 returned. The stage stays the delivery's while it is RUNNING under the same record, `attempt` and `startedAt` (another delivery's Phase 1 stamps a strictly later `startedAt`; a redrive or `rerunFrom`, a cancel or `run.reapStuck` changes the status or the attempt). A write that lost only to a `step.signal` nudge of `nextPollAt` is repeated on the stored version. An attempt that was overtaken writes no stage row and no stage event: it returns `ghost: true, ghostReason: "orphan"`, and its host's fenced acknowledgement does not reach the new owner's job. Output and artifacts go first to keys of the attempt's own (`<stage>/attempts/<id>/output.json`, `…/artifacts/<name>.json`), which only the committed write points `outputData` at; a loser's keys are deleted best-effort unless an `outputData` points at them. After the commit the winner copies its output to `<stage>/output.json` (the default `ctx.storage.getStageKey(stageId)`) and its artifacts to `<stage>/artifacts/<name>.json`, as before; a loser never writes them. Read another stage's output from `ctx.workflowContext` (the pointer); the fixed keys are a best-effort, unfenced copy: an older winner's late copy can land after a newer winner's, so they can briefly lag, hold an older winner's bytes, or be missing. What the body did itself (step rows, `ctx.storage`, logs, external calls) stays.

If the process crashes between Phase 1 and Phase 3, the stage stays in `RUNNING` and `lease.reapStale` will eventually retry the job.

A host passes the job's `attempt` and `maxAttempts` to `job.execute`. A dispatch without `attempt` is treated as an explicit rerun of a `FAILED` stage (it resets the ledger and starts it again).

#### `stage.pollSuspended`

Uses per-stage transactions so that `checkCompletion()` — which makes external HTTP calls to batch providers (Google Batch, OpenAI Batch, etc.) — runs outside any database transaction:

1. **Phase 1 (Check):** `stageDef.checkCompletion()` runs outside any transaction. External API calls happen here.
2. **Phase 2 (Persist):** Update stage status + append outbox events in one short transaction per stage.

Without this, slow batch provider responses would exceed Prisma's interactive transaction timeout (default 5s), causing P2028 errors and leaving stages permanently stuck in `SUSPENDED`.

The outbox includes retry logic with a dead-letter queue (DLQ). Events that fail to publish are retried up to 3 times before being moved to the DLQ. Use `plugin.replayDLQ` to reprocess them:

```typescript
await kernel.dispatch({ type: "plugin.replayDLQ", maxEvents: 50 });
```

## Stale Lease Recovery

When a worker crashes, its job leases become stale. The `lease.reapStale` command releases them:

```typescript
await kernel.dispatch({
  type: "lease.reapStale",
  staleThresholdMs: 300_000,    // Allow several 60-second heartbeats
  absoluteTimeoutMs: 3_600_000, // One-hour fallback for jobs without a deadline
});
```

In the Node host, this runs automatically on each orchestration tick. For serverless, include it in your maintenance cron.

The lease has two tiers. The heartbeat tier (`staleLeaseThresholdMs`, measured from `lockedAt`, which `touchJob` refreshes) requeues a job whose worker stopped, stamping `lastError` with the `LEASE_HEARTBEAT_LOST` prefix. A worker that is alive but wedged keeps heartbeating, so the job fails terminally at its `absoluteTimeoutMs` deadline with the `LEASE_ABSOLUTE_CAP` prefix. Jobs without a deadline use the host fallback `jobAbsoluteTimeoutMs` (default one hour), measured from `startedAt`. Set `0` for no fallback. The result is `{ released, expired }`. On Postgres both stamps come from the database clock, so a host with a skewed system clock cannot make a fresh lease look stale. Job leases only: a durable step's lease is `StepRunOptions.lease` (see [12-durable-steps.md](12-durable-steps.md)).

A running body learns that its lease is gone, or that the run was cancelled, through `ctx.abortSignal`: the host's heartbeat dispatches `job.heartbeat`, which renews the lease and aborts the signal with a `StageAbortedError` (`reason: "cancelled"` or `"lease-lost"`) when the work is no longer wanted.

## Redrive: Retry, Restart, Rerun

`run.redrive` is one command with three resume points. See
[14-redrive.md](14-redrive.md) for the full contract.

```typescript
// Retry: resume at the earliest stage that is not COMPLETED (the default).
await kernel.dispatch({ type: "run.redrive", workflowRunId: "run-123" });

// Restart: run the whole pipeline again from the first group.
await kernel.dispatch({
  type: "run.redrive",
  workflowRunId: "run-123",
  from: { kind: "start" },
});

// Rerun: resume at a stage you choose, optionally on a newer definition.
const { supersededStages, redriveCount } = await kernel.dispatch({
  type: "run.redrive",
  workflowRunId: "run-123",
  from: { kind: "stage", stageId: "summarize" },
  definitionVersion: "latest",                 // optional re-pin
  idempotencyKey: "redrive-run-123-summarize-1", // optional; replay returns the cached result
});

// Stages at and after the resume point are superseded and re-queued.
// Earlier stages keep their outputs.
// For `lastFailure` and `stage` the resumed stage record is reopened in
// place (back to PENDING, `attempt` + 1, error/output/timings cleared), so
// its step ledger survives: completed `ctx.step.run` rows are answered from
// the ledger and only the unfinished steps run again. Stages after it are
// deleted and recreated; `start` replaces everything.
// Each superseded stage is archived as a `run.supersededAttempt` annotation
// in the same transaction, so the failed attempt is not lost.
// Blob artifacts for deleted stages are cleaned up by key prefix, after commit.
// The run keeps its id; `workflow_runs.redriveCount` increments and never resets.
```

## Run Retention

Nothing deletes a terminal run on its own. `run.purge` (`{ olderThan,
statuses?, limit? }` → `{ purged, workflowRunIds }`) clears each run's step
ledger, job rows and blobs and deletes the run with its stages, logs, artifacts
and annotations. Targeted purge by run IDs or tenant also removes attributed
AI calls, outbox events and idempotency keys. For age-based table retention,
use `engine.prune`. Both hosts run age-based purge on maintenance ticks
when `retention: { olderThanMs, statuses?, limit? }` is configured. See "Run
Retention" in [09-troubleshooting.md](09-troubleshooting.md).

## Near-synchronous runs: `runToCompletion`

`runToCompletion({ kernel, jobTransport, persistence, command })` from
`@bratsos/workflow-engine-host-serverless` creates a run and drives it to a
terminal state inside the calling request, returning `{ workflowRunId,
status, outcome, output?, reason?, jobsProcessed, foreignJobsProcessed,
suspendedStageId? }`. Three limits: it shares the queue, so it may execute
another caller's job (`foreignJobsProcessed` says how many; give it its own
`jobTransport` when that is unacceptable); it cannot finish a workflow that
suspends and returns `outcome: "suspended"` naming the stage; and it is
bounded by `maxJobs` (default 50) and `maxClaimRounds` (default 5),
returning `outcome: "incomplete"` with a `reason` rather than throwing.

## Enqueue from SQL

Apply `sql/enqueue.sql` after creating the PostgreSQL tables. A trigger or another service can then call `workflow_engine_enqueue(...)` inside its own transaction. In a PL/pgSQL function, use `PERFORM` when the caller can discard the result.

```sql
PERFORM workflow_engine_enqueue(
  'order:' || v_order_id, 'fulfil-order', 'Fulfil Order',
  jsonb_build_object('orderId', v_order_id));
```

It writes exactly the rows `run.create` writes (idempotency key, run,
`workflow:created` outbox event) and leaves the run `PENDING` for
`run.claimPending`. It cannot validate input against the Zod schema, cannot
compute the definition version (the run is created unpinned unless
`p_definition_version` names an existing `workflow_definitions` row) and
stores `p_config` verbatim. See [05-persistence-setup.md](05-persistence-setup.md).

## Plugin System

Plugins react to kernel events published through the outbox:

```typescript
import { definePlugin, createPluginRunner } from "@bratsos/workflow-engine/kernel";

const metricsPlugin = definePlugin({
  id: "metrics",
  name: "Metrics",
  on: ["workflow:completed", "stage:retrying", "stage:failed"],
  async handle(event, delivery) {
    // Use this ID as a durable deduplication key at the destination.
    const eventId = delivery?.eventId;
    switch (event.type) {
      case "workflow:completed":
        return recordMetricOnce(eventId, "workflow_completed", { workflowRunId: event.workflowRunId });
      case "stage:retrying":
        return recordMetricOnce(eventId, "stage_retry", { stageId: event.stageId, attempt: event.attempt });
      case "stage:failed":
        return alertOnFailureOnce(eventId, event);
    }
  },
});

// The runner is an EventSink: hand it to createKernel and `outbox.flush`
// delivers each event to every plugin whose `on` names its type.
const eventSink = createPluginRunner({ plugins: [metricsPlugin] });
```

## Multi-Worker Coordination

A PostgreSQL worker claims eligible runs with `FOR UPDATE SKIP LOCKED`. Job claims are atomic, but a worker can stop after an external side effect and before acknowledging the job. A stale lease allows another worker to retry. Use stable effect keys, heartbeat long-running jobs and pass the claim fence when acknowledging.

Give each worker a distinct `workerId` and its own transport instance. Within that worker, pass the same transport to the kernel and host. Workers share the backing queue. See [runtime setup](03-runtime-setup.md).

## Optimistic Concurrency

Pass the version you read as `expectedVersion` on a conditional update. A concurrent change can raise `StaleVersionError`. Reload and recheck eligibility before retrying. When the transaction itself fails, roll it back and retry the whole operation within a bounded budget. `updateRun` and `updateStage` return `void`. Read the current record before another conditional update. Unconditional updates can also advance `version`.

## Document Processing Pipeline

A common pattern combining sequential and parallel stages:

```typescript
const workflow = defineWorkflow({
  id: "doc-processor",
  name: "Document Processor",
  description: "Process documents",
  input: InputSchema,
})
  .pipe(extractTextStage)              // Stage 1: Extract
  .parallel([
    sentimentAnalysisStage,            // Stage 2a: Analyze sentiment
    keywordExtractionStage,            // Stage 2b: Extract keywords
  ])
  .pipe(aggregateResultsStage)         // Stage 3: Combine results
  .build();
```

Subsequent stages access parallel outputs by stage ID:

```typescript
async execute(ctx) {
  const sentiment = ctx.require("sentiment-analysis");
  const keywords = ctx.require("keyword-extraction");
  // ...
}
```

## Error Handling in Stages

```typescript
async execute(ctx) {
  try {
    const result = await processDocument(ctx.input);
    return { output: result };
  } catch (error) {
    ctx.log("ERROR", "Processing failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error; // Re-throw to mark stage as FAILED
  }
}
```

A stage attempt that throws is either retried or terminal, depending on the job's attempt budget (the transport's `maxAttempts`, default 3 — the `maxRetries` field of the config presets is *not* read by the kernel):

- **Attempts left** (and the error is not deterministic, e.g. not a Zod input failure or a `DuplicateStepKeyError`): the kernel records the stage as `PENDING` with the error on `errorMessage`, keeps its step-ledger rows for the replay (completed steps are answered from the ledger; a `run` step or map item that ended `failed` is re-opened and runs again, keeping its `attempt` count), emits **`stage:retrying`** (`{ workflowRunId, stageId, stageName, attempt, maxAttempts, error }`) and returns `willRetry: true`; the host calls `jobTransport.fail(jobId, error, true)`, which **must** put the job back in the queue with backoff (the Prisma and in-memory queues do). A push transport whose `fail()` cannot re-enqueue reads `willRetry` / `retryDelayMs` off the host's job result and retries the message itself — acknowledging it without a retry leaves the run `RUNNING` until `run.reapStuck` heals it. The run stays `RUNNING` — `run.transition` treats a `PENDING` stage as active. A suspended stage that throws while `stage.pollSuspended` replays it is retried under the same rule, spending the attempts its `SUSPENDED` job row has left: the stage stays `SUSPENDED` with the error on `errorMessage`, `attempt` is incremented, `stage:retrying` is emitted and the next poll replays it after the backoff.
- **No attempts left**: the stage is `FAILED` (a job the queue then delivers again, after a lost acknowledgement or lease, ends with the stored error and `willRetry: false` without running any step or writing a stage event), **`stage:failed`** is emitted, and the host dispatches `run.transition` immediately, so the run fails with the real stage error right away rather than waiting for a later orchestration tick or `run.reapStuck` to notice. Both hosts behave the same; the serverless host does this inside `handleJob`. A stage that fails terminally from the poll path (a replay inside `stage.pollSuspended` that threw with no attempts left, a `checkCompletion` error, a wait past its deadline) fails the run the same way and finalises its `job_queue` row. A failed job settlement leaves a durable `nextPollAt` marker on the terminal stage. The next `stage.pollSuspended` retries settlement without executing the stage again, even after a process restart; the marker is cleared after acknowledgement.

`stage:failed` therefore means the stage row is `FAILED`; a consumer that mirrors engine events into its own log sees one `stage:retrying` per retried attempt, not a failure the run never had.

## Reliability & Self-Healing

The engine has several built-in reliability mechanisms:

### Idempotent Stage Creation

`run.claimPending` and `run.transition` prepare parallel groups through optional `insertPendingStages` or individual `upsertStage` calls. Keep the unique key on `(workflowRunId, stageId)`. Preserve existing stage rows, including completed attempts. Enqueue only `PENDING` stages after the run transaction commits. The queue replaces jobs by that same pair.

### Per-Run Error Isolation

An enumerating registry lets the database skip workflows this host does not serve. Without a filter, a missing workflow fails the claimed run with `WORKFLOW_NOT_FOUND`. For other preparation failures the kernel tries to record `CLAIM_FAILED` and continue. A database error can still abort the whole transaction. A post-commit enqueue failure leaves recovery to `run.reapStuck`.

### Ghost Job Guard

`job.execute` verifies the run is in `RUNNING` status both before and after executing the stage. A job for a run that is not `RUNNING` comes back with `outcome: "failed"`, `ghost: true` and a `ghostReason`: `"orphan"` (the run is terminal — the hosts fail the job without retry), `"race"` (the run is still `PENDING`, its claim had not committed — re-delivered while the attempt budget lasts) or `"version"` (the run is pinned to a definition version this build does not serve — deferred for a host that serves it, with no attempt spent if the transport supports `defer`). This prevents ghost jobs from rolled-back transactions or concurrent cancellations from resurrecting invalid state.

### Orchestration Tick Isolation

Each step of the orchestration tick (claim pending, poll suspended, reap stale, flush outbox, reap stuck, purge) runs in its own error boundary. If one step fails, the others still execute. This prevents a single error from starving unrelated maintenance work.

### Suspended-Stage Claims (Multiple Orchestrators)

Any number of processes may run the orchestration tick against the same database. `stage.pollSuspended` claims each suspended stage before working on it: a version-guarded `updateStage(id, { nextPollAt: now + lease, expectedVersion })` outside the per-stage transaction, where the lease is `max(pollInterval, 60s)` bounded by `maxWaitUntil`. A poller whose claim fails (`StaleVersionError`) skips the stage — the body of a durable stage, or `checkCompletion`, runs once per poll across all processes. Every outcome then writes `nextPollAt` explicitly (re-suspend, `now + pollInterval` when not ready, `null` on completion/failure/cancel, back to `now` when the run-level claim was lost), so the lease only matters when a process dies mid-replay: that stage is polled again once the lease elapses. A `checkCompletion` whose answer the engine cannot persist (a commit or blob error) is retried under the replay's rule: the attempts its `SUSPENDED` job row has left, `attempt` bumped, the error on `errorMessage`, `stage:retrying` emitted and the claim written back as a `2^attempt` second backoff, with the streak ended by a poll that persists. With no attempts left, or on a deterministic error, the stage and the run fail with the store's error; a store that also fails the retry write rejects the dispatch. A throw from `checkCompletion` itself fails the stage and the run on that poll. A poller that comes back to a run another process has since finished leaves the stage row alone; only a run that is `CANCELLED` cancels the stage.

The Node host additionally skips an interval firing while a tick is still in flight, so a long replay never overlaps the next tick in the same process.

**Why not a Postgres advisory lock.** A session-scoped `pg_try_advisory_lock`
looks like the stronger primitive — it releases the instant the connection
dies, so there is no stale-lock window and no reaper to tune — and it was
evaluated and rejected for four reasons. It belongs to the *connection*, not
the task, and is re-entrant, so a pool that hands one connection to two
pollers grants both the "lock" and single flight is gone. Under PgBouncer in
transaction mode consecutive statements land on different server connections,
so the lock is taken and never released. A serverless host has no long-lived
connection to own one at all. And advisory locks live in one global 64-bit
integer namespace with no schema and no row-level-security boundary: a lock
taken inside a tenant's transaction outlives the `COMMIT` on the pooled
connection, and tenant B can be blocked by tenant A's hashed stage id. The
version-guarded `nextPollAt` lease is a row, so it is scoped by the same RLS
policies as everything else and works on SQLite too.

Since a build that cannot serve a run's definition version must not hold the
claim either, `stage.pollSuspended` releases the claim immediately when
`servesRun` is false, rather than sitting on the lease for its duration — an
unserving host re-claiming every tick would otherwise starve the serving one
during a rolling deploy. See [13-definition-versioning.md](13-definition-versioning.md).

### Stuck Run Detection

The `run.reapStuck` command finds RUNNING runs with no recent activity (no updates to run or stage records within the threshold). These runs and their active child stages are marked `FAILED` atomically, with error code `STUCK_RUN_REAPED` on the run. Active stages receive a completion time and error, and their poll deadlines are cleared; terminal stages remain unchanged. The threshold defaults to `max(3 * staleLeaseThresholdMs, 5 minutes)`. A run with a `SUSPENDED` stage whose `nextPollAt` is still ahead, or came due less than one threshold ago, is not reaped: a `ctx.step.sleep`, `waitFor` `every`, signal `keepalive` or `pollInterval` longer than the threshold leaves the rows untouched without the run being stuck. A suspended stage with no `nextPollAt`, or one overdue by more than the threshold, is reaped.

See [09-troubleshooting.md](09-troubleshooting.md) for debugging these scenarios.

## Progress Reporting

```typescript
async execute(ctx) {
  for (const [index, item] of items.entries()) {
    ctx.onProgress({
      progress: (index + 1) / items.length,
      message: `Processing item ${index + 1}/${items.length}`,
      details: { currentItem: item.id },
    });
    await processItem(item);
  }
  return { output: { processedCount: items.length } };
}
```

## Config Presets

Reduce config-schema boilerplate with the built-in presets -- each merges standard fields onto whatever Zod object schema you pass in:

```typescript
import { withAIConfig, withConcurrency, withFeatureFlags, withStandardConfig } from "@bratsos/workflow-engine";
import { z } from "zod";

withAIConfig(schema);        // + model, temperature, maxTokens
withConcurrency(schema);     // + concurrency, delayMs, maxRetries
withFeatureFlags(schema);    // + featureFlags: Record<string, boolean>
withStandardConfig(schema);  // AI + Concurrency + FeatureFlags combined -- the recommended default for most stages
```

Use one directly as a stage's `config` schema:

```typescript
const myStage = defineStage({
  id: "my-stage",
  name: "My Stage",
  schemas: {
    input: z.object({ data: z.string() }),
    output: z.object({ result: z.string() }),
    config: withAIConfig(z.object({ customField: z.string() })),
  },
  async execute(ctx) {
    // ctx.config.model / ctx.config.temperature / ctx.config.maxTokens, plus ctx.config.customField
  },
});
```

`onProgress()` fills `stageId` and `stageName` from the current stage. Pass them explicitly only to override those values.
