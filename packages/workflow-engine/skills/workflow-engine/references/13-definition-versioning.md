# Definition Versioning, Version-Filtered Claiming and Shadowing

With definition versioning enabled, a run stores the version of the workflow it executes. The engine saves the corresponding structural snapshot once per workflow and version. Use shadowing to check candidate definitions against recorded runs before deployment.

## How pinning works

A worker advertises the definitions it serves. The run claim, job dequeue and suspended-stage poll can filter by those versions. Keep workers for active versions until their runs drain. A terminal run can move to another served version through [redrive](14-redrive.md).

## Deriving the definition version

A workflow's definition version identifies the pipeline's **structural contract**:

- The workflow identifier (`id`),
- The workflow's canonicalised input and output schemas,
- The ordered sequence of stages, including each stage's identifier (`id`), 1-based definition order (`stageNumber`), execution group index (`executionGroup`), declared dependency stage IDs (`dependencies`), and declared execution mode (`mode`),
- The canonicalised JSON Schema representations of each stage's input schema (`inputSchema`), output schema (`outputSchema`), and configuration schema (`configSchema`).

The version deliberately **excludes**:

- Stage human-readable names (`name`) and descriptions (`description`),
- Stage execution logic (`execute`), completion checks (`checkCompletion`), and cost estimators (`estimateCost`).

```typescript
import { z } from "zod";
import { defineStage, defineWorkflow } from "@bratsos/workflow-engine";

const extractStage = defineStage({
  id: "extract",
  name: "Extract",              // excluded from the hash
  schemas: {
    input: z.object({ documentId: z.string() }),
    output: z.object({ rawText: z.string() }),
    config: z.object({}),
  },
  async execute(ctx) {
    // The body is excluded from the hash: editing it never forks a version.
    return { output: { rawText: "extracted content" } };
  },
});

const workflow = defineWorkflow("document-pipeline", {
  input: z.object({ documentId: z.string() }),
})
  .pipe(extractStage)
  .build();

// Derived hash: "sha256-..."
const version = workflow.definitionVersion;

// The raw structural snapshot object
const snapshot = workflow.getDefinitionSnapshot();
```

Excluding stage bodies is a deliberate architectural decision. Hashing source code—the default strategy in DBOS—forks every in-flight run whenever a file is reformatted, a comment is added, or a log statement is edited. Hashing the structural contract—analogous to LittleHorse's `majorVersion`—forks only when a recorded run's shape could stop lining up. Changing what a stage does internally is a deployment concern; changing the set, order, grouping, or schemas of stages a run is halfway through is a run-compatibility concern.

Schemas are included in the hash because schemas define data compatibility across stage boundaries. Adding an optional field cleanly creates a new version while allowing old runs to drain safely; in contrast, removing a required field or altering an expected payload shape without versioning corrupts in-flight executions.

### Hash computation

When an explicit version is not declared, the version is derived from the workflow snapshot:

```typescript
const DERIVED_VERSION_PREFIX = "sha256-";

function hashDefinitionSnapshot(snapshot: DefinitionSnapshot): string {
  const digest = createHash("sha256")
    .update(stableStringify(snapshot))
    .digest("hex")
    .slice(0, 32);
  return `${DERIVED_VERSION_PREFIX}${digest}`;
}
```

The snapshot is serialised using `stableStringify`, which recursively canonicalises objects by sorting keys in ascending order. JSON Schemas are normalised via `z.toJSONSchema` with `{ unrepresentable: "any", io: "input" }`. If a field cannot be converted to JSON Schema, it returns `{ $unrepresentable: true }` rather than throwing, preventing an exotic type construct from breaking definition versioning. The derived version begins with the constant prefix `DERIVED_VERSION_PREFIX = "sha256-"`, ensuring future hashing schemes can be introduced without ambiguity.

The snapshot structure conforms to `DefinitionSnapshot`:

