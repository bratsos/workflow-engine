# The Operational Console

The `@bratsos/workflow-engine-console` package provides an embeddable operational interface for monitoring runs, inspecting stage and step execution, diagnosing queue health, and dispatching operator interventions. It compiles to a framework-agnostic `(Request) => Promise<Response>` handler with an embedded single-page UI, opening no database connections and running no background daemons of its own. Reads execute through a read port constructed over an existing Prisma client or transaction, ensuring queries run within the host application's session under its row-level security policies. Writes dispatch kernel commands rather than issuing raw SQL. This reference covers mounting the console handler, configuring authorisation, query timeout semantics, keyset pagination requirements, and local development usage.

## Architecture and security model

The console runs embedded inside the host application rather than as a standalone service. The workflow engine stores state in PostgreSQL, where multi-tenant architectures commonly isolate data using row-level security (RLS) policies evaluated against session state (such as `SET LOCAL app.current_tenant_id = '...'`).

A separate dashboard process connecting through its own connection pool establishes a separate database session. In that topology, row-level security cannot be scoped to the caller's session: the dashboard must either connect with a privileged role that bypasses RLS entirely—exposing all tenants' workflow executions to any console operator—or it sees no records at all.

To maintain tenant boundaries, the console never opens its own database connection. You construct its read port (`ConsoleReadPort`) directly from the Prisma client or transaction client your application already holds, on Prisma 6, 7 or 8. A Prisma 8 client has no model delegates, so wrap it first: `createPrismaConsoleReadPort(fromPrisma8(db))`, with `fromPrisma8` from `@bratsos/workflow-engine/persistence/prisma`, and inside a transaction `fromPrisma8(tx, { contract: db.contract })`. Every snippet below that builds a reader from `prisma` or `tx` is the Prisma 6 or 7 form. Authentication is handled upstream by your application framework; the console's `authorize` callback answers only whether the authenticated principal has permission to perform a specific action within that session.

The order in the host's own request pipeline is therefore: authenticate the
request, open the tenant transaction (or set the session variables) you
already open for the rest of the application, then hand the `Request` to the
console handler. The handler evaluates `authorize({ action, request, runId, stageId, stepId })`,
runs its reads on the client you gave it, and dispatches any write as a kernel
command.

The package declares `@bratsos/workflow-engine` as a peer dependency and has zero runtime dependencies. It is published as an ES module (`"type": "module"`) under MIT, exporting:
- `.` (main entry point: `createWorkflowConsole`, `createPrismaConsoleReadPort`, types)
- `./node` (`toNodeHandler` bridge for Node.js stream interfaces)
- `./testing` (`createInMemoryConsoleReadPort` for tests)
- `workflow-console` CLI binary (`./dist/cli.js`)

## Setup and mounting

`createWorkflowConsole` accepts an options object and returns a standard Fetch API handler `(request: Request) => Promise<Response>`.

```typescript
export interface WorkflowConsoleOptions {
  /** Reads run on this. Built from the caller's client or transaction. */
  reader: ConsoleReadPort;
  /** Per-request authorisation. Omitted means all actions are denied. */
  authorize?: (context: ConsoleAuthorizeContext) => boolean | Promise<boolean>;
  /** Required only when `actions` is true. */
  kernel?: ConsoleKernel;
  /** Write actions are off unless this is true. Defaults to false. */
  actions?: boolean;
  /** Mount path prefix if the handler cannot derive it from request.url. */
  basePath?: string;
  /** UI poll interval in ms. Defaults to 5000. 0 turns polling off; otherwise 1 to 2147483647 (else a RangeError at creation). */
  pollIntervalMs?: number;
  /** Fix the poll interval and hide the UI interval picker. */
  forcePollInterval?: boolean;
  /** Supply a CSP nonce for the injected inline config script. */
  cspNonce?: (request: Request) => string | undefined;
  /** Invoked after each successfully executed write action. */
  onAction?: (event: ConsoleActionEvent) => void | Promise<void>;
}
```

### Next.js App Router

Mount the handler as a catch-all route at `app/admin/console/[[...path]]/route.ts`:

```typescript
import {
  createPrismaConsoleReadPort,
  createWorkflowConsole,
} from "@bratsos/workflow-engine-console";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reader = createPrismaConsoleReadPort(prisma);

const handler = createWorkflowConsole({
  reader,
  authorize: async ({ action, request }) => {
    const session = await getSession(request);
    if (!session) return false;

    if (action === "run.cancel" || action === "run.rerun" || action === "step.signal" || action === "deadLetters.replay") {
      return session.user.role === "admin";
    }
    return session.user.role === "admin" || session.user.role === "operator";
  },
});

export const GET = handler;
export const POST = handler;
```

### Runtimes with native `Request`/`Response`

Hono, Cloudflare Workers, Deno, and Bun invoke the handler directly:

```typescript
// Hono
app.all("/admin/console/*", (c) => handler(c.req.raw));

// Cloudflare Workers / Bun fetch handler
export default {
  fetch(request: Request) {
    return handler(request);
  },
};
```

### Express, Fastify, and `node:http`

Runtimes using Node.js `IncomingMessage` and `ServerResponse` streams use `toNodeHandler` from `@bratsos/workflow-engine-console/node`:

```typescript
import express from "express";
import {
  createPrismaConsoleReadPort,
  createWorkflowConsole,
} from "@bratsos/workflow-engine-console";
import { toNodeHandler } from "@bratsos/workflow-engine-console/node";

const app = express();
const reader = createPrismaConsoleReadPort(prisma);
const handler = createWorkflowConsole({ reader, authorize });

app.use("/admin/console", toNodeHandler(handler));
```

### Scoping within an existing transaction

When evaluating queries under active row-level security session variables, instantiate `createPrismaConsoleReadPort` over the active transaction client:

```typescript
export async function GET(request: Request): Promise<Response> {
  const session = await getSession(request);
  if (!session) return new Response("Unauthorized", { status: 401 });

  return prisma.$transaction(async (tx) => {
    // Parameterised: the tenant id comes from the session, never from the URL.
    await tx.$queryRaw`SELECT set_config('app.current_tenant_id', ${session.tenantId}, true)`;

    const reader = createPrismaConsoleReadPort(tx);
    const handler = createWorkflowConsole({
      reader,
      authorize: () => true, // Identity and tenant already checked
    });

    return handler(request);
  }, { isolationLevel: "RepeatableRead" });
}

export const POST = GET;
```

On Prisma 8 the same shape is `db.transaction(async (tx) => { const reader = createPrismaConsoleReadPort(fromPrisma8(tx, { contract: db.contract })); ... })`.

## Authorisation

Authorisation is **denied by default**. If the `authorize` option is omitted, every action is rejected with an HTTP 403 response. If the `authorize` callback throws an error, the catch block fails closed and access is denied. Only an explicit return value of `true` allows the action.

The reason for this design is security in multi-tenant environments: a permissive default would leak tenant execution data to anyone accessing an unconfigured route if a developer forgot a line of configuration.

The action vocabulary consists of discrete capability strings rather than HTTP verbs:

```typescript
export const CONSOLE_ACTIONS = [
  "runs.read",
  "run.read",
  "queue.read",
  "suspended.read",
  "deadLetters.read",
  "workers.read",
  "costs.read",
  "run.cancel",
  "run.rerun",
  "step.signal",
  "deadLetters.replay",
] as const;

export type ConsoleAction = (typeof CONSOLE_ACTIONS)[number];

export const WRITE_ACTIONS: readonly ConsoleAction[] = [
  "run.cancel",
  "run.rerun",
  "step.signal",
  "deadLetters.replay",
] as const;
```

The callback receives a `ConsoleAuthorizeContext`:

```typescript
export interface ConsoleAuthorizeContext {
  action: ConsoleAction;
  request: Request;
  runId?: string; // Defined for run-scoped actions: "run.read", "run.cancel", "run.rerun", "step.signal"
  stageId?: string; // Defined for "step.signal"
  stepId?: string; // Defined for "step.signal"
}
```

## Actions and kernel dispatch

Write actions are disabled by default (`actions: false`). Setting `actions: true` requires passing a `kernel` instance. If `actions: true` is passed without a `kernel`, the constructor throws an error immediately:

```
createWorkflowConsole: `actions: true` needs a `kernel` to dispatch to. Console writes go through kernel commands, never SQL.
```

