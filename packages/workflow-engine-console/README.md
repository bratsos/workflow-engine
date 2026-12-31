# @bratsos/workflow-engine-console

An optional, embeddable operational console for [`@bratsos/workflow-engine`](../workflow-engine): a framework-agnostic `(Request) => Promise<Response>` handler plus a prebuilt UI, mounted directly inside your application. It opens no database connections and runs no background daemons of its own. Reads go through a read port constructed from your existing database client or transaction, running inside your session under your row-level security policies with authentication decided upstream. Writes dispatch engine kernel commands rather than issuing SQL. Nothing in the workflow engine depends on this package, and nothing here is required to execute workflows.

## Why it mounts instead of running as a service

Workflow engine state lives in your application's database. PostgreSQL is the production path; SQLite is available for a single-process local or development deployment. In multi-tenant environments, architectures frequently run the engine kernel inside a single database transaction per tenant under PostgreSQL row-level security (RLS). Row-level security policies are evaluated against the specific session in which the query executes — typically configured via session variables like `SET LOCAL app.current_tenant_id = '...'`.

A standalone dashboard service running as a separate process with its own database connection pool creates an entirely separate database session. In that architecture, there is no configuration that recovers tenant scoping: the external service either runs as a superuser or privileged role that bypasses RLS entirely — exposing all tenant data to any operator with dashboard access — or it cannot inspect runs at all.

For that reason, `@bratsos/workflow-engine-console` never opens a database connection. It is constructed from the client, or the active transaction client, your application already owns. It executes queries within your existing session, under your existing RLS policies, with user authentication already verified by your application framework before the handler is invoked. This is the same embedded operational model that Bull Board, Oban Web, and River UI converged on independently.

## Install

```bash
pnpm add @bratsos/workflow-engine-console
```

`@bratsos/workflow-engine-console` declares `@bratsos/workflow-engine` as a peer dependency and is released in lockstep with it. Check the resolved versions and pin the console to the same version as the engine, including any prerelease suffix.

## Prisma 6, 7 and 8

The read port takes the Prisma client your application already has, on any of the three majors. The examples below use a Prisma 6 or 7 `prisma` client. A Prisma 8 client has no model delegates, so wrap it with `fromPrisma8` from the engine package and pass the result to `createPrismaConsoleReadPort`:

```typescript
import { createPrismaConsoleReadPort } from "@bratsos/workflow-engine-console";
import { fromPrisma8 } from "@bratsos/workflow-engine/persistence/prisma";
import { db } from "./db"; // postgres(...) or sqlite(...) from the matching Prisma 8 runtime

const reader = createPrismaConsoleReadPort(fromPrisma8(db)); // PostgreSQL
```

For SQLite, build `db` with `sqlite({ contract, path })` from `@prisma/orm-sqlite/runtime` and pass the target option:

```typescript
const reader = createPrismaConsoleReadPort(fromPrisma8(db), {
  databaseType: "sqlite",
});
```

On Prisma 6 and 7, use the complete SQLite schema conversion from the engine's [clean-room setup guide](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#2-sqlite-setup-prisma-6-7-and-8). Prisma 6 uses `connection_limit=1`; Prisma 7 uses `@prisma/adapter-better-sqlite3@7.10.1`.

Inside your own transaction use `fromPrisma8(tx, { contract: db.contract })` for a `tx` from `db.transaction(...)`. For `prisma@8.0.1` use `@prisma/orm-postgres@8.0.1` or `@prisma/orm-sqlite@8.0.1-ea.0` (Early Access). The engine’s [Prisma Setup](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#prisma-8) has the contract and database steps. The CLI's `--database-url` works on Prisma 6 and 7 only; on Prisma 8 use `--config` ([below](#the-local-dev-command)).

## Quick start — Next.js App Router

The primary mounting pattern is a catch-all route handler in the Next.js App Router at `app/admin/console/[[...path]]/route.ts`:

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

    // Writes require admin role; reads permit operators
    if (
      action === "run.cancel" ||
      action === "run.rerun" ||
      action === "step.signal" ||
      action === "deadLetters.replay"
    ) {
      return session.user.role === "admin";
    }

    return session.user.role === "admin" || session.user.role === "operator";
  },
});