```typescript
const DEFINITION_SNAPSHOT_FORMAT = 1;

interface DefinitionStageSnapshot {
  readonly id: string;
  readonly stageNumber: number;
  readonly executionGroup: number;
  readonly dependencies?: readonly string[];
  readonly mode?: string;
  readonly inputSchema: unknown;
  readonly outputSchema: unknown;
  readonly configSchema: unknown;
}

interface DefinitionSnapshot {
  readonly format: number;
  readonly workflowId: string;
  readonly inputSchema: unknown;
  readonly outputSchema: unknown;
  readonly stages: readonly DefinitionStageSnapshot[];
}
```

### Declaring an explicit version

If you prefer manual version management (analogous to Conductor's workflow versioning), you can supply an explicit version string using `.version()`:

```typescript
const workflow = defineWorkflow("document-pipeline", {
  input: z.object({ documentId: z.string() }),
})
  .pipe(extractStage)
  .version("v2.1.0")
  .build();

workflow.definitionVersion; // Returns "v2.1.0"
```

Calling `defineWorkflow(...).version(version: string)` overrides the derived structural hash. The getter `workflow.definitionVersion` returns the explicit version when set, or computes and caches the derived hash if omitted.

Even when an explicit version is declared, the engine still derives and stores the structural snapshot and its `structureHash` alongside the explicit version string.

## Snapshot storage and conflict detection

Workflow definitions are stored in the database table `workflow_definitions`:

```sql
CREATE TABLE "workflow_definitions" (
  "workflowId"    TEXT NOT NULL,
  "version"       TEXT NOT NULL,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "snapshot"      JSONB NOT NULL,
  "structureHash" TEXT NOT NULL,
  CONSTRAINT "workflow_definitions_pkey" PRIMARY KEY ("workflowId", "version")
);
```

The compound primary key supports exact lookups by `(workflowId, version)` and begins with `workflowId`. Avoid adding a separate index on `workflowId` without a measured need. The [reference schema](05-persistence-setup.md) also stores nullable `definitionVersion` and a `redriveCount` counter on `workflow_runs`. Keep the indexes on `definitionVersion` and `(status, workflowId, definitionVersion)`.

The definition record is written insert-if-absent at `run.create` time via `persistence.insertDefinitionIfAbsent`. Thousands of runs executing the same version share a single row in `workflow_definitions`. `RunCreateResult` returns the pinned version:

```typescript
interface RunCreateResult {
  readonly workflowRunId: string;
  readonly status: "PENDING";
  readonly definitionVersion: string | null;
}
```

### Concurrent registration and transaction retries

The Prisma adapter uses `INSERT ... ON CONFLICT DO NOTHING`, then reads the stored row. Concurrent registrations at `READ COMMITTED` return the winner without a duplicate-key race aborting the caller's transaction, including overlapping calls in one transaction.

At `REPEATABLE READ` or `SERIALIZABLE`, a concurrent winner may be outside the transaction's snapshot, or the insert may raise SQLSTATE `40001` / Prisma `P2034`. The adapter throws `DefinitionRegistrationRetryableError` (`code: "DEFINITION_REGISTRATION_RETRY"`, `retryable: true`) for those failures or when the follow-up read finds no row. Import it from `@bratsos/workflow-engine`. Catch it **outside the caller transaction**, let that transaction roll back, and retry the **whole caller transaction** with a fresh snapshot. The transaction may already be aborted; retrying only registration inside it cannot recover it.

### Conflict detection on explicit versions

Because derived versions are hashes of the structural snapshot, two identical derived versions are guaranteed to have identical structures. However, when explicit versions are used, an operator or developer might accidentally modify the pipeline's structure without bumping the version string.

When `run.create` attempts to register a definition, `persistence.insertDefinitionIfAbsent` inserts the record if absent and returns the stored row regardless. If a row already exists for `(workflowId, version)` but its `structureHash` does not match the candidate's `structureHash`, `recordDefinitionVersion` throws `DefinitionVersionConflictError`:

```typescript
class DefinitionVersionConflictError extends Error {
  constructor(
    public readonly workflowId: string,
    public readonly version: string,
    public readonly storedStructureHash: string,
    public readonly currentStructureHash: string,
  ) {
    super(
      `Workflow "${workflowId}" declares definition version "${version}", but that version is already registered with a different pipeline structure ` +
        `(stored ${storedStructureHash}, current ${currentStructureHash}). Bump the explicit version, or drop .version() to let the engine derive one from the structure.`,
    );
    this.name = "DefinitionVersionConflictError";
  }
}
```

This guard prevents two incompatible pipeline graphs from silently executing under the same explicit version identifier.

## Version-filtered claiming and rolling deploys

During a rolling deployment, hosts running the previous application build coexist with hosts running the new application build. If a host running the new build claims a run created under the old build, stage graph modifications could crash the run or skip stages.

The engine prevents this by filtering claims based on the definitions a host actually serves.

### Registry enumeration

The kernel's `WorkflowRegistry` interface supports workflow enumeration:

```typescript
interface WorkflowRegistry {
  getWorkflow(id: string): Workflow<any, any> | undefined;
  listWorkflows?(): ReadonlyArray<Workflow<any, any>>;
}
```

Supplying `listWorkflows` turns version-filtered claiming on. Use `createWorkflowRegistry` to instantiate a registry with enumeration support:

```typescript
import { createKernel, createWorkflowRegistry } from "@bratsos/workflow-engine";

const kernel = createKernel({
  registry: createWorkflowRegistry([workflowA, workflowB]),
  persistence,
  jobTransport,
  blobStore,
  eventSink,
  clock,
});
```

`createWorkflowRegistry` verifies that workflow IDs are unique and implements `listWorkflows`. If a manual `{ getWorkflow }` registry without `listWorkflows` is provided, version filtering is disabled, and claiming remains unfiltered.

### Claiming query mechanism

With an enumerating registry, `run.claimPending` derives the served `(workflowId, version)` pairs and passes them as `serves` to persistence. For a safe integer `maxClaims` greater than one it first tries `claimPendingRuns(maxClaims, { now, serves })`. PostgreSQL supports this path inside the kernel transaction with the standard Prisma claim implementation and `$queryRawUnsafe`. If the optional method is missing or returns `undefined`, the kernel uses `claimNextPendingRun` per claim. An empty array from the batch method means there was no work.

```typescript
interface ServedDefinition {
  workflowId: string;
  version: string;
}
```

PostgreSQL claims rows in priority order with `FOR UPDATE SKIP LOCKED`. For two distinct workflow IDs and versions the following example binds the page size as `$10`. The one-run path uses `LIMIT 1`.

```sql
WITH claimed AS (
  SELECT id
  FROM "workflow_runs"
  WHERE status = $1::"Status"
    AND (("workflowId", "definitionVersion") IN (($4, $5), ($6, $7))
      OR ("definitionVersion" IS NULL AND "workflowId" IN ($8, $9)))
  ORDER BY priority DESC, "createdAt" ASC
  LIMIT $10
  FOR UPDATE SKIP LOCKED
)
UPDATE "workflow_runs"
SET status = $2::"Status",
    "startedAt" = ($3::timestamptz AT TIME ZONE 'UTC'),
    "updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC'),
    version = version + 1
FROM claimed
WHERE "workflow_runs".id = claimed.id
RETURNING "workflow_runs".*
```

Bind each pair starting at `$4`, followed by the distinct workflow IDs and the batch limit. Apply the filter before `LIMIT`. A pinned run requires a matching pair. An unpinned run (`definitionVersion IS NULL`) requires only the workflow ID. An empty list claims nothing. Omitting the filter at the persistence layer permits any pending run.

`run.claimPending` and `stage.pollSuspended` derive their filters from the registry unless given an explicit `readonly ServedDefinition[]` or `"all"`. Both hosts forward `serves` to those commands and use `Kernel.servedDefinitions()` for dequeue by default. Keep the filter enabled on workers that serve only part of a fleet.

### Handling unserved runs across handlers

During rolling deployments or when workloads are partitioned across dedicated worker pools, a host will encounter runs it does not serve:

- **Pending runs**: A `PENDING` run at a version the claiming host does not serve is ignored by the SQL claim query. It is left `PENDING` in the database, waiting for a host that serves its version. It is never marked `FAILED` with `WORKFLOW_NOT_FOUND`.
- **The job dequeue**: A job carries its run's version on the payload as `_definitionVersion`, and `dequeue({ serves })` filters on it, so in a fleet a host rarely claims a job it cannot execute. A transport that cannot express the filter may ignore it; the kernel's version-ghost handling below is the backstop.
- **Running jobs (`job.execute`)**: If a job is dequeued by a worker whose build does not serve the run's pinned version, `handleJobExecute` catches the mismatch via `assertServesRun`. Instead of failing the stage or run, it returns `{ outcome: "failed", ghost: true, ghostReason: "version", error: ... }`. The host re-delivers the job, and the run remains `RUNNING`. When the transport implements the optional `JobQueue.defer(jobId, nextPollAt, reason, fence?)`, `executeJobWithHeartbeat` returns the job to `PENDING` through it with `deferred: true`, offered again after `HOST_DEFAULTS.versionDeferMs` (30 s) and **without** spending an attempt — a mismatch clears when a deploy finishes, not on the next tick, and re-delivering through the failure path would exhaust a three-attempt budget in about fifteen seconds. A transport without `defer` falls back to `fail(jobId, error, true)`, which is correct but bounded by the budget. A version refusal releases the attempt's idempotency key. The matching worker can execute that same attempt. See [custom persistence](05-persistence-setup.md) for `canReplay`. The complete set of `ghostReason` values is `"orphan" | "race" | "version"`.
- **Transitions and polling**: `run.transition` and `stage.pollSuspended` verify `servesRun(run, workflow)`. If the current host does not serve the run, the handlers no-op. `getSuspendedStages(beforeDate, { limit, serves })` applies the filter in the query that lists ready stages, so an unserving host normally never claims a stage's poll lease at all; a stage that slips through (a run whose version changed between the query and the claim) is handed back to the deadline the row already had rather than released to `now`, so it neither churns two version-bumping writes per tick nor permanently occupies a candidate slot in the `maxChecks` window.
- **Stuck run reaper (`run.reapStuck`)**: When sweeping for wedged runs, `run.reapStuck` skips runs whose pinned version is not served by the local host. An unserved run receives no local updates and quickly exceeds the stuck timeout threshold; reaping it would fail a run that is executing normally on a peer worker.

### Why there is no automatic reaper for unserved runs

The engine deliberately provides **no automatic timeout-based reaper** for runs with unserved definition versions.

An unserved version on this host may be active on another worker. Check `run.listVersions` across deployments before retiring a worker pool. Keep a worker serving each version while active runs drain.

## Inspecting drain status: run.listVersions

To verify that old definition versions have finished processing before retiring an application build, dispatch the `run.listVersions` command:

```typescript
const result = await kernel.dispatch({
  type: "run.listVersions",
  workflowId: "document-pipeline", // optional filter
  definitionVersion: "sha256-...",  // optional filter
});
```

### Types

```typescript
interface RunListVersionsCommand {
  readonly type: "run.listVersions";
  readonly workflowId?: string;
  readonly definitionVersion?: string;
}

interface DefinitionVersionSummary {
  readonly workflowId: string;
  /** null for an unpinned run. */
  readonly definitionVersion: string | null;
  /** Run count broken down by status. */
  readonly counts: Readonly<Record<string, number>>;
  /** Total runs recorded at this version. */
  readonly total: number;
  /** Active runs: PENDING + RUNNING + SUSPENDED. */
  readonly active: number;
  /** True when active === 0. Safe to decommission workers. */
  readonly drained: boolean;
  /** Whether the current process serves this definition version. */
  readonly servedHere: boolean;
  /** Creation timestamp of the oldest run recorded at this version. */
  readonly oldestCreatedAt: Date | null;
}

interface RunListVersionsResult {
  /** False when the database schema predates definition versioning. */
  readonly supported: boolean;
  /** Summaries sorted newest-first by oldestCreatedAt, unpinned runs last. */
  readonly versions: readonly DefinitionVersionSummary[];
  /** Versions with active runs that this process cannot execute. */
  readonly unservedHere: readonly DefinitionVersionSummary[];
}
```

When definition versioning is unavailable, `supported` is `false` and both arrays are empty. A row with `servedHere: false` and `active > 0` identifies work this build cannot serve. Check peer deployments and restore a matching worker if needed. Only a terminal run can be re-pinned through [redrive](14-redrive.md).

## Persistence adapter surface: PersistenceCore

Custom persistence implementations must implement the definition versioning contract on `PersistenceCore`:

```typescript
interface WorkflowDefinitionRecord {
  workflowId: string;
  version: string;
  createdAt: Date;
  snapshot: unknown;
  structureHash: string;
}

interface CreateDefinitionInput {
  workflowId: string;
  version: string;
  snapshot: unknown;
  structureHash: string;
}

interface DefinitionVersionCount {
  workflowId: string;
  definitionVersion: string | null;
  status: Status;
  count: number;
  oldestCreatedAt: Date | null;
}

interface DefinitionVersionCountFilter {
  workflowId?: string;
  definitionVersion?: string;
  status?: readonly Status[];
}

interface PersistenceCore {
  supportsDefinitionVersioning(): boolean;

  /** Optional: confirm the answer above against the live database, once. */
  ensureDefinitionVersioningDetected?(): Promise<boolean>;

  insertDefinitionIfAbsent(
    input: CreateDefinitionInput,
  ): Promise<WorkflowDefinitionRecord | null>;

  getDefinition(
    workflowId: string,
    version: string,
  ): Promise<WorkflowDefinitionRecord | null>;

  countRunsByDefinitionVersion(
    filter?: DefinitionVersionCountFilter,
  ): Promise<DefinitionVersionCount[]>;

  claimPendingRuns?(
    limit: number,
    options: { now: Date; serves?: readonly ServedDefinition[] },
  ): Promise<WorkflowRunRecord[] | undefined>;

  claimNextPendingRun(options?: {
    now?: Date;
    serves?: readonly ServedDefinition[];
  }): Promise<WorkflowRunRecord | null>;

  getSuspendedStages(
    beforeDate: Date,
    options?: { limit?: number; serves?: readonly ServedDefinition[]; includeSettlements?: boolean },
  ): Promise<WorkflowStageRecord[]>;
}
```

- `supportsDefinitionVersioning()` reports whether the adapter can pin definitions. If disabled, runs are unpinned.
- `ensureDefinitionVersioningDetected()`: Optional. An adapter whose capability answer comes from something other than the database (the Prisma adapter reads the generated client) implements it to confirm that answer against the live schema once, lazily; the kernel awaits it before any path that would write the versioning columns. It must be safe inside a caller's transaction, so it may not issue a statement that can fail.
- `insertDefinitionIfAbsent(input)`: Inserts the definition snapshot if `(workflowId, version)` does not exist, and returns the persisted record in both insert and conflict cases. Returns `null` if versioning is unsupported.
- `getDefinition(workflowId, version)`: Fetches a definition snapshot by compound key, or returns `null` if not found.
- `countRunsByDefinitionVersion(filter)`: Aggregates run counts grouped by `(workflowId, definitionVersion, status)`. Returns an empty array if versioning is unsupported.
- `ServedDefinition`: Evaluated as a compound pair `(workflowId, version)` to ensure workflows declaring matching explicit versions (such as `"1.0.0"`) do not collide. `claimNextPendingRun({ serves })` must claim a pinned run only when the pair is listed, an unpinned run only when a listed pair names its workflow, and nothing at all for an empty list; omitted, it claims any pending run.
- `getSuspendedStages(beforeDate, { limit, serves, includeSettlements })`: Owns both narrowings — rows oldest `nextPollAt` first, capped at `limit`, and filtered by `serves` evaluated against the stage's run. An adapter with no `definitionVersion` column may ignore `serves`, because such a database has no pinned runs; it must not ignore `limit`. When `includeSettlements` is true, also return `COMPLETED` and `FAILED` stages with a due `nextPollAt`, so polling can retry job settlement without executing those stages.

### Feature detection in Prisma

The built-in Prisma adapter detects definition versioning capability in two stages. First, **structurally** and synchronously, by inspecting whether `prisma.workflowDefinition` exists on the generated client object (on Prisma 8, on the `fromPrisma8(db)` client, which has the delegate when the contract has the `WorkflowDefinition` model):

```typescript
function detectDefinitionVersioning(prisma: PrismaClient): boolean {
  const model = prisma.workflowDefinition;
  return (
    typeof model?.findUnique === "function" &&
    typeof model?.create === "function"
  );
}
```

Prisma verifies the live schema once through `ensureDefinitionVersioningDetected`. PostgreSQL uses `to_regclass` and `pg_catalog.pg_attribute`. SQLite uses `sqlite_master` and `pragma_table_info`. Probe the catalog instead of querying a table that may be absent. A failing query can abort the surrounding PostgreSQL transaction. Transactional clones share the detection result.

Leave `definitionVersioning` unset for automatic detection. Set it to `false` to disable pinning or `true` for a custom client whose model surface is hidden and whose schema you have verified. Recreate the adapter after changing schema capabilities.

## Shadowing: checking compatibility before deployment

Definition pinning ensures that deployed pipeline changes will not corrupt running executions. However, pinning alone cannot warn you before a deployment that an updated pipeline is incompatible with in-flight runs—it simply leaves those runs waiting for an old host.

The shadowing utilities in `@bratsos/workflow-engine/testing` evaluate candidate workflow definitions against real recorded run state from production or staging databases.

### CI sweep: shadowVersions

`shadowVersions` inspects every definition version that currently holds active runs and validates candidate workflow definitions against the recorded snapshots:

```typescript
import {
  assertShadowCompatible,
  shadowVersions,
} from "@bratsos/workflow-engine/testing";

const report = await shadowVersions({
  persistence, // Connected to staging/production database
  candidates: [invoiceWorkflowCandidate, reportWorkflowCandidate],
  statuses: ["PENDING", "RUNNING", "SUSPENDED"], // Optional default
});

// Throws an Error with detailed failure lines if incompatible
assertShadowCompatible(report);
```

#### Types

```typescript
interface ShadowVersionsOptions {
  readonly persistence: Pick<
    WorkflowPersistence,
    | "getDefinition"
    | "supportsDefinitionVersioning"
    | "countRunsByDefinitionVersion"
  >;
  readonly candidates: ReadonlyArray<Workflow<any, any>>;
  readonly statuses?: readonly string[];
}

interface ShadowVersionResult {
  readonly workflowId: string;
  readonly version: string;
  readonly runCount: number;
  readonly drifts: readonly DefinitionDrift[];
  readonly compatible: boolean;
}

interface ShadowVersionsReport {
  readonly supported: boolean;
  readonly versions: readonly ShadowVersionResult[];
  readonly incompatible: readonly ShadowVersionResult[];
  readonly ok: boolean;
}
```

### Targeted run analysis: shadowRuns

To inspect individual runs and validate stage configurations and outputs, use `shadowRuns`:

```typescript
import {
  assertShadowCompatible,
  shadowRuns,
} from "@bratsos/workflow-engine/testing";

const report = await shadowRuns({
  persistence,
  candidates: [candidateWorkflow],
  runIds: ["run-101", "run-102"],
  stepLedger, // Optional: validates durable step records
  blobStore,  // Optional: resolves externalised stage outputs
});

assertShadowCompatible(report);
```

#### Types

```typescript
interface ShadowRunsOptions {
  readonly persistence: Pick<
    WorkflowPersistence,
    | "getRun"
    | "getStagesByRun"
    | "getDefinition"
    | "supportsDefinitionVersioning"
  >;
  readonly candidates: ReadonlyArray<Workflow<any, any>>;
  readonly runIds: readonly string[];
  readonly stepLedger?: Pick<StepLedger, "list">;
  readonly blobStore?: { get(key: string): Promise<unknown> };
}

interface ShadowIssue {
  readonly code: ShadowIssueCode;
  readonly stageId?: string;
  readonly message: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

interface ShadowRunResult {
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly pinnedVersion: string | null;
  readonly candidateVersion: string | null;
  readonly recordedStages: readonly string[];
  readonly recordedSteps: Readonly<Record<string, readonly string[]>>;
  readonly issues: readonly ShadowIssue[];
  readonly compatible: boolean;
}

interface ShadowReport {
  readonly runs: readonly ShadowRunResult[];
  readonly compatible: readonly ShadowRunResult[];
  readonly incompatible: readonly ShadowRunResult[];
  readonly ok: boolean;
}
```

When `stepLedger` is supplied, durable step IDs written by each stage are retrieved and populated into `recordedSteps`. If a stage was removed in the candidate but holds durable step entries, `STEP_LEDGER_ORPHANED` is raised.

When `blobStore` is provided, stages whose outputs exceeded inline thresholds and spilled to storage are fetched and evaluated against candidate output schemas. Without `blobStore`, only inline outputs are validated, and externalised outputs are skipped.

### Shadow issue codes

`ShadowIssueCode` categorises structural and schema incompatibilities:

| Issue Code | Meaning |
| --- | --- |
| `WORKFLOW_MISSING` | No candidate workflow definition was provided for the run's workflow identifier. |
| `STAGE_REMOVED` | A stage recorded in the existing run does not exist in the candidate definition. |
| `EXECUTION_GROUP_CHANGED` | A recorded stage has been reassigned to a different execution group. |
| `STAGE_ORDER_CHANGED` | A recorded stage has shifted to a different index in definition order. |
| `STAGE_INSERTED_BEFORE_CURSOR` | The candidate definition inserts a stage into an execution group the run has already passed, meaning the run would never execute it. |
| `CONFIG_REJECTED` | The stage config stored on the run fails the candidate's stage `configSchema`. |
| `OUTPUT_REJECTED` | A completed stage's recorded output fails the candidate's stage `outputSchema`. |
| `STEP_LEDGER_ORPHANED` | A stage removed by the candidate still has active step records in the durable step ledger. |
| `SNAPSHOT_DRIFT` | Pinned and candidate structural snapshots differ in an aspect not covered by the preceding codes. |

Stages appended after the execution cursor that the run has reached are compatible; the run will execute them when it progresses to their execution group.

### Limitations of shadowing

Shadowing statically validates workflow graphs, stage schemas, stored configurations, and stage outputs.

Shadowing **cannot** verify that a dynamic stage execution body will produce identical durable step keys (`ctx.step.run`, `ctx.step.waitFor`). Step keys are generated dynamically during execution; no static or ledger analysis can predict keys prior to code execution. If a stage body renames an internal step key, shadowing will not register an incompatibility; upon resume, the stage will simply execute the renamed step freshly.
