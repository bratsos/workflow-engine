---
sidebar_position: 6
title: Definition Versioning
---

# Definition Versioning

A workflow definition changes every time you deploy. Runs do not stop while
you deploy. Without versioning, a run that started under a three-stage
pipeline resolves its next stage against whatever the process currently has
loaded — so adding, removing or reordering a stage silently changes the
shape of a run that is already half-finished.

The engine answers completed steps from a ledger rather than replaying
history, which makes it a *specification* engine rather than a *replay*
engine. The right answer for a specification engine is **pinning**, not patching: a run resolves against the
definition it was created under. There are no patch markers and no
`getVersion()` branches to retire.

## What the version identifies

The version is a hash of the pipeline's **structural contract**:

- every stage id, in definition order (`stageNumber`),
- every stage's execution group (which stages run in parallel),
- each stage's declared `dependencies` and `mode`,
- the normalised JSON Schema of each stage's `input`, `output` and `config`
  schemas,
- the workflow's own input and output schemas.

It deliberately **excludes** stage `name`, stage `description`, and the
bodies of `execute`, `checkCompletion` and `estimateCost`.

That exclusion is the point. Hashing source code would fork every in-flight
run when you reformat a file or edit a log line. Hashing the contract forks
only when a recorded run's
shape could actually stop lining up. Changing what a stage *does* is a
deploy concern; changing the *set and order of stages a run is halfway
through* is a run-compatibility concern.

A derived version looks like `sha256-3f2a9c81b0e4d7a6...`.

```ts
const workflow = defineWorkflow("invoice", { input: InvoiceInput })
  .pipe(extract)
  .pipe(summarise)
  .build();

workflow.definitionVersion;      // "sha256-…"
workflow.getDefinitionSnapshot(); // the structure that hash identifies
```

### Declaring the version yourself

If you would rather control forking by hand:

```ts
const workflow = defineWorkflow("invoice", { input: InvoiceInput })
  .pipe(extract)
  .pipe(summarise)
  .version("2026-09-04.1")
  .build();
```

The declared string replaces the derived hash. The engine still records the
derived structure alongside it, and refuses to register the same explicit
version with a different structure — you get a
`DefinitionVersionConflictError` at `run.create` telling you to bump it,
rather than two incompatible pipelines quietly sharing one version.

## Where the snapshot lives

`run.create` writes the snapshot to a `workflow_definitions` row keyed by
`(workflowId, version)`, and stamps the version on the run:

```
workflow_runs.definitionVersion  ->  workflow_definitions(workflowId, version)
```

The row is content-addressed, so ten thousand runs at one version share one
snapshot rather than each carrying a copy. Registration is
insert-if-absent: the first run at a version writes it, every later run
reads it back.

The snapshot stores *structure*, not code — stage bodies cannot be
serialised. What enforces the pin is therefore routing, not deserialisation:
a process only takes work whose version it can actually present.

## Concurrent registration and transaction retries

The Prisma adapter uses `INSERT ... ON CONFLICT DO NOTHING`, then reads the stored row. Concurrent registrations at `READ COMMITTED` return the winner without a duplicate-key race aborting the caller's transaction, including overlapping calls in one transaction.

At `REPEATABLE READ` or `SERIALIZABLE`, a concurrent winner may be outside the transaction's snapshot, or the insert may raise SQLSTATE `40001` / Prisma `P2034`. The adapter throws `DefinitionRegistrationRetryableError` (`code: "DEFINITION_REGISTRATION_RETRY"`, `retryable: true`) for those failures or when the follow-up read finds no row. Import it from `@bratsos/workflow-engine`. Catch it **outside the caller transaction**, let that transaction roll back, and retry the **whole caller transaction** with a fresh snapshot. The transaction may already be aborted; retrying only registration inside it cannot recover it.

## Routing work during a rolling deploy

`run.claimPending` filters on the version. A host claims a pending run only
when its build presents the run's `(workflowId, version)` pair. For an
unpinned run (`definitionVersion = null`), the workflow ID still has to match.

This needs a registry that can enumerate itself:

```ts
import { createKernel, createWorkflowRegistry } from "@bratsos/workflow-engine";

const kernel = createKernel({
  registry: createWorkflowRegistry([invoiceWorkflow, reportWorkflow]),
  // ...
});
```

`createWorkflowRegistry` implements `listWorkflows()`, which is what turns
filtering on. A hand-written `{ getWorkflow }` registry cannot enumerate, so
claiming stays unfiltered. For a custom host, pass the definitions it
serves explicitly per dispatch.

```ts
await kernel.dispatch({
  type: "run.claimPending",
  workerId,
  serves: [{ workflowId: invoiceWorkflow.id, version: invoiceWorkflow.definitionVersion }],
});
```

During a rolling deploy the result is: old hosts finish their own work, new
hosts never adopt a run whose shape they would change.