export const GET = handler;
export const POST = handler;
```

## Mounting elsewhere

Because the console handler implements the standard Web Fetch signature `(Request) => Promise<Response>`, it mounts into any modern JavaScript runtime without dedicated adapter packages.

### Hono

```typescript
import { Hono } from "hono";
import {
  createPrismaConsoleReadPort,
  createWorkflowConsole,
} from "@bratsos/workflow-engine-console";

const app = new Hono();
const reader = createPrismaConsoleReadPort(prisma);
const handler = createWorkflowConsole({ reader, authorize });

app.all("/admin/console/*", (c) => handler(c.req.raw));
```

### Cloudflare Workers, Deno, and Bun

The console handler matches the native fetch handler contract directly:

```typescript
import {
  createPrismaConsoleReadPort,
  createWorkflowConsole,
} from "@bratsos/workflow-engine-console";

const reader = createPrismaConsoleReadPort(prisma);
const handler = createWorkflowConsole({ reader, authorize });

export default {
  fetch(request: Request) {
    return handler(request);
  },
};
```

### Express, Fastify, and bare `node:http`

Runtimes using Node.js `IncomingMessage` and `ServerResponse` streams use the `toNodeHandler` bridge from the `@bratsos/workflow-engine-console/node` subpath export:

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

There are no per-framework wrapper packages; `Request` and `Response` serve as the universal lowest common denominator.

## Mounting inside a transaction (row-level security)

When running multi-tenant engines under PostgreSQL row-level security, instantiate the console reader over the transaction client inside your existing transaction block:

```typescript
import {
  createPrismaConsoleReadPort,
  createWorkflowConsole,
} from "@bratsos/workflow-engine-console";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth";

export async function GET(request: Request): Promise<Response> {
  const session = await getSession(request);
  if (!session) {
    return new Response("Unauthorized", { status: 401 });
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.current_tenant_id', ${session.tenantId}, true)`;

    const reader = createPrismaConsoleReadPort(tx);
    const handler = createWorkflowConsole({
      reader,
      authorize: () => true, // Already verified via session
    });

    return handler(request);
  }, { isolationLevel: "RepeatableRead" });
}

export const POST = GET;
```

On Prisma 8 the same shape is `db.transaction(async (tx) => { const reader = createPrismaConsoleReadPort(fromPrisma8(tx, { contract: db.contract })); ... })`.

A read inside your transaction leaves it with the settings it had. Prisma 6's transaction client and `fromPrisma8(tx)` have no `$transaction`: the reader sends no `SET LOCAL statement_timeout` and no isolation level, and timeout enforcement belongs to the caller who opened the transaction. Prisma 7's transaction client has a `$transaction` that opens a savepoint: the reader runs in it, sends no `SET TRANSACTION` (Prisma ignores the isolation level there, so the server raises no error per read), and with `statementTimeoutMs` above 0 sets `statement_timeout` for its own statements and restores your previous value after them. With a root Prisma client the reader opens one transaction per read when a timeout is configured or a run detail needs a consistent snapshot.

## Authorisation

The `authorize` callback is required in production. If omitted, every console action is denied by default. Permissive defaults risk exposing operational runs if configuration is omitted.

Authorisation runs *after* your host application has handled authentication. The console assumes identity is established and evaluates permissions for specific operations. If the `authorize` callback throws an error, the request fails closed and access is denied.

```typescript
import {
  createWorkflowConsole,
  isWriteAction,
  type ConsoleAuthorizeContext,
} from "@bratsos/workflow-engine-console";