The console never executes direct `UPDATE` or `DELETE` SQL statements against database tables. All state modifications dispatch commands through the engine's kernel:

- `"run.cancel"`: Dispatches `{ type: "run.cancel", workflowRunId, reason }`
- `"run.rerun"`: Dispatches `{ type: "run.redrive", workflowRunId, from, definitionVersion? }`
- `"step.signal"`: Dispatches `{ type: "step.signal", workflowRunId, stageId, stepId, payload }`
- `"deadLetters.replay"`: Dispatches `{ type: "plugin.replayDLQ", maxEvents }`

`POST /runs/:id/rerun` takes `fromStageId` (which becomes `from: { kind: "stage", stageId }`), or a `from` of `{ kind: "lastFailure" | "start" | "stage" }`, and an optional `definitionVersion` — `"latest"` or a registered version. One of `fromStageId` or `from` is required, and a malformed `from` is a 400 rather than a fall back to the default mode: an operator who asked to restart a whole run must not silently get a retry of one stage.

A pinned run can wait indefinitely if no deployment serves it. Restore a matching worker to let active runs drain. Once a run is terminal, `run.redrive` with `definitionVersion: "latest"` can re-pin it to the definition served by the console’s kernel. See [definition versioning](13-definition-versioning.md).

`POST /runs/:runId/stages/:stageId/steps/:stepId/signal` completes a `waitForSignal` durable step from the console — the human-approval case, where the thing a stage is waiting on is an operator. The body is `{ payload: <json> }`; `payload` is optional and defaults to `null`. The kernel's refusals map to HTTP statuses rather than a 500: an unknown run or stage is a 404, and a step that is not a pending signal (previously used as a `run` step, or already failed) is a 409 carrying the kernel's message. Signalling an already-completed step is idempotent and returns `alreadyCompleted: true`. `StepSummary` carries `kind`, `status`, `deadlineAt` and `externalKey`, so the UI offers *Deliver signal* only on a step with `kind === "signal"` and `status === "pending"`, and shows the external key on `run` steps. A custom `ConsoleKernel` must accept `step.signal`.

Bypassing SQL updates ensures that execution leases, state machine transitions, idempotency checks, and outbox event emissions are preserved by the authoritative engine kernel.

When an action succeeds, the optional `onAction` callback is invoked for audit logging:

```typescript
export interface ConsoleActionEvent {
  action: ConsoleAction;
  runId?: string;
  stageId?: string; // "step.signal" only
  stepId?: string;  // "step.signal" only
  request: Request;
  result: unknown;
  at: Date;
}
```

## The read port and query timeouts

All database queries are executed via the `ConsoleReadPort` interface:

```typescript
export interface ConsoleReadPort {
  readonly capabilities: ConsoleCapabilities;
  listRuns(query: RunListQuery): Promise<RunListPage>;
  getRunDetail(runId: string, options?: RunDetailOptions): Promise<RunDetail | null>;
  listRunEvents(runId: string, afterSequence: number, limit?: number): Promise<RunEvent[]>;
  getQueueHealth(): Promise<QueueHealth>;
  listSuspendedStages(limit?: number): Promise<SuspendedStage[]>;
  listDeadLetters(limit?: number): Promise<DeadLetter[]>;
  listWorkers(): Promise<WorkerInstance[]>;
  getCosts(query: CostQuery): Promise<CostBucket[]>;
}

export interface ConsoleCapabilities {
  runs: boolean;
  steps: boolean;
  annotations: boolean;
  queue: boolean;
  suspended: boolean;
  deadLetters: boolean;
  workers: boolean;
  costs: boolean;
}
```

`listRunEvents(runId, afterSequence, limit)` (`GET /api/runs/:id/events?afterSequence=N&limit=L`) returns the run's outbox rows with a sequence above `afterSequence`, in order, at most `limit`. It may return fewer than `limit` while rows remain (the Prisma reader reads at most `limit` sequences past the first row it finds, so removed rows or a gap shorten an answer); only an empty answer means none remain, so a caller reads again from the last sequence returned until it gets one. A sequence past the column's range (2,147,483,647) returns none.

