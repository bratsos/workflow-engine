# Retry, Restart and Rerun: `run.redrive`

Use `run.redrive` to retry, restart or resume a terminal workflow run at a chosen stage. The command keeps the run ID, archives superseded attempts and can re-pin the run to a different definition.

## Command modes: retry, restart and rerun

When an execution ends badly, an operator needs one of three distinct recovery actions:

- **Retry**: Pick up from the stage that failed, leaving all previously succeeded stages untouched.
- **Restart**: Re-execute the entire pipeline from the beginning, reusing the original run input.
- **Rerun**: Resume execution from a specific stage chosen by the operator, re-running that stage and all subsequent stages.

Netflix Conductor models these operations as three distinct API endpoints (`retry`, `restart`, `rerun`). The engine unifies them into the `run.redrive` command via the `from` parameter:

```typescript
interface RunRedriveCommand {
  readonly type: "run.redrive";
  readonly workflowRunId: string;
  /** Defaults to `{ kind: "lastFailure" }`. */
  readonly from?: RunRedriveFrom;
  /**
   * Re-pins the run to a different definition version.
   * - omitted: retains the run's current pinned version.
   * - "latest": re-pins to the version served by this host.
   * - string: re-pins to an existing registered definition version.
   */
  readonly definitionVersion?: string | "latest";
  /** Optional idempotency key for deduplication. */
  readonly idempotencyKey?: string;
}

type RunRedriveFrom =
  | { readonly kind: "lastFailure" }
  | { readonly kind: "start" }
  | { readonly kind: "stage"; readonly stageId: string };
```

### Resume resolution

The `from` parameter dictates the resume point:

- `{ kind: "lastFailure" }` (default): Scans existing stage records ordered by execution group and definition index, and resumes at the earliest stage that is not `COMPLETED`. In practice, this is the stage that failed or was interrupted. If every stage record is `COMPLETED` (e.g., retrying a finished run with updated external resources), it re-runs the final stage, matching Conductor's retry semantics for completed workflows.
- `{ kind: "start" }`: Resumes at the first stage of execution group 1, re-executing the entire workflow from scratch.
- `{ kind: "stage", stageId: string }`: Resumes at the designated stage. The stage must exist in the workflow definition, and any execution groups preceding `stageId` must have existing completed stage records.

The target run must be in a terminal status: `COMPLETED`, `FAILED`, or `CANCELLED`. Invoking `run.redrive` on a `PENDING`, `RUNNING`, or `SUSPENDED` run throws an error.

### Result shape

```typescript
interface RunRedriveResult {
  readonly workflowRunId: string;
  readonly fromStageId: string;
  readonly supersededStages: string[];
  readonly redriveCount: number;
  readonly definitionVersion: string | null;
  readonly batches?: readonly RunCancelBatchOutcome[];
}
```

- `workflowRunId`: The identifier of the redriven run.
- `fromStageId`: The stage identifier where execution resumed.
- `supersededStages`: Array of stage identifiers whose records were superseded and archived: the resumed execution group's records, which are reopened in place, and every record in a later group, which is deleted. A restart (`from: { kind: "start" }`) deletes them all.
- `redriveCount`: The updated total redrive count for this run.
- `definitionVersion`: The definition version pinned to the run following the redrive.
- `batches`: Provider batches this redrive did not hand to an ordinary replay. A submit step a `run.cancel` sweep holds is `held` (with `heldUntil`). A batch whose cancel was asked for on a step this redrive deletes (a sweep held the step, or recorded a cancel on it), or that a step owes a cancel (`cancelOwed`), is cancelled after the commit and reported with the provider's answer; one that was not cancelled carries an `error` and is named in a WARN on the run: cancel it at the provider. On a `CANCELLED` run, every batch of a stage record the redrive deletes whose stage had not completed (engine-owned submit refs, `suspendedState` refs) is cancelled the same way unless recorded as cancelled, since a sweep still running may record its cancel after the redrive read the row. Before the commit a WARN on the run names every batch the redrive will cancel, and one line per batch follows with its outcome: a batch with no outcome line was not answered (the redrive stopped), so cancel it at the provider. On a run that was not cancelled, a deleted step with batches and no recorded cancel is abandoned, as before. Absent when there is nothing to report.

## Run identity and execution lifecycle

The engine implements AWS Step Functions' redrive model: the run retains its original `id`. History is appended to the existing execution record rather than branched into a secondary execution:

- `workflow_runs.redriveCount` increments by 1 on each redrive. This counter tracks the total number of redrives over the entire lifetime of the run and is never reset.
- The run record transitions to `RUNNING`: `startedAt` is updated to the current clock time, and `completedAt`, `duration`, `output`, `totalCost`, and `totalTokens` are reset to clean initial states.
- For `lastFailure` and `stage`, the stage records of the target execution group are **reopened in place**: status back to `PENDING`, `attempt` incremented, `errorMessage`, `completedAt`, `duration`, `outputData`, `suspendedState`, `resumeData`, `nextPollAt`, `metrics` and `embeddingInfo` cleared, `version` bumped (the write is fenced on the version the handler read). The record id does not change, so the stage's durable step ledger — keyed by that id — survives; see [Step ledger reclamation](#step-ledger-reclamation). A stage the target definition version added, with no record yet, is created `PENDING` at the same attempt generation.
- For `start`, every stage record is removed from `workflow_stages` and the first execution group is recreated with an incremented attempt generation (`attemptMode: "max+1"`).
- Stage records in execution groups after the target are removed from `workflow_stages` in every mode; `run.transition` recreates them as the redriven run reaches them.
- In-flight or pending jobs associated with superseded stages are deleted from `job_queue` via `jobTransport.deleteByRunAndStages`, and the target group is enqueued again.

```typescript
import { createKernel } from "@bratsos/workflow-engine";

const result = await kernel.dispatch({
  type: "run.redrive",
  workflowRunId: "run-4815162342",
  from: { kind: "lastFailure" },
});

console.log(result.redriveCount);      // 1
console.log(result.fromStageId);       // "summarise"
console.log(result.supersededStages);  // ["summarise", "publish"]
```

## Attempt preservation via annotations

`run.redrive` archives every stage record it supersedes — reopened or deleted — as a stage-scoped annotation before touching it. The archival write occurs in the exact same database transaction as the stage update or deletion, ensuring that if the transaction rolls back, the archive rolls back with it.

### Archive structure

Archived attempts are stored under the annotation key `run.supersededAttempt`, exported as the constant `SUPERSEDED_ATTEMPT_KEY`:

```typescript
export const SUPERSEDED_ATTEMPT_KEY = "run.supersededAttempt";
```

Each superseded stage record produces an annotation with the following structure:

- `key`: `"run.supersededAttempt"`
- `scope`: `"stage"`
- `scopeId`: The `stageId` of the superseded stage
- `attempt`: The `attempt` generation of the superseded stage record
- `actor`: `{ kind: "engine", id: "run.redrive" }`
- `value`: The stage's status at the time of archival (`"FAILED"`, `"COMPLETED"`, etc.)
- `idempotencyKey`: `run.supersededAttempt:${stage.id}:${stage.attempt}`
- `payload`: A JSON object capturing stage execution state:

```typescript
interface SupersededAttemptPayload {
  readonly redriveCount: number;
  readonly stageRecordId: string;
  readonly stageNumber: number;
  readonly executionGroup: number;
  readonly attempt: number;
  readonly status: string;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;   // ISO 8601 string
  readonly completedAt: string | null; // ISO 8601 string
  readonly duration: number | null;
  readonly metrics: unknown | null;
  readonly outputData: unknown | null; // Blob key pointer
  readonly definitionVersion: string | null;
  /** `true` when the record was reopened in place (its ledger kept), `false` when it was deleted. */
  readonly reopened: boolean;
  /** Only present when the redrive dropped a step row that named an external effect. */
  readonly abandonedSteps?: Array<{ stepId: string; status: string; externalKey: string | null }>;
}
```

`outputData` retains the blob storage pointer (e.g., `{ _artifactKey: "..." }`), not a duplicate copy of the underlying blob. Every execution attempt writes its output and artifacts under keys of its own (`<stage>/attempts/<id>/`), so the archived pointer still names the superseded attempt's bytes (the fixed `<stage>/output.json` key holds only a best-effort copy of a recent committed attempt) until `run.purge` deletes the run; nothing is duplicated.

### Querying superseded attempts

Archived attempts can be queried using the kernel's annotation query API:

```typescript
const attempts = await kernel.annotations.list(workflowRunId, {
  key: "run.supersededAttempt",
});

for (const record of attempts) {
  const payload = record.payload as SupersededAttemptPayload;
  console.log(record.scopeId, record.attempt, payload.status, payload.errorMessage);
}
```

### Querying archived attempts

Keep the unique `(workflowRunId, stageId)` key for the current stage. Archived attempts remain queryable because the annotation’s optional `workflowStageRecordId` foreign key uses `onDelete: SetNull`. Filter by run and annotation key and add `attempt` or stage scope when investigating a specific execution.

## Step ledger reclamation

The reference Prisma schema keys each step by `(stageRecordId, stepId)`. `stageRecordId` references `workflow_stages.id` with `onDelete: Cascade`. The stage record ID also contributes to the step’s external key. Reopening a record preserves that identity.