const handler = createWorkflowConsole({
  reader,
  authorize: async ({ action, request, runId }: ConsoleAuthorizeContext) => {
    const user = await authenticateUser(request);
    if (!user) return false;

    // Read access for authenticated users, mutations restricted to administrators
    if (isWriteAction(action)) {
      return user.role === "admin";
    }

    return true;
  },
});
```

The action vocabulary uses discrete verbs rather than HTTP methods, enabling fine-grained capability checks:

| Action | Kind | Description |
|---|---|---|
| `runs.read` | Read | List workflow runs with filters and keyset pagination |
| `run.read` | Read | View run details (stages, steps, annotations, logs) and incremental event timeline |
| `queue.read` | Read | View queue health, job counts by status, oldest pending job, and oldest lease |
| `suspended.read` | Read | List suspended stages awaiting resumption or polling deadlines |
| `deadLetters.read` | Read | List undeliverable outbox events routed to the dead-letter queue |
| `workers.read` | Read | List active worker instances inferred from active job leases |
| `costs.read` | Read | View aggregate execution costs and token usage by workflow or by day |
| `run.cancel` | Write | Cancel an active workflow run |
| `run.rerun` | Write | Rerun a workflow run from a designated stage |
| `step.signal` | Write | Complete a pending `waitForSignal` durable step with a payload |
| `deadLetters.replay` | Write | Replay failed outbox events from the dead-letter queue |

## Actions

The console defaults to read-only mode (`actions: false`). Enabling write actions requires `actions: true` and a `kernel` instance:

```typescript
import { createKernel } from "@bratsos/workflow-engine/kernel";
import { createWorkflowConsole } from "@bratsos/workflow-engine-console";

const kernel = createKernel({ /* ... */ });

const handler = createWorkflowConsole({
  reader,
  kernel,
  actions: true,
  authorize: async ({ action }) => {
    // Return boolean based on permissions
    return true;
  },
  onAction: async ({ action, runId, request, result, at }) => {
    auditLogger.info({
      action,
      runId,
      result,
      timestamp: at.toISOString(),
    });
  },
});
```

Mutations never issue direct SQL updates against run records. Instead, writes dispatch standard engine commands through the kernel:
- `run.cancel` dispatches `{ type: "run.cancel", workflowRunId, reason }`
- `run.rerun` dispatches `{ type: "run.redrive", workflowRunId, from, definitionVersion? }` — `fromStageId` in the request body still means "from this stage"; pass `from: { kind: "lastFailure" | "start" | "stage" }` and `definitionVersion: "latest"` to move a run stranded on a version nobody serves
- `step.signal` dispatches `{ type: "step.signal", workflowRunId, stageId, stepId, payload }` — `POST /api/runs/:runId/stages/:stageId/steps/:stepId/signal` with `{ payload }` (optional, defaults to `null`); an unknown run or stage is a 404 and a step that is not a pending signal is a 409, both carrying the kernel's message
- `deadLetters.replay` dispatches `{ type: "plugin.replayDLQ", maxEvents }`

Routing writes through the kernel ensures that execution leases, idempotency guarantees, transition invariants, and outbox publication events remain enforced by the authoritative state machine. The `onAction` hook provides an audit callback invoked immediately after each successful mutation.

## The local dev command

Repositories containing only background workers lack an HTTP application into which the console can be mounted. The package provides a local CLI command to bridge this gap:

```bash
npx workflow-console --config ./console.config.mjs
```

`workflow-console` hosts the identical fetch handler over a local Node.js HTTP server. It is strictly a development tool: it binds exclusively to loopback (`127.0.0.1`) and refuses external interfaces. It includes no authentication mechanisms.

The configuration module must export a `ConsoleDevConfig` object (or a function returning one) via default export or named export `console`:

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

On Prisma 8, the config module builds the reader with `fromPrisma8` (there is no `@prisma/client` to construct):

The example below uses PostgreSQL. For SQLite, use `sqlite` from `@prisma/orm-sqlite/runtime` and pass `{ databaseType: "sqlite" }` to `createPrismaConsoleReadPort`, as shown in the quick start above.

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

If you wrap `fromPrisma8(db)` in an object of your own, forward its `$withColumns` too: Prisma 8 drops the columns a raw read does not declare, and the reader declares them through that member.

### Direct connection escape hatch

For rapid local inspection without writing a config file, `--database-url` can be paired with `--allow-direct-connection`. It needs `@prisma/client`, so it works on **Prisma 6 and 7 only** (on 7 also `@prisma/adapter-pg`); on Prisma 8 use `--config`:

```bash
npx workflow-console --database-url postgres://postgres:postgres@localhost:5432/mydb --allow-direct-connection
```

The `--allow-direct-connection` flag requires explicit acknowledgement that connecting directly establishes a separate database session. Application-level row-level security policies will not apply, and the console will read any record visible to the connecting PostgreSQL database role across all tenants.

### CLI options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--config <path>` | string | — | Path to module exporting `{ reader, kernel?, dispose? }` |
| `--database-url <url>` | string | `DATABASE_URL` | Direct PostgreSQL connection string (requires `--allow-direct-connection`; Prisma 6 and 7 only) |
| `--allow-direct-connection` | boolean | `false` | Acknowledge that direct connections bypass session-scoped row-level security |
| `--port <n>` | number | `7799` | Port to bind (1–65535) |
| `--host <addr>` | string | `127.0.0.1` | Loopback address to bind (`127.0.0.1`, `localhost`, `::1`) |
| `--actions` | boolean | `false` | Enable write actions; requires `kernel` in `--config` |
| `--poll <ms>` | number | `5000` | UI poll interval in milliseconds: `0` turns polling off, otherwise 1 to 2147483647 (anything else is refused with the option named) |
| `--help`, `-h` | boolean | `false` | Display command help |