`RunListFilters.tenantId` matches the full tenant ID exactly. Use the Tenant ID field in the runs list or `GET /api/runs?tenantId=tenant-a`, and keep the same filter when following the cursor. Omitting it includes runs across tenants and runs with no tenant ID. The list shows a Tenant column when the page contains tenant IDs. This filter only changes the view. Anyone who can open the console can see every tenant available to its reader by clearing the filter. Enforce tenant access in the application's authorization and database policies.

`RunSummary` carries `definitionVersion` and `redriveCount`, so the runs list and the run detail both show them (the runs table has a Version column with the redrive count as a `+N` suffix), and `RunListFilters.definitionVersion` — `GET /api/runs?definitionVersion=…` — answers the question versioning creates: show me everything still pinned to the old version. The other list filters are `status` (repeatable), `workflowId`, `workflowType`, `from` and `to`. `StepSummary` carries `externalKey` next to `kind`, `status` and `deadlineAt`.

`RunDetail.stageEvents` (optional) is `{ events: StageEvent[]; after: number; lastSequence: number; complete: boolean; more: boolean }`: the run's `stage:started`, `stage:suspended`, `stage:retrying`, `stage:failed` and `stage:completed` outbox rows and its `workflow:created`, `workflow:started`, `workflow:completed`, `workflow:failed` and `workflow:cancelled` rows as `{ sequence, eventType, occurredAt, stageId, error, errorTruncated, causationId }` (`stageId` is null on the run-level rows; `causationId` is the row's causation id on `stage:*` rows and null on the run-level ones; `error` on `stage:retrying` and `stage:failed`, capped at 2,000 characters), read apart from the 200-row `events` list with only those two payload fields extracted. `RunDetailOptions.stageEventsAfter` (`GET /api/runs/:id?stageEventsAfter=N`) returns only the rows with a sequence above `N`; the page keeps what it has read and asks for the rest, so a refresh reads the run's new outbox rows. One read covers at most 10,000 outbox sequences past `N` and returns at most 2,000 events, so its cost is bounded whatever the run's size, and in every state of the table's statistics (none, the empty table's, current, stale): the run's highest sequence is read as `ORDER BY sequence DESC LIMIT 1`, which stays a backward probe of the run's index where `max(sequence)` is planned as a scan of the run's whole range under stale statistics. `lastSequence` is the highest outbox sequence the read covers (the run's highest, `N + 10,000` when that is lower, or the sequence of its last event when it stopped at 2,000 events; `N` when none is newer); `complete` is true only when every sequence in `(after, lastSequence]` has a retained row, and a first read (`N` = 0) that finds no row is false, because a run's outbox starts at sequence 1 with `workflow:created`. The page takes a first read as covering the run from its start only when it also begins with that `workflow:created`: a store numbers a run's rows from the highest it still holds, so after every row of a run was removed a redrive's `workflow:started` is sequence 1 again; `more` is true when rows past `lastSequence` remain. The page asks again from `lastSequence` at once while `more`, as long as each read advances and polling is on, at most four such reads (`CATCH_UP_READS_PER_INTERVAL`) per poll interval, and shows the stages as still loading meanwhile (at the default 5-second interval a run of 400,000 sequences takes 40 reads, about 50 seconds); with polling off it makes no request on its own ("Refresh now" reads one more part, and resuming continues from what it holds); it merges only a response that continues what it holds (one view per run, a first page only from `after` 0). The UI builds the **Attempts by stage** section from it. An attempt opens at `stage:started`. A second one while an attempt is open shows that the stage started again and not how the earlier execution ended: the earlier attempt is closed as `lost` ("no end recorded"), its step window closes at the new start (steps are placed by time only), and the new attempt is a `redelivery`, which the stage row's `attempt` does not count. Causes that leave this record include a worker that stopped or lost its lease, a job delivered again while it still ran, and an outcome that could not be written after the stage's code ran; the page lists them and picks none. It stays open through `stage:suspended` and the poll that resumes it, and closes at `stage:completed`, `stage:failed` or `stage:retrying`; a `stage:retrying` while the stage was suspended is a `stage.pollSuspended` retry and opens the next attempt at that event, otherwise the next attempt opens at the next `stage:started`. `run.cancel` writes no stage event, so `workflow:cancelled` ends the open attempt as cancelled; `workflow:started` (the first claim and every redrive) finds none open, and the next `stage:started` is a `rerun`. A `stage:started` after an ended attempt with no redrive between is a `restart`. A `stage:failed` with no attempt open, for a stage that was waiting (`run.reapStuck`), is a failed attempt that never started (`executed: false`). One `job.execute` writes a stage's start and that execution's end under one causation id; an end written under the id of an earlier retained start, not the one that opened the current attempt, is an earlier execution's outcome recorded late, and the stage is `unproven-boundary` (polls and `run.reapStuck` write ids of their own). A step row keeps only its latest state, so it is listed under the attempt whose time window contains its `updatedAt`, and under none (a separate "not assignable" list) when that matches zero or two attempts. The history is built from the events the outbox still holds. `engine.prune` can remove published events from terminal runs. Targeted `run.purge` deletes the run and its outbox history together. The history is used only when the events read form an unbroken range from the run's `workflow:created` at sequence 1, which finds every row removed from the start or the middle. Rows removed from the end are found only when what remains contradicts the run or stage rows: the store numbers a run's next row one past the highest it holds, so once the run writes again the range is unbroken, and a crash re-delivery or a poll retry recorded only in removed rows is not shown (the page says this in one line wherever it shows a history). The checks, none resting on the numbering: the run's own events follow the engine's order (`workflow:created` first, one claim `workflow:started`, every later `workflow:started` a redrive after `workflow:completed`, `workflow:failed` or `workflow:cancelled`, `workflow:completed` only while running); the redrives so found equal `redriveCount` exactly (fewer: `fewer-redrives`; more: `run-inconsistent`); the run state the last of them leaves is the run row's status (`run-inconsistent` with `runMismatch` `order`, `redrives` or `status`); and the stage row agrees with them: its status (a `SUSPENDED` row needs a retained `stage:suspended`, a `CANCELLED` row a retained `workflow:cancelled`, a `PENDING` row a job retry or a redrive to wait for; after a redrive also the status and error the row had before it, with a later cancel applied, for a row the redrive kept), its `attempt` (0, plus 1 per job retry and per poll retry; after a redrive one of the values the redrive modes give: kept, reopened at plus 1, created one past the highest replaced, or created at 0), its `startedAt` (not later than the last retained `stage:started` when no redrive followed it; before a stage's first start the Prisma store has stamped the row with its creation time and the in-memory store leaves it null, so a row with no retained start is not read for it), its `completedAt` (not later than the event that ended a `COMPLETED` or `FAILED` stage) and its `errorMessage` (the last error event's text). The engine stamps the row before it writes the event in one transaction of one process, so a row stamped later than the last retained event shows that events after it are not retained; these two are the only time comparisons that decide availability, so clock differences between hosts do not make a healthy run unavailable. Steps are placed by comparing their `updatedAt` with event times other processes may have stamped, so the page says it places them by recorded times. Labels speak of recorded events ("First run recorded", "N recorded attempts"); a stage shows "No start of this stage is recorded" only when it has no event in a history from sequence 1, status `PENDING`, `SKIPPED` or `CANCELLED`, and an `attempt` the redrive rules give before any execution (0 without a redrive); its `startedAt` is not read for this, since the stores differ there. Otherwise the stage shows its latest attempt only and says why: no stage events from the reader, rows missing (removed by SQL, or no `workflow:created` first), no row of the run retained, still reading (or, paused, reading no more on its own), fewer retained redrives than the run's `redriveCount`, run events that contradict the engine's order or the run row, no lifecycle event of a stage whose row says it ran, events that contradict each other or an end that cannot be attributed, an event with no readable time, or a disagreement with the named row field. A custom reader that omits `stageEvents` keeps compiling and working; its run detail says, for every stage, that per-attempt history is unavailable because the reader does not provide stage events.

The `capabilities` object indicates which features the underlying storage adapter supports. If a capability is `false`, the UI hides the corresponding navigation tabs and panels rather than displaying empty states or errors:
- If `runs` is `false`, the runs view tab is hidden.
- If `deadLetters` is `false`, the dead-letters tab is hidden.
- If `costs` is `false`, the costs tab is hidden.
- In the queue view, `queue`, `suspended`, and `workers` conditionally toggle their respective sections. If all three are `false`, the queue navigation link is omitted.

The Prisma implementation is built using `createPrismaConsoleReadPort`:

```typescript
export interface PrismaConsoleReadPortOptions {
  statusEnumName?: string;     // Defaults to "Status"
  statementTimeoutMs?: number; // Defaults to 15000; 0 disables
  now?: () => Date;            // Defaults to () => new Date()
  databaseType?: "postgresql" | "sqlite"; // Defaults to "postgresql"; set "sqlite" on SQLite, on any major
}

export function createPrismaConsoleReadPort(
  prisma: ConsolePrismaClient,
  options?: PrismaConsoleReadPortOptions,
): ConsoleReadPort;
```

### Statement timeout behaviour

`statementTimeoutMs` defaults to 15,000 ms. It controls PostgreSQL statement cancellation and the time allowed to acquire a connection on both databases.

- **Root Prisma client**. With a positive timeout or a run detail read, the port uses one transaction per read. PostgreSQL uses transaction-local `set_config` to set and restore a positive timeout. Run detail uses `REPEATABLE READ` so stage and event reads agree, and SQLite transactions already give one snapshot. Other reads keep the client default. A run detail takes up to nineteen statements on PostgreSQL, including cursors for annotations and logs. A pooler must pin one server connection for the transaction. Prisma's transaction timeout is twenty times the statement budget and the connection wait is one budget. The port bounds that wait itself on Prisma 8. Zero disables these limits subject to the 2,147,483,647 ms timer ceiling. A raw-only wrapper outside a transaction loses the snapshot and uses plain queries instead of cursors.
- **Transaction client**: The port knows a read is nested from the client it was given. Prisma 6's transaction client has no `$transaction`, nor has `fromPrisma8(tx)`'s: the read runs in the caller's transaction and sets nothing (no `SET LOCAL statement_timeout`, no isolation level). Prisma 7's transaction client has a `$transaction` that opens a savepoint: the read runs in it, Prisma ignores the `isolationLevel` option there and sends nothing for it (so the server raises no error), and with `statementTimeoutMs` above 0 the read sets `statement_timeout` for its statements and restores the caller's previous value after them (`set_config(..., true)`); a read that fails rolls back to the savepoint, which restores it too. Either way the caller's transaction is left with the settings it had, and its isolation level decides: at `READ COMMITTED` a stage that changes during the run-detail read can show as unavailable, naming the field, until the next poll. A custom `ConsoleReadPort` should return the run detail as of one moment; one that does not gets the same fallback, never a wrong history.
- **SQLite client**: SQLite has no `statement_timeout` support. The read port does not issue `SET LOCAL`, and `statementTimeoutMs` cannot cancel a running SQLite statement. A read queued behind another transaction (SQLite runs one at a time) gives up after `statementTimeoutMs` on every Prisma major, also when the engine's adapters are built on the same client (the reader bounds the wait itself; on Prisma 6 and 7 the adapters queue each transaction's begin outside `maxWait`): HTTP 504 `query_timeout`, `ConsoleQueryTimeoutError` with `limit: "connection"`. The wait is measured from when the read is sent, so a bound shorter than the machine's own delay before the transaction begins (a slow begin, or a stalled event loop) also answers 504. With `statementTimeoutMs: 0` it waits.
- **SQLite file of another Prisma major**: the read port's reads reject with `SqliteDateStorageError` (the engine's own check, before each read until it has seen a stored date, through `$queryRawUnsafe`; a check that cannot run rejects with `SqliteDateStorageUnverifiedError` and the next read checks again) when the file's dates were written by another major (Prisma 6 integer milliseconds, 7 and 8 ISO text): its date filters and cursors would otherwise answer wrongly. See 05-persistence-setup.md.