### A reopened record keeps its progress

For `lastFailure` and `stage`, the resumed group's records are reopened in place, and their ledgers go through the shared reset (`kernel/helpers/step-ledger-reset.ts`) in its `"resume"` mode. The explicit re-run of a `FAILED` stage (a `job.execute` dispatched without `attempt`) uses the same helper in `"restart"` mode, which keeps less: only the `run` rows naming an external effect (every `run` row with an `externalKey`), every one re-opened, completed ones included, so their bodies run again with `isReclaim: true`; waits, signals, sleeps and rows with no external key are dropped, completed or not. In `"resume"` mode:

- Every `completed` row stays exactly as it is. The replay answers it from the ledger, so the step's body does not run again — a stage that completed 9 of 10 steps re-runs only the tenth — and the row keeps the external key it was given, so a provider deduping on that key still recognises the effect.
- Every `run` row naming an external effect (`externalKey` set) that did not complete is **re-opened**: put back to `running` with no lease, so the replay takes it over, bumps `attempt` and executes the body with `isReclaim: true`, letting a `${id}:submit` re-adopt the batch a provider is still processing instead of creating and billing a second one.
- Everything else is dropped through `StepLedger.clearExcept`: waits, signals and sleeps hold only timers and deadlines that a new attempt must re-derive, and a failed `run` row with no external key has nothing worth keeping.

A ledger without `clearExcept` cannot keep some rows and drop others. When anything has to go, everything goes — completed rows included — exactly as `job.execute` falls back on the same ledger, and the rows naming an external effect are recorded as `abandonedSteps` before they are lost. Those dropped completed signal rows do not have their wake claims released (only a deleted record's are), so a second signal that completes a replacement row with the same timestamp, creation time, position and attempt as the earlier one can replay the earlier wake and leave the stage `SUSPENDED` until its next poll finds it. Redriving onto a different definition version may leave rows the new code never requests; they are harmless and not detected.

### A deleted record loses its ledger

For `start` and for groups after the target, redrive archives external effects as `abandonedSteps` and writes a warning before deleting the stage. Its version check protects the run update, and the same transaction releases the deleted records’ signal wake keys. The reference schema cascades deletion to step rows. After commit, `stepLedger.clear(stage.id)` also cleans up external ledgers and spilled results.

Let the kernel own the redrive transaction. A caller-owned transaction may still roll back after the kernel has cleared external state. On SQLite, post-commit writes on another connection can wait on the caller’s own write lock. If cleanup fails, the redrive may already have committed. Inspect the run and its archived attempts before retrying. External ledger rows and spilled blobs can survive a failed cleanup.

Blob cleanup checks deleted and current records’ output references. It cannot protect every concurrent write or arbitrary keys a stage creates through `ctx.storage`. Use distinct keys for concurrent attempts.

## Redriving onto a different definition version

When an in-flight workflow encounters a software defect or edge case, deploying a fix creates a new workflow definition. Under definition pinning, runs created under the buggy version cannot be processed by the updated host build.

`run.redrive` provides the solution by allowing an operator to re-pin a terminal run onto an updated definition version (comparable to DBOS's fork-onto-a-new-application-version):

```typescript
await kernel.dispatch({
  type: "run.redrive",
  workflowRunId: "run-4815162342",
  from: { kind: "lastFailure" },
  definitionVersion: "latest",
});
```

### Version options

The `definitionVersion` property controls re-pinning:

- **Omitted**: Keeps the run's existing `definitionVersion`. The host dispatching the redrive must serve this pinned version; if the host serves a different definition, `assertServesRun` throws `DefinitionVersionMismatchError`. Planning a redrive against a different pipeline graph than the host that executes it is invalid.
- `"latest"`: Re-pins the run to the definition version currently served by the local host build. If this version's snapshot has not yet been persisted, `recordDefinitionVersion` registers it in `workflow_definitions`. This mode rescues runs stranded at versions no longer served by any active worker.
- **Explicit version string**: Re-pins the run to a specific version (e.g., `"2026-09-04.1"`). The explicit version must already exist in `workflow_definitions` for that `workflowId`. The dispatching host must also serve that version.

## Console redrive

The console’s `run.rerun` action dispatches `run.redrive` with a resume point and optional definition version. It supports terminal runs in `COMPLETED`, `FAILED` or `CANCELLED`. See [operational console](16-operational-console.md).

## Cross-references

- [Definition Versioning, Version-Filtered Claiming and Shadowing](./13-definition-versioning.md): Covers structural snapshots, conflict errors, and resolving stranded runs identified by `run.listVersions`.
- [Annotations — first-class provenance](./10-annotations.md): Covers annotation schema types, the `attempt` axis, and querying stage-scoped provenance records.