## What it shows

The console provides seven operational views:
- **Runs list**: Keyset-paginated list filtered by execution status, workflow ID, workflow type, definition version, and date ranges. Each row carries the run's definition version (shortened, full value on hover) with its redrive count as a `+N` suffix — filtering by version is how "show me everything still pinned to the old version" is answered.
- **Run detail**: Definition version and redrive count alongside the run's timings and cost, plus the stage timelines, up to 200 durable step ledger entries (kind, status, attempt, deadline, and the `externalKey` of `run` steps, so an orphaned provider-side effect can be searched for), annotations, execution logs, and outbox event streams. An **Attempts by stage** section lists each stage's attempts (start and end, why it began, how it ended, its error, its stage events, and the steps that last changed during it), so a stage that retried, in a job retry or inside `stage.pollSuspended`, is no longer shown as only its latest attempt. A cancel ends the open attempt as cancelled, a redrive starts a rerun, and a stage that started again with no event ending its previous execution shows that execution as having no recorded end. The section uses a stage's events only when they cover the run from its first outbox row (its `workflow:created`), record as many redrives as the run's row, and agree with the stage's row; when a run's events are purged, past retention or all gone, contradict each other or disagree with the stage's row, the stage falls back to the latest-attempt view and says why per-attempt history is unavailable. With actions enabled, a step with `kind === "signal"` and `status === "pending"` offers *Deliver signal* with a validated JSON payload box, and a run carrying a pinned version offers *Redrive on latest version*.
- **Queue health**: Job distribution by status, enqueue timestamp of the oldest pending job, oldest active lock duration, and overdue suspended jobs.
- **Suspended stages**: Stages awaiting external event resumption or deferred polling schedules.
- **Workers**: Active worker instances derived from heartbeat locks on `job_queue`, reporting active execution count, oldest active lock, and last heartbeat age.
- **Dead letters**: Outbox events diverted to the dead-letter queue following repeated publication failures.
- **Costs**: Aggregate execution financial costs and token usage grouped by workflow or by calendar day.

## Performance and the indexes it needs

The console uses these indexes from the engine schema.
- `workflow_runs(createdAt DESC, id DESC)`
- `workflow_runs(status, createdAt DESC, id DESC)`
- `workflow_runs(workflowId, createdAt DESC, id DESC)`
- `workflow_runs(tenantId, createdAt DESC, id DESC)` for the tenant filter
- `workflow_runs(definitionVersion)` and `workflow_runs(status, workflowId, definitionVersion)` for the version filter
- `job_queue(status, createdAt)`
- `workflow_stages(status, nextPollAt)` for the suspended stages view
- `workflow_logs(workflowRunId, createdAt, id)` and `workflow_annotations(workflowRunId, createdAt, id)` for newest-first pages
- `workflow_steps(stageRecordId, seq)` for the step ledger
- The unique `outbox_events(workflowRunId, sequence)` for timelines and incremental reads
- `outbox_events(dlqAt)`