```mermaid
sequenceDiagram
    participant Old as Old host (serves v1)
    participant DB as Postgres
    participant New as New host (serves v2)
    Note over DB: pending runs pinned to v1 and v2
    Old->>DB: run.claimPending (serves v1)
    DB-->>Old: only v1 runs
    New->>DB: run.claimPending (serves v2)
    DB-->>New: only v2 runs
    Note over Old: drains its v1 runs, then shuts down
```

For a run that was already `RUNNING` when the deploy landed, the same rule
applies at execution time. `job.execute` returns
`{ ghost: true, ghostReason: "version" }` rather than running the wrong
shape — the job is re-delivered for a host that can serve it, and the run is
**not** failed. When `defer` refunds the attempt, a matching worker can reuse the same job ID and attempt. The kernel releases the idempotency key on refusal. [Custom adapters](../persistence/custom-adapters.md) can use `canReplay` to recover cached refusals.

`run.transition` and `stage.pollSuspended` leave such a run
untouched for the same reason, and so does `run.reapStuck`: a run nobody on
this build touches is not updated, so it crosses the stuck threshold looking
exactly like a wedged run, and reaping it would fail a run that is perfectly
healthy on the build that owns it. `stage.pollSuspended` additionally hands
back the poll claim it took before it discovered the mismatch — otherwise,
during a rolling deploy, a host that cannot serve the run would hold the
60-second claim lease and starve the host that can.

## Has it drained?

Pinning introduces one failure mode unpinned execution does not have: a run
whose version *no* live process presents has no host. That has to be
visible, so it is a first-class query rather than something you infer from a
run that never moves.

```ts
const { supported, versions, unservedHere } = await kernel.dispatch({
  type: "run.listVersions",
  workflowId: "invoice", // optional
});
```

Each entry reports:

| Field | Meaning |
| --- | --- |
| `definitionVersion` | the version, or `null` for unpinned runs |
| `counts` | run count per status |
| `total` / `active` | all runs / runs still needing a host (PENDING + RUNNING + SUSPENDED) |
| `drained` | `active === 0` — safe to retire the build that serves this version |
| `servedHere` | whether *this* process presents this version |
| `oldestCreatedAt` | creation time of the oldest run at this version |

`unservedHere` lists versions with live runs that this process cannot
serve. Check whether a peer serves each version. If none does, restore a
worker with the matching definition to let those runs finish.

When versioning is unavailable, the command returns `supported: false`
and an empty `versions` list.

## Moving a stranded run forward

`run.redrive` requires a `COMPLETED`, `FAILED` or `CANCELLED` run. If
you cannot restore a matching worker and choose to stop an active run,
review the effects of cancellation, including any provider batches, before
dispatching `run.cancel`. Once the run is terminal, choose a compatible
resume point on the new definition.

```ts
await kernel.dispatch({
  type: "run.redrive",
  workflowRunId,
  from: { kind: "lastFailure" },
  definitionVersion: "latest", // re-pin onto the build you are running now
});
```

`definitionVersion` accepts `"latest"` (re-pin to what this process serves)
or an explicit version that has already been registered for the workflow.
See [Retry, restart and rerun](./redriving-runs.md) for the full
`run.redrive` contract.

## Storage and routing

The [Prisma schema](../persistence/prisma-setup.md) stores the run's
`definitionVersion` and `redriveCount` on `workflow_runs`. A snapshot is
keyed by `(workflowId, version)` on `workflow_definitions`. The primary key
also serves lookups by workflow alone. Avoid a duplicate index on that column.

The Prisma adapter checks for a `workflowDefinition` delegate and lazily
probes the database catalogue. Without versioning support, runs are unpinned,
claiming is unfiltered and `run.listVersions` reports `supported: false`.
An explicit `definitionVersioning` setting skips the checks. Only set it to
`true` when the backing schema supports pinning and the adapter cannot
detect it through your wrapper.

- **Pending runs** stay pending if this host does not serve them. Use
  `run.listVersions` to find work that needs another build.
- **Jobs are filtered the same way.** The job dequeue narrows on the run's
  version as well, so a host does not claim a job it would only hand back.
  When one slips through anyway — a push transport that cannot select, or a
  version that changed after the job was enqueued — the job is *deferred*:
  returned to the queue with a delay and with the attempt given back, never
  counted against its retry budget. Declining is not failing.
- **Suspended stages are filtered the same way.** `stage.pollSuspended`
  lists only stages of runs this build serves, ordered by poll deadline and
  capped by `maxChecks` in the query.

### Opting out

Use `serves: "all"` only when every host can serve all workflows and
versions in the queue. It disables filtering during claiming, polling and
dequeuing. It leaves the recorded pins intact.

```ts
const host = createNodeHost({ kernel, jobTransport, workerId, serves: "all" });
```

`runMaintenanceTick` takes the same option for a hand-rolled host, and
`run.claimPending` / `stage.pollSuspended` take it per dispatch.

## Checking a change before you ship it

Pinning stops an incompatible change from corrupting a run, but it does not
tell you *before* you deploy that a change is incompatible — it just leaves
old runs stranded. To catch that in CI, replay recent runs' recorded ledgers
against your candidate pipeline; see
[Shadowing a definition change](../testing/shadowing.md).