When a read fails on the client side inside a caller's transaction, the port closes its cursor if the transaction still takes statements; after a server error the caller's transaction is aborted and the cursor ends with it, or with the caller's rollback to a savepoint.

If a query exceeds the limit, PostgreSQL cancels the statement with SQLSTATE `57014`. The read port catches this, a transaction the client gave up on (Prisma's `P2028`) and a wait for a connection past `statementTimeoutMs`, and throws `ConsoleQueryTimeoutError` (HTTP 504, code `query_timeout`), whose `limit` and message name the limit that fired:

```typescript
export type ConsoleQueryLimit = "statement_timeout" | "transaction" | "connection";
export class ConsoleQueryTimeoutError extends Error {
  readonly code = "query_timeout" as const;
  readonly limit: ConsoleQueryLimit;
  constructor(
    readonly query: string,
    readonly timeoutMs: number,
    options?: { cause?: unknown; limit?: ConsoleQueryLimit; limitMs?: number },
  );
}
```

`listRunEvents(runId, afterSequence)` throws `ConsoleBadRequestError` (HTTP 400) for an `afterSequence` that is not a number (`NaN` included), on every port.

The console handler converts a timeout into an HTTP 504 response with error code `"query_timeout"`. The UI catches the 504 and renders an inline warning banner while leaving the search filter controls interactive, allowing the operator to narrow filters without hanging the browser.

## Keyset pagination and indexes

The runs list uses keyset pagination on `(createdAt, id)` in descending order (newest first).

The cursor is an opaque base64url string encoding `createdAt.toISOString()|id`. There is deliberately no total count (`COUNT(*)`) and no numeric page navigation (`page=2`). Exact totals require counting matching rows and offsets read past earlier pages. Keep the row-wise keyset comparison to allow an ordered index scan starting at the previous cursor.

```sql
WHERE ("createdAt", id) < ($1::timestamptz AT TIME ZONE 'UTC', $2)
ORDER BY "createdAt" DESC, id DESC
LIMIT 51
```

To support console queries efficiently, ensure the following composite indexes from the package's reference Prisma schema are present in your database:
- `workflow_runs(createdAt DESC, id DESC)`
- `workflow_runs(status, createdAt DESC, id DESC)`
- `workflow_runs(workflowId, createdAt DESC, id DESC)`
- `workflow_runs(tenantId, createdAt DESC, id DESC)`
- `workflow_runs(definitionVersion)` (the version filter)
- `job_queue(status, createdAt)`
- `workflow_stages(status, nextPollAt)` for the suspended stages view
- `workflow_logs(workflowRunId, createdAt, id)` and `workflow_annotations(workflowRunId, createdAt, id)` for newest-first pages
- `workflow_steps(stageRecordId, seq)` for the step ledger
- The unique `outbox_events(workflowRunId, sequence)` for timelines and incremental reads
- `outbox_events(dlqAt)`

Check the [query indexes](17-database-performance.md#query-indexes) for stage, step, log and annotation lookups. For Prisma 8, confirm the index directions against the [rendered contract](05-persistence-setup.md#prisma-8).

### Tuning a dashboard

- Reuse the application client and reader, or create the reader inside the caller's tenant transaction. Use repeatable read for a consistent run detail. The tenant filter is for display.
- Request narrow run lists with a cursor and a time window. Load a full detail only for the selected run. Check the plan for combined filters, especially workflow type, version and multiple statuses. A keyset bounds the answer but a selective residual filter may still visit many rows.
- Follow `listRunEvents` from the last sequence until an empty answer. A short page may cross a gap left by retention. For the attempt history, use `stageEventsAfter`, `stageEventsOnly: true` and `omitRunPayloads: true` during catch-up. The built-in readers return null for input, output, config and metadata. This is a projection hint that custom readers may ignore.
- Start at the default five-second interval. Increase it, pause with `pollIntervalMs: 0`, or fix a shared interval with `forcePollInterval: true` under load. Keep positive timer values within 2,147,483,647 ms. Larger delays can overflow to 1 ms in a custom dashboard. Queue health takes one statement but counts all retained jobs. Costs scan the selected run window. Prefer smaller time ranges and measure those reads separately from worker claims.
- For custom readers, batch steps by stage, project summary fields explicitly, and check plans with skewed runs, equal timestamps and stale statistics. Check row counts, PostgreSQL buffers and SQLite temporary sorts alongside statement counts.

## Testing

For unit and integration tests, import `createInMemoryConsoleReadPort` from the `@bratsos/workflow-engine-console/testing` subpath export:

```typescript
import {
  createInMemoryConsoleReadPort,
  type ConsoleFixtures,
} from "@bratsos/workflow-engine-console/testing";
import { createWorkflowConsole } from "@bratsos/workflow-engine-console";

const fixtures: ConsoleFixtures = {
  runs: [
    {
      id: "run-1",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:01:00Z"),
      workflowId: "order-workflow",
      workflowName: "Order Workflow",
      workflowType: "order",
      status: "COMPLETED",
      startedAt: new Date("2026-01-01T00:00:01Z"),
      completedAt: new Date("2026-01-01T00:00:10Z"),
      duration: 9000,
      totalCost: 0.02,
      totalTokens: 500,
      priority: 0,
    },
  ],
};

const reader = createInMemoryConsoleReadPort(fixtures, {
  capabilities: { costs: false },
});

const handler = createWorkflowConsole({
  reader,
  authorize: () => true,
});

const response = await handler(new Request("http://localhost/api/runs"));
const data = await response.json();
```

## The local dev CLI

Worker-only codebases lack an HTTP application into which the console handler can be mounted. The package provides a local development CLI command:

```bash
npx workflow-console --config ./console.config.mjs
```

The CLI starts a local Node.js HTTP server hosting the console handler. It is strictly a local development utility:
- **Loopback binding only**: It binds exclusively to `127.0.0.1`, `localhost`, `::1`, or `[::1]`. It explicitly refuses non-loopback network interfaces because it ships with no authentication mechanism.
- **Config module**: The `--config` path points to an ES module exporting a `ConsoleDevConfig` object (or function returning one) via default export or named export `console`:

```javascript
// console.config.mjs
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createPrismaConsoleReadPort } from "@bratsos/workflow-engine-console";
import { createKernel } from "@bratsos/workflow-engine/kernel";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const kernel = createKernel({ /* ... */ });

export default {
  reader: createPrismaConsoleReadPort(prisma),
  kernel,
  dispose: async () => {
    await prisma.$disconnect();
  },
};
```

On Prisma 8 (no `@prisma/client`) the config module builds the reader with `fromPrisma8`:

```javascript
// console.config.mjs
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { createPrismaConsoleReadPort } from "@bratsos/workflow-engine-console";
import { fromPrisma8 } from "@bratsos/workflow-engine/persistence/prisma";
import contractJson from "./prisma/contract.json" with { type: "json" };

const db = postgres({
  contract: contractFromJson(contractJson),
  url: process.env.DATABASE_URL,
});

export default {
  reader: createPrismaConsoleReadPort(fromPrisma8(db)),
  dispose: () => db.close(),
};
```

For SQLite, build `db` with `sqlite({ contract, path })` from `@prisma/orm-sqlite/runtime` and pass `{ databaseType: "sqlite" }` to `createPrismaConsoleReadPort`.

A reader wrapped around `fromPrisma8(db)` by the consumer must forward `$withColumns`: Prisma 8 drops raw-read columns that are not declared, and the reader declares them through that member.

### Direct connection flag

The CLI supports direct database connection strings via `--database-url`, but requires the `--allow-direct-connection` acknowledgement flag. It needs `@prisma/client` (and `@prisma/adapter-pg` on Prisma 7), so it works on **Prisma 6 and 7 only**; on Prisma 8 use `--config` above:

```bash
npx workflow-console --database-url postgres://localhost:5432/db --allow-direct-connection
```

`--allow-direct-connection` explicitly acknowledges that establishing a direct connection creates a separate database session that bypasses application-level row-level security. The console will read all records visible to that database role across all tenants.

### Command-line flags

| Flag | Argument | Default | Description |
|---|---|---|---|
| `--config` | `<path>` | — | Path to module exporting `{ reader, kernel?, dispose? }` |
| `--database-url` | `<url>` | — | PostgreSQL connection URL; requires `--allow-direct-connection`; Prisma 6 and 7 only |
| `--allow-direct-connection` | — | `false` | Acknowledge that direct connections bypass session-scoped RLS policies |
| `--port` | `<n>` | `7799` | Port to bind (1–65535) |
| `--host` | `<addr>` | `127.0.0.1` | Loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`) |
| `--actions` | — | `false` | Enable write operations (requires `kernel` in `--config`) |
| `--poll` | `<ms>` | `5000` | UI poll interval in milliseconds: `0` turns polling off, otherwise 1 to 2147483647 (anything else is refused with the option named) |
| `--help`, `-h` | — | `false` | Display command help |