Check the [query indexes](https://workflow-engine.dev/persistence/database-performance#query-indexes) against the database, including column order and sort direction. The rendered Prisma 8.0.1 contract specifies descending indexes directly. Only the pinned PostgreSQL release candidate needs `mixed-order-indexes.sql`.

### Keyset pagination

Pagination over workflow runs uses keyset pagination via opaque cursors encoding `(createdAt, id)` tuples. The row-wise predicate lets the database start an ordered range scan at the last row returned.

```sql
WHERE ("createdAt", id) < ($1::timestamptz AT TIME ZONE 'UTC', $2)
ORDER BY "createdAt" DESC, id DESC
LIMIT 51
```

The console omits run totals and arbitrary page jumps to avoid counting the whole table or skipping earlier pages. Rare combinations of filters can still scan many index entries. Check the actual plan for common filters, especially workflow type, version and multiple statuses.

Keep the default 5-second poll interval or raise it on large installations. A queue health read takes one statement for all four metrics. It still counts every retained job by status. Cost reports aggregate all runs in their date range. Use shorter date windows or disable automatic polling with `pollIntervalMs: 0` when these reads dominate.

The built-in page requests `?stageEventsAfter=N&stageEventsOnly=1&omitRunPayloads=1` for subsequent chunks of a long history. The built-in readers return null for input, output, config and metadata with `omitRunPayloads`. The Prisma reader leaves those columns out of the query. A custom reader can ignore this hint, so enforce access through your normal authorisation and row-level policies.

### Query timeouts

On PostgreSQL, the read port enforces a database query timeout via `statementTimeoutMs` (default: 15000 ms). If a query exceeds this limit, PostgreSQL cancels execution and the console API responds with an HTTP 504 status:

```json
{
  "error": {
    "code": "query_timeout",
    "message": "Console query \"runs.list\" was cancelled after 15000ms by statement_timeout. Narrow the filter or raise statementTimeoutMs."
  }
}
```

The frontend catches this error and renders an inline warning banner while maintaining filter bar interactivity, allowing operators to narrow search parameters rather than experiencing an unresponsive interface.

The read's transaction has limits of its own, which follow `statementTimeoutMs`: Prisma's interactive-transaction `timeout` is twenty times it (a read runs at most nineteen statements in it; on SQLite a client's first read also runs the date-storage check, one statement before the transaction, with its wait bounded like the connection wait) and the wait for a connection to begin it is `statementTimeoutMs`; with `statementTimeoutMs: 0` neither has a limit, so Prisma's defaults (5 s, and 2 s to start) never end a read. Every limit is capped at 2,147,483,647 ms (24.8 days, the longest timer Node keeps), so any `statementTimeoutMs` up to Postgres's own maximum works. Prisma 6 and 7 take the connection wait as `maxWait`; `fromPrisma8` takes no `maxWait`, so on Prisma 8 the reader bounds the wait itself: a read whose transaction has not begun after `statementTimeoutMs` answers 504, and the transaction rolls back when it begins later. A transaction the client gave up on (Prisma's `P2028`) answers the same 504 `query_timeout`; the `ConsoleQueryTimeoutError` names the limit that fired (`limit`: `"statement_timeout"`, `"transaction"` or `"connection"`).

Inside a Postgres transaction the run detail reads the newest annotations and logs through cursors (`DECLARE ... NO SCROLL CURSOR`, `FETCH`, `CLOSE`), so a pooler between the application and Postgres must give a read's transaction one server connection for its whole length: a transaction-scoped connection (PgBouncer's transaction mode) is enough, a statement-scoped one is not. PgBouncer itself has not been tested. A client with no `$transaction` that is not a transaction client (a wrapper of a root client that forwards only the raw methods) gets the same results from plain statements, without cursors.

SQLite has no `statement_timeout` support. On SQLite, `statementTimeoutMs` does not cancel a running query, so the `statement_timeout` response described above applies to PostgreSQL only. The connection wait does apply: SQLite runs one transaction at a time, so a read queued behind another transaction (a long write of your application, or another read) gives up after `statementTimeoutMs` on every Prisma major and answers HTTP 504 `query_timeout`, a `ConsoleQueryTimeoutError` with `limit: "connection"`, whether or not the engine's adapters (`createPrismaWorkflowPersistence`, the job queue, step ledger or blob store) are built on the same client. The reader bounds this wait itself on SQLite, because on Prisma 6 and 7 those adapters queue each transaction's begin outside Prisma's `maxWait`. The wait is measured from when the read is sent, so a bound shorter than the machine's own delay before the transaction begins (a slow begin, or a stalled event loop) also answers 504. With `statementTimeoutMs: 0` the read waits for that transaction.

On SQLite the read port also refuses a file that another Prisma major wrote (Prisma 6 stores dates as integer milliseconds, 7 and 8 as ISO text): its date filters and cursors would answer wrongly. Its reads reject with the engine's `SqliteDateStorageError`, the same check the engine's SQLite adapters run (before each read until it has seen a stored date), through `$queryRawUnsafe`, the one raw read the port's minimum client type has. A check that cannot run rejects with `SqliteDateStorageUnverifiedError` and reads nothing; the next read checks again. See [A SQLite file belongs to the Prisma major that created it](https://github.com/bratsos/workflow-engine/blob/main/apps/docs/docs/persistence/prisma-setup.md#a-sqlite-file-belongs-to-the-prisma-major-that-created-it).

## The UI

The frontend is a single-page application built with Preact, compiled at package build time directly into string literals within the distribution bundle. Consumers run no frontend build pipelines, install no client dependencies, introduce no additional packages into their dependency tree, and load no assets from external CDNs.

- **Bundle size**: Approximately 60 KiB of JavaScript and 17 KiB of CSS uncompressed (roughly 22 KiB combined under gzip).
- **Path-agnostic routing**: Navigation routes entirely via the URL fragment (`#/runs`, `#/runs/:id`). The server handler serves identical assets regardless of the mount path without requiring URL rewriting configuration.
- **Adaptive polling**: Refreshes data automatically every 5 seconds by default (`pollIntervalMs`). Polling suspends when browser tabs lose focus. Polling rates can be fixed via `forcePollInterval: true`.
- **Styling isolation**: All stylesheet rules are scoped beneath the `#workflow-console-root` container selector to prevent interference with host application layouts. Both dark and light colour schemes are supported.
- **Content Security Policy**: Hosts enforcing strict CSP rules can provide a nonce via the `cspNonce` configuration option:

```typescript
const handler = createWorkflowConsole({
  reader,
  cspNonce: (request) => request.headers.get("x-csp-nonce") ?? undefined,
});
```

## Serving your own UI / API only

The operational console separates storage queries, API serialization, and UI presentation. `ConsoleReadPort` is a decoupled interface, and the JSON API can be mounted independently if you choose to build custom operational dashboards:

- `GET /api/meta`: System capabilities and runtime configuration
- `GET /api/runs`: Keyset-paginated workflow runs. The Tenant ID control sends `tenantId` for an exact match. The list shows a Tenant column on pages with tenant IDs. Omit the parameter to include all runs available to the reader, including runs with no tenant ID. The filter only changes the view. Anyone who can open the console can clear it and see every tenant available to the reader.
- `GET /api/runs/:id`: Run, stages and bounded pages of steps, annotations, logs and events. Check `truncated` and page the attempt history via `stageEvents.lastSequence` while `stageEvents.more` is true.
- `GET /api/runs/:id/events?afterSequence=N&limit=L`: Incremental outbox event stream: the run's rows with a sequence above `N`, in order, at most `L` (`ConsoleReadPort.listRunEvents`). An answer may hold fewer than `L` rows while more remain (the Prisma reader reads at most `L` sequences past the first row it finds, so removed rows or a gap shorten it); only an empty answer means no row remains past `N`. Read again from the last sequence returned until the answer is empty.
- `GET /api/queue`: Queue metrics and lease telemetry
- `GET /api/suspended`: Stages waiting on external triggers
- `GET /api/dead-letters`: Dead-letter queue messages
- `GET /api/workers`: Active worker instances
- `GET /api/costs`: Token and financial cost aggregations
- `POST /api/runs/:id/cancel`: Cancel an execution
- `POST /api/runs/:id/rerun`: Rerun execution from a stage
- `POST /api/runs/:id/stages/:stageId/steps/:stepId/signal`: Deliver a payload to a pending signal step
- `POST /api/dead-letters/replay`: Replay failed events

## Custom adapters

`ConsoleReadPort` is defined within `@bratsos/workflow-engine-console` rather than added to `@bratsos/workflow-engine`'s `PersistenceCore`. This architecture prevents mandatory console read requirements from complicating third-party storage adapters.

Custom storage backends implement `ConsoleReadPort` and declare supported features via `capabilities`:

```typescript
import type {
  ConsoleCapabilities,
  ConsoleReadPort,
} from "@bratsos/workflow-engine-console";

export class CustomConsoleReadPort implements ConsoleReadPort {
  readonly capabilities: ConsoleCapabilities = {
    runs: true,
    steps: true,
    annotations: false,
    queue: true,
    suspended: false,
    deadLetters: false,
    workers: false,
    costs: false,
  };

  // Implement required read methods...
}
```

The user interface inspects the reader's declared capabilities and omits navigation tabs for unsupported views.

`RunDetail.stageEvents` is optional. It carries a run's stage lifecycle events (`stage:started`, `stage:suspended`, `stage:retrying`, `stage:failed`, `stage:completed`) and its run-level `workflow:created`, `workflow:started`, `workflow:completed`, `workflow:failed` and `workflow:cancelled` events as `{ sequence, eventType, occurredAt, stageId, error, errorTruncated, causationId }` (`stageId` is null on the run-level events; `error` is set on `stage:retrying` and `stage:failed`, capped at 2,000 characters; `causationId`, optional, is the row's causation id on `stage:*` events and null on the run-level ones: with it the page tells an end that an earlier execution recorded late from the end of the current attempt). Return the run detail as of one moment (the Prisma reader uses one `REPEATABLE READ` transaction on Postgres); a stage that changed between two statements of a reader that does not is shown as unavailable, naming the field, until a later read. The envelope is `{ events, after, lastSequence, complete, more }`: `events` are those with a sequence greater than `RunDetailOptions.stageEventsAfter` (the page sends the last sequence it has, as `?stageEventsAfter=N`), within at most 10,000 sequences past it and at most 2,000 of them; `lastSequence` is the highest outbox sequence the read covers (the run's highest, `N + 10,000` when that is lower, or the sequence of its last event when it stopped at 2,000 events; `after` when none is newer); `complete` is true only when every sequence in `(after, lastSequence]` has a retained row, and a first read (`after` 0) that finds no row is false. A run's outbox starts with its `workflow:created` at sequence 1, and the page takes a first read as covering the run from its start only when that event is the first one returned: once every row of a run was removed, a store numbers the next ones from 1 again; `more` is true when rows past `lastSequence` remain and the page should ask again from there. A reader that omits `stageEvents` keeps working: the run detail shows each stage's latest attempt and says, for every stage, that per-attempt history is unavailable because the reader does not provide stage events. `stageId` is the stage definition's id. The in-memory reader takes them as `fixtures.stageEvents` (each with a `workflowRunId`).

## Testing

For unit and integration testing without a running PostgreSQL instance, import `createInMemoryConsoleReadPort` from the `@bratsos/workflow-engine-console/testing` subpath:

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
      createdAt: new Date(),
      updatedAt: new Date(),
      workflowId: "order-processing",
      workflowName: "Order Processing",
      workflowType: "order",
      status: "COMPLETED",
      startedAt: new Date(),
      completedAt: new Date(),
      duration: 1200,
      totalCost: 0.04,
      totalTokens: 1500,
      priority: 0,
    },
  ],
};

const reader = createInMemoryConsoleReadPort(fixtures);
const handler = createWorkflowConsole({
  reader,
  authorize: () => true,
});

const response = await handler(new Request("http://localhost/api/runs"));
const data = await response.json();
```

## What it deliberately does not do

The console's scope is explicitly bounded:
- **No authentication system**: Identity verification is delegated entirely to the host application framework.
- **No standalone daemon or container image**: It exists as an embedded handler mounted within an existing application.
- **No separate projection or rollup tables**: Queries execute directly against engine operational tables; historic reporting is limited to retained run rows.
- **No total run counts**: Aggregate counting queries are avoided to preserve database query performance.
- **No streaming transports**: Telemetry updates through interval polling rather than persistent WebSocket or Server-Sent Events connections.
- **No full-text search over payloads**: Arbitrary payload queries across historical runs are omitted to avoid unindexed table scans on operational databases.

## License

MIT
