---
sidebar_position: 1
title: Prisma Setup
---

# Prisma Setup

**workflow-engine** uses Prisma to manage state persistence in a database-native way. PostgreSQL is the production path; SQLite is supported on Prisma 6, 7 and 8 for single-process deployments and local development.

---

## Which Prisma

One engine build runs on Prisma 6, 7 and 8, against the same tables and the same conformance suites on each major. The setup differs, so pick the path first:

| | Prisma 7 (default) | Prisma 6 | Prisma 8 (pinned RC) |
|---|---|---|---|
| Schema file | `prisma/schema.prisma` | `prisma/schema.prisma` | `prisma/contract.prisma` for PostgreSQL; `prisma/contract.prisma` copied from `contract-sqlite.prisma` for SQLite |
| Packages | `prisma`, `@prisma/client`, `@prisma/adapter-pg` for PostgreSQL; `@prisma/adapter-better-sqlite3` for SQLite | `prisma`, `@prisma/client` (native SQLite client) | `prisma` and the matching `@prisma/orm-postgres` or `@prisma/orm-sqlite` package (no `@prisma/client`) |
| Create the tables | `prisma migrate dev` / `db push`, then `prisma generate` | same as 7 | `prisma contract emit`, `prisma db init`; PostgreSQL also needs [one SQL file](#the-mixed-order-indexes) |
| What you pass to the factories | the `PrismaClient` | the `PrismaClient` | `fromPrisma8(db)` |
| Databases | PostgreSQL, SQLite | PostgreSQL, SQLite | PostgreSQL, SQLite |
| Console `--database-url` | PostgreSQL path; use `--config` for SQLite | PostgreSQL path; use `--config` for SQLite | no: use `--config` |

* **New projects should start on Prisma 7.** Prisma 6 receives only security patches until 2026-11-19, per Prisma's [release status page](https://www.prisma.io/docs/orm/release-status).
* **Prisma 8** has separate instructions for the [current packages and the pinned release candidates](#prisma-8). Match the contract to your CLI version.
* **Prisma 8 SQLite uses the same adapter option as Prisma 6 and 7.** Wrap the SQLite runtime with `fromPrisma8(db)` and pass `{ databaseType: "sqlite" }` to each SQLite-aware adapter. `fromPrisma8` reads the target from `db.contract`; it takes no new options.
* `npx prisma` without a local install now runs Prisma 8. A Prisma 6 or 7 project needs `prisma` as a local dependency, or `npx prisma` runs the wrong major.

The rest of this page describes the Prisma 6 and 7 path and the shared SQLite adapter options; the [Prisma 8](#prisma-8) section covers Prisma 8 setup for both databases.

---

## Authoritative Prisma Schema

The package ships this schema at `node_modules/@bratsos/workflow-engine/prisma/schema.prisma` (Prisma 6 and 7; Prisma 8 uses [`contract.prisma`](#prisma-8)); copy the definitions into your own `prisma/schema.prisma`. In a project with no schema yet, copy the whole file: it carries the `generator` and `datasource` blocks too. For SQLite on Prisma 6 or 7, use the complete conversion in [SQLite setup](#2-sqlite-setup-prisma-6-7-and-8); changing only `provider` leaves PostgreSQL-only types behind. Ensure that all model names map to their plural database equivalents using `@@map`. The Prisma adapters require every model *and column* below — a wall of `PrismaClient is not assignable to EnginePrismaClient` errors means a delegate is missing (after 1.0, almost always `workflowStep` or `workflowDefinition`). Upgrading an existing database? The [0.13 → 1.0 guide](../migrations/migrate-0.13-to-1.0.md) has the column-level checklist as idempotent SQL.

Definition registration requires `$executeRaw` on injected clients. Keep `@@map("workflow_definitions")` and its shipped column names: the raw SQL does not support remapping that table or its columns.

```prisma
// schema.prisma

// 1. Unified status enum for runs, stages, and jobs
enum Status {
  PENDING
  RUNNING
  SUSPENDED
  COMPLETED
  FAILED
  CANCELLED
  SKIPPED
}

// 2. The workflow run model
model WorkflowRun {
  id            String               @id @default(cuid())
  createdAt     DateTime             @default(now())
  updatedAt     DateTime             @updatedAt
  version       Int                  @default(1)
  workflowId    String
  workflowName  String
  workflowType  String
  status        Status               @default(PENDING)
  startedAt     DateTime?
  completedAt   DateTime?
  duration      Int?                 // Duration of execution in seconds
  input         Json
  output        Json?
  config        Json                 @default("{}")
  totalCost     Float                @default(0)
  totalTokens   Int                  @default(0)
  priority      Int                  @default(5)
  tenantId     String?
  labels       Json?
  metadata      Json?

  // The definition version this run is pinned to. NULL means the run was
  // created before the consumer migrated to definition versioning: it is
  // claimable and executable by any host, exactly as before. See
  // `workflow_definitions` for the structure the version identifies.
  definitionVersion String?
  // How many times `run.redrive` has re-driven this run. Never reset -- it counts the whole life of the run.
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

// 3. Individual stage execution model
model WorkflowStage {
  id              String               @id @default(cuid())
  createdAt       DateTime             @default(now())
  updatedAt       DateTime             @updatedAt
  version         Int                  @default(1)
  workflowRunId   String
  workflowRun     WorkflowRun          @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  stageId         String
  stageName       String
  stageNumber     Int
  executionGroup  Int
  attempt         Int                  @default(0)
  status          Status               @default(PENDING)
  startedAt       DateTime?
  completedAt     DateTime?
  duration        Int?                 // Duration of execution in seconds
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

// 3b. Durable step ledger (drives ctx.step.*; used by createPrismaStepLedger)
model WorkflowStep {
  id            String   @id @default(cuid())
  stageRecordId String
  // Cascade from the stage record, so deleting a stage (or the run above it)
  // removes its ledger rows instead of orphaning them. Constraint name:
  // workflow_steps_stageRecordId_fkey.
  stage         WorkflowStage @relation(fields: [stageRecordId], references: [id], onDelete: Cascade)
  stepId        String
  seq           Int
  kind          String        // "run" | "wait" | "signal" | "sleep"
  status        String
  attempt        Int       @default(1)
  leaseExpiresAt DateTime?
  deadlineAt     DateTime?
  // Deterministic name for the external effect a `run` step body creates,
  // written before the body runs so an orphaned provider-side effect can be
  // found from the row after a crash.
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

// 4. Execution log lines (drives ctx.log)
model WorkflowLog {
  id              String         @id @default(cuid())
  createdAt       DateTime       @default(now())
  workflowRunId   String?
  workflowRun     WorkflowRun?   @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  workflowStageId String?
  workflowStage   WorkflowStage? @relation(fields: [workflowStageId], references: [id], onDelete: Cascade)
  level           String
  message         String
  metadata        Json?

  @@index([workflowRunId])
  @@index([workflowStageId])
  @@map("workflow_logs")
}

// 5. Blob-metadata / artifacts
model WorkflowArtifact {
  id              String         @id @default(cuid())
  createdAt       DateTime       @default(now())
  updatedAt       DateTime       @updatedAt
  workflowRunId   String
  workflowRun     WorkflowRun    @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  workflowStageId String?
  workflowStage   WorkflowStage? @relation(fields: [workflowStageId], references: [id], onDelete: SetNull)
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

// 6. AI call logger for cost and token analytics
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

// 7. Provenance Annotations (v0.8.0+)
model WorkflowAnnotation {
  id                    String         @id @default(cuid())
  createdAt             DateTime       @default(now())
  workflowRunId         String
  workflowRun           WorkflowRun    @relation(fields: [workflowRunId], references: [id], onDelete: Cascade)
  workflowStageRecordId String?
  workflowStage         WorkflowStage? @relation(fields: [workflowStageRecordId], references: [id], onDelete: SetNull)
  attempt               Int            @default(0)
  scope                 String         // "run" | "stage" | "ai_call" | custom
  scopeId               String?
  actorKind             String?        // "agent" | "user" | "system"
  actorId               String?
  actorVersion          String?
  key                   String         // Dot-namespaced key
  value                 Json           // Scalar or scalar array
  payload               Json?          // Opt-in rich blob details
  idempotencyKey        String?

  @@unique([workflowRunId, key, idempotencyKey])
  @@index([workflowRunId, key])
  @@index([workflowRunId, createdAt])
  @@index([workflowRunId, scope])
  @@index([workflowRunId, actorId])
  @@index([workflowStageRecordId])
  @@map("workflow_annotations")
}

// 8. Distributed job queue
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

// 9. Transactional outbox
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

// 10. Command idempotency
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

// 11. Optional: a blob store in the database (createPrismaBlobStore).
// Every process that executes or polls a run must read the same blob store;
// this makes the database that store without object storage. Requires only
// the workflowBlob delegate, not a change to the persistence client.
model WorkflowBlob {
  key       String   @id
  data      Json
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@map("workflow_blobs")
}
```

The Prisma schema provisions outbox delivery on PostgreSQL and SQLite. Keep `deliveryClaim` nullable. It holds a rotation rank and, during a live claim, an expiry and owner token. The rank persists after delivery or a retry so a fresh flusher can resume the rotation with one index lookup. Flushers compute run heads from the current rows. The live-run sequence index finds the next run head, and the live-run claim index checks for a lease when replay has restored an earlier event. Without the column, or on SQLite without any of the three indexes, `outbox.flush` rejects with `OutboxSchemaMissingError` (code `OUTBOX_SCHEMA_MISSING`, exported from `@bratsos/workflow-engine` and its `persistence/prisma` entry point), which names the migration to apply; it claims nothing, so the events stay in the outbox.

---

## Applying the Schema

After copying the models, set the database URL and run the Prisma migration command to apply the changes to your database. (Prisma 8 has no `migrate dev`, `db push` or `generate`; see [Prisma 8](#prisma-8).)

Prisma 7 sets the URL in `prisma.config.ts`, not in the schema. Its `datasource` block has only `provider`:

```ts
import { defineConfig, env } from "prisma/config";
export default defineConfig({ schema: "prisma/schema.prisma", datasource: { url: env("DATABASE_URL") } });
```

On Prisma 6, add `url = env("DATABASE_URL")` to the `datasource` block (the shipped schema has none, because Prisma 7 rejects it) and skip the config file.

```bash
# Generate the migration and apply to database
npx prisma migrate dev --name add-workflow-engine-tables

# Generate the Prisma client
npx prisma generate
```

---

## Prisma 8

**Prisma 8.0.1.** The weekly compatibility suite tests `prisma@8.0.1` with `@prisma/orm-postgres@8.0.1` or `@prisma/orm-sqlite@8.0.1-ea.0` (Early Access). Follow the [installation commands](../getting-started/installation.md) for your target. Both runtimes require `temporal-polyfill@^1.0.8`. If your package manager skips peer dependencies, also install `@prisma/orm-framework`, `@prisma/orm-family-sql` and `@prisma/orm-toolchain` at `8.0.1` plus `@prisma/orm-target-postgres@8.0.1` or `@prisma/orm-target-sqlite@8.0.1-ea.0`.

For a new project, run the following command from its root. If you already have a contract, render to a separate file and merge the capabilities and models to preserve your application’s tables.

```bash
mkdir -p prisma
node node_modules/@bratsos/workflow-engine/prisma/render-contract.mjs postgres > prisma/contract.prisma
# For SQLite, use sqlite in place of postgres.
```

The renderer selects PostgreSQL 16 or SQLite 3.39 capabilities and includes all six descending indexes. Configure [PostgreSQL](#2-configure-and-emit) or [SQLite](#2-sqlite-setup-prisma-6-7-and-8) in `prisma.config.ts` with this contract. For a fresh database run `npx prisma contract emit`, `npx prisma db init` and `npx prisma db verify --strict`. Skip the baseline edits and `mixed-order-indexes.sql` described below.

> **Pinned release candidates.** The remaining examples use the versions from regular CI, `prisma@8.0.0-rc.29` with `@prisma/orm-postgres@8.0.0-rc.21` or `@prisma/orm-sqlite@8.0.0-rc.21`. These versions use the shipped `.prisma` files directly.

Prisma 8 has no `@prisma/client`, no `schema.prisma` and no model delegates. You write a *contract*, emit it, and talk to the database through the matching `postgres({ contract, url })` or `sqlite({ contract, path })` runtime. The engine's Prisma adapters expect the Prisma 6 and 7 client surface, so one wrapper, `fromPrisma8(db)`, gives a Prisma 8 client that surface. The adapters themselves are the same code on all three majors, and the engine imports nothing from Prisma.

### Requirements

* **Node.js** 22.18+, 24.11+ or 26+ for the Prisma 8 PostgreSQL path. See [SQLite setup](#2-sqlite-setup-prisma-6-7-and-8) for its tested Node floor.
* **TypeScript** 5.9+, with `skipLibCheck: true`: the AI SDK's types import `json-schema`, which ships none
* **PostgreSQL** 15+ for the Postgres target
* **An ES module project**, `"type": "module"` in `package.json`: the generated `migration.ts`, and any `.ts` file you run with `node`, fail without it
* **`psql`**, the PostgreSQL command-line client, on the machine that provisions a Postgres database: [step 3](#3-provision-an-empty-database) applies a SQL file with it

```bash
# PostgreSQL target
npm install @bratsos/workflow-engine@alpha zod
npm install --save-exact @prisma/orm-postgres@8.0.0-rc.21
npm install --save-dev --save-exact prisma@8.0.0-rc.29
npm install temporal-polyfill
```

`@prisma/orm-postgres` has a peer dependency on `temporal-polyfill`. npm installs it; yarn classic and pnpm with `auto-install-peers=false` do not, and `prisma contract emit` then fails with `Cannot find module 'temporal-polyfill/full/implementation'`. The last line fixes that.

### 1. Copy the contract

The package ships the engine's tables as a Prisma 8 contract at `node_modules/@bratsos/workflow-engine/prisma/contract.prisma`. Copy it to `prisma/contract.prisma`, or, if you already have a contract, copy the `native_enum Status` block and the models into it. It describes the same 12 tables as `schema.prisma`, with the same model, field and relation names (the adapters address the models by those names, so do not rename them). `WorkflowBlob` is only read by `createPrismaBlobStore`.

```bash
mkdir -p prisma
cp node_modules/@bratsos/workflow-engine/prisma/contract.prisma prisma/contract.prisma
```

Two choices in that file must stay as they are. `fromPrisma8` checks both when you construct it and throws an error that names the fix:

* **Timestamps are `TimestampString(3)`**, never `DateTime`. The columns are naive `timestamp(3)` holding UTC, which is what the engine's raw SQL compares against. `TimestampString` reads and writes ISO text (`2026-10-30T14:29:26.513`) and rejects a JavaScript `Date`; `fromPrisma8` does the conversion for the engine and throws at construction on a column of any other timestamp type.
* **`status` uses a native Postgres enum** such as `native_enum Status { ... }` and `pg.enum(Status)`. If you use another enum name, pass it as `statusEnumName` to `createPrismaWorkflowPersistence` for the kernel's raw claim. `workflow_engine_enqueue` uses the enum type of the column.

Your own models can live in the same contract. Keep the engine's table names (`@@map`) as shipped.

### 2. Configure and emit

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

```bash
export DATABASE_URL="postgres://user:password@localhost:5432/mydb"
npx prisma contract emit      # writes prisma/contract.json and prisma/contract.d.ts
```

Re-run `contract emit` whenever the contract changes.

### 3. Provision an empty database

```bash
npx prisma db init
psql "$DATABASE_URL" -f node_modules/@bratsos/workflow-engine/prisma/mixed-order-indexes.sql
npx prisma db verify --strict
```

`db init` creates the tables, indexes and constraints and writes Prisma 8's marker (in its own `prisma_contract` schema, which the engine never touches). The SQL file is the one step Prisma 8 cannot do for you, and it needs `psql` installed where you run it.

#### The mixed-order indexes

Six indexes have a descending column, and the engine's queries depend on it:

* `workflow_runs` and `job_queue`: `(status, priority DESC, createdAt)` serves the claim and the dequeue (`ORDER BY priority DESC, "createdAt" ASC`) without a sort node.
* `workflow_runs`: `(createdAt DESC, id DESC)` and its `status`, `workflowId` and `tenantId` prefixes serve every newest-first listing, the console's included.

The pinned release candidate cannot express a sort direction, so `contract.prisma` declares these six ascending and `mixed-order-indexes.sql` drops and recreates each one in a single transaction with its direction. Without the file everything still works, but a claim gets slower as pending rows pile up. Measured on Postgres 16 with every pending row at the default priority: a job claim at 10,000 pending jobs took 3.1 ms and at 100,000 took 51.6 ms (a sequential scan and sort of every row), against 0.04 ms and 0.03 ms with the indexes; a run claim at 100,000 pending runs took 70 ms against 0.11 ms; eight concurrent claim loops over 20,000 pending runs managed 260 claims a second against about 6,000. The pinned CLI cannot see sort direction, so `db verify`, `db verify --strict` (exit 0) and `migration plan` accept the ascending and the descending form alike. Check with `\d` in `psql`, below.

* **Re-apply the file after anything that recreates one of the six indexes**: renaming one in the contract (`migration plan` and `db update` drop the old index and create the new one), or a `DROP INDEX` of your own followed by `db update`. The recreated index is ascending, and `db verify --strict` does not notice. Changing the columns of an index and keeping its name does not recreate it: `migration plan` and `db update` fail with `MIGRATION.PLANNING_FAILED` and tell you to use `migration new`. The file is idempotent (`DROP INDEX IF EXISTS`, then `CREATE INDEX`).
* **If you manage schema changes with `migration plan` and `db migrate`**, put the six index definitions into the baseline migration instead of running the file by hand, so every environment gets them: plan it with `npx prisma migration plan --from @empty --name baseline`, then in the generated `migration.ts` find each of the six `createIndex` calls by its index name in the SQL file and replace its `columns: [...]` with ``expression: sql`"status", "priority" DESC, "createdAt"` `` (that index's column list from the SQL file). Run the file with `node` to re-emit `ops.json`, then `npx prisma db migrate --advance-ref db`.
* **Pass `--advance-ref db` to every `db migrate`.** Plain `db migrate` does not record which contract the database is on, so the next `migration plan` fails with `MIGRATION.PLAN_ORIGIN_UNKNOWN`. The error prints three commands. Run the first or the second: `prisma migration ref set db <contract>` points the `db` ref at the contract the database is on, and `prisma migration plan --from <contract>` plans from it once. `<contract>` is the hash that `prisma migration status` shows next to `@db`. Do not run the third, `migration plan --from @empty`, on a database that already has the tables: the plan would create every one of them again.
* Check a database in `psql`, because `db verify --strict` will not: `\d workflow_runs` shows five of the indexes with `DESC`, and `\d job_queue` shows the sixth.

`sql/enqueue.sql` (the optional [transactional enqueue](#transactional-enqueue-from-sql-postgresql)) works unchanged against a Prisma 8 database.

### 4. Hand the engine a client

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
  createPrismaAICallLogger,
  createPrismaBlobStore,
  createPrismaJobQueue,
  createPrismaStepLedger,
  createPrismaWorkflowPersistence,
  fromPrisma8,
} from "@bratsos/workflow-engine/persistence/prisma";
import { db } from "./db";

const prisma = fromPrisma8(db); // wrap once; the factories below are the ones from the Prisma 6 and 7 path

const persistence = createPrismaWorkflowPersistence(prisma);
const jobQueue = createPrismaJobQueue(prisma);
const aiCallLogger = createPrismaAICallLogger(prisma);
const stepLedger = createPrismaStepLedger(prisma);
const blobStore = createPrismaBlobStore(prisma); // needs the WorkflowBlob model
```

These imports suit `moduleResolution: "bundler"` (Vite, tsx, esbuild, Next, Bun). With `nodenext`, import `./prisma/contract.js` and `./db.js`. Running a file directly with `node` needs `./db.ts`, and under `bundler` `tsc` rejects that import with TS5097 unless `allowImportingTsExtensions` is on (it requires `noEmit`). The JSON import (`with { type: "json" }`) fails with TS2823 under `module: "node16"`; use `esnext`, `node18`, `node20`, `nodenext` or `preserve`.

Every example in these docs that builds a `prisma` variable works with this one in its place. `fromPrisma8` is exported from `@bratsos/workflow-engine` as well as from `@bratsos/workflow-engine/persistence/prisma`. `createPrismaConsoleReadPort(prisma)` from the console package takes it too. Close the connection on shutdown with `await db.close()`.

What the wrapper does, so you know what to expect:

* It compiles each delegate call the adapters make into SQL from the contract's column types, and it throws `fromPrisma8: ...` for any argument outside the subset the adapters use, instead of ignoring it. It is not a general Prisma 6 and 7 emulation: use `db.orm` for your own queries.
* On PostgreSQL, dates, JSON, arrays, `{ increment }`, `$transaction([...])` and `$transaction(fn, { isolationLevel, timeout })` behave as the adapters need. Prisma 8 itself takes no isolation option; the wrapper issues `SET TRANSACTION ISOLATION LEVEL` first. The SQLite target does not issue that PostgreSQL statement.
* PostgreSQL calls can return Prisma 8's `SqlQueryError` (read `.sqlState`); SQLite driver errors use SQLite error codes instead. The wrapper raises `P2025` when `update` or `delete` finds no row, and `P2028` once a `$transaction(fn)` passes its `timeout` (5000ms by default, as on Prisma 6 and 7): the next statement fails and the transaction rolls back. A callback that has not settled at the deadline is rejected with `P2028` there and then, and its connection is freed. Prisma 6 and 7 do the same on SQLite for a transaction opened through the adapters. On PostgreSQL they free the connection at the deadline too, but the caller keeps waiting for the callback, so a callback that fails after the deadline gives its own error there and `P2028` here. A statement still running at the deadline is not interrupted on any of the three majors: the caller gets `P2028` when it ends.
* A raw read of your own through the wrapper has to declare its columns, because Prisma 8 drops the ones a raw read does not name: run it on `prisma.$withColumns({ name: "text" })`, or on `prisma.$withColumns("table_name")` for every column of a table. Without that the wrapper throws an error that says so.
* Row ids from the Prisma 8 path are generated by the wrapper: time-ordered hex strings such as `01a18d985ffe0000f041d3af`, where Prisma 6 and 7 produce cuids. Both are opaque text and coexist in one table. It matters only to code that parses ids.

#### Inside your own transaction

A `tx` from `db.transaction(...)` has no `contract` of its own, so pass it:

```ts
await db.transaction(async (tx) => {
  await tx.orm.public.WorkflowLog.create({ level: "INFO", message: "mine" }); // your own write

  const prisma = fromPrisma8(tx, { contract: db.contract });
  const persistence = createPrismaWorkflowPersistence(prisma);
  // ...the rest of the ports over the same `prisma`
});
```

Your writes and the engine's commit or roll back together, as with a Prisma 6 or 7 `$transaction` client. The result has no `$transaction` of its own, like a Prisma 6 or 7 `tx`: nested transactions are not available, and `enqueue` and `enqueueParallel` throw, exactly as they do there. To enqueue inside your own transaction, use the [SQL function](#transactional-enqueue-from-sql-postgresql). Call `fromPrisma8(tx, ...)` once per transaction; the contract is checked once per contract object, so it is cheap.

#### The console

`workflow-console --database-url` needs `@prisma/client`, so on Prisma 8 pass `--config` a module that builds the reader with `fromPrisma8`:

```js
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

```bash
npm install @bratsos/workflow-engine-console   # no @alpha: its version must match the engine's alpha exactly
npx workflow-console --config ./console.config.mjs
```

It serves on `http://127.0.0.1:7799`; `--port` changes that.

Prisma 8 drops the columns a raw read does not declare, so every console query declares its columns. If you wrap `fromPrisma8(db)` in an object of your own (to add a `SET LOCAL`, say), forward its `$withColumns` too.

#### Connection pool

`postgres({ contract, url })` opens at most 10 connections. Keep that for one host process: with 50 hosts in one process polling every 5 ms, a pool of 10 ran workflows 16.7% faster than a pool of 64. To change the size, install `pg` and pass your own pool. `db.close()` does not close a pool you pass in, so end it yourself on shutdown.

```ts
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { Pool } from "pg";
import type { Contract } from "./prisma/contract.js";
import contractJson from "./prisma/contract.json" with { type: "json" };

export const pool = new Pool({ connectionString: process.env.DATABASE_URL!, max: 20 });
export const db = postgres({ contract: contractFromJson<Contract>(contractJson), pg: pool });
```

#### Workers and other per-request runtimes

A Worker cannot keep a database connection across requests. Build the client with `postgresServerless` at module scope and open one connection per request:

```ts
import postgresServerless from "@prisma/orm-postgres/serverless";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { createPrismaJobQueue, fromPrisma8 } from "@bratsos/workflow-engine/persistence/prisma";
import type { Contract } from "./prisma/contract.d";
import contractJson from "./prisma/contract.json" with { type: "json" };

const postgres = postgresServerless({
  contract: contractFromJson<Contract>(contractJson),
  verifyMarker: false,
});

export default {
  async fetch(request: Request, env: Env) {
    await using db = await postgres.connect({ url: env.HYPERDRIVE.connectionString });
    const jobQueue = createPrismaJobQueue(fromPrisma8(db));
    return await handle(request, jobQueue); // await it: the connection closes when this returns
  },
};
```

Without `verifyMarker: false`, every connection reads Prisma's contract marker, which is two more statements per request: over 300 requests of one read and one claim, 1,202 statements against 602, and 7.9 ms against 5.4 ms per request. That read only logs a warning when the database and the contract differ, so turn it off where your deploy checks that already. Tested on a local PostgreSQL, not through Hyperdrive.

### Adopting a PostgreSQL database that Prisma 6 or 7 created

An existing engine database does not change. Prisma 8 only records a marker in its own `prisma_contract` schema; the engine's tables, columns, indexes (the six descending ones included) and data are untouched, so **skip `mixed-order-indexes.sql`**. The tables a Prisma 8 database gets are the same ones Prisma 6 and 7 create: CI diffs the two schemas statement by statement.

1. Replace the Prisma 6 or 7 packages with the pinned Prisma 8 pair ([above](#requirements)); a project has one `prisma` CLI.
2. Copy `contract.prisma` and add `prisma.config.ts` ([steps 1 and 2](#1-copy-the-contract)). Add models for your own tables to the same contract, or `db verify --strict` reports them as extra. `npx prisma contract infer --db "$DATABASE_URL" --output prisma/inferred.prisma` writes one from the live database (inside a `namespace public { }` block, with plural model names such as `AppNotes`); copy the models for your own tables into `prisma/contract.prisma` and leave the engine's models as shipped.
3. Sign the database:

   ```bash
   npx prisma contract emit
   npx prisma db sign
   npx prisma db verify --strict
   ```

4. Replace the client construction with `fromPrisma8(db)` ([step 4](#4-hand-the-engine-a-client)).

The id format difference above is the only visible change to rows. Existing cuid ids keep working.

### Limits on Prisma 8

* The PostgreSQL target requires the engine's tables in the `public` namespace (see [Environments](#environments)).
* `workflow-console --database-url` is Prisma 6 and 7 only; use `--config`.
* A pre-release: pin the exact pair above and re-test before moving either package.
* Prisma 8's CLI has no `generate`, `migrate dev` or `db push`: the commands above replace them, and the generated `contract.json` / `contract.d.ts` are the only artefacts.

---

## Transactional Enqueue from SQL (PostgreSQL)

The whole kernel already runs in the caller's transaction. `workflow_engine_enqueue`
exposes the enqueue half of that to callers who are not TypeScript — a database
trigger, a stored procedure, a service in another language — so they can schedule
work atomically with the rows that justify it:

```sql
INSERT INTO orders (...) VALUES (...) RETURNING id INTO v_order_id;

PERFORM workflow_engine_enqueue(
  'order:' || v_order_id,          -- idempotency key
  'fulfil-order',                  -- workflow id
  'Fulfil Order',                  -- workflow name
  jsonb_build_object('orderId', v_order_id)
);
```

The function ships in `node_modules/@bratsos/workflow-engine/sql/enqueue.sql`.
Install it after creating the engine tables.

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
[PostgreSQL upgrade](../migrations/migrate-0.13-to-1.0.md#tenant-attribution-and-sql-enqueue)
first.

The same scripts work with Prisma 6, 7 and 8.

Requires PostgreSQL 13 or newer (for the built-in `gen_random_uuid()`).

### Calling it from TypeScript

On Prisma 8, call it through the transaction's raw lane, so the enqueue commits or rolls back with your own writes:

```ts
await db.transaction(async (tx) => {
  // ...your own writes through tx.orm...
  const [{ id }] = await tx
    .query(
      tx.raw.sql`SELECT workflow_engine_enqueue(${key}, ${"fulfil-order"}, ${"Fulfil Order"}, ${JSON.stringify(input)}::jsonb) AS id`
        .returnsRow({ id: "pg/text@1" })
        .build(),
    )
    .toArray();
});
```

Prisma 8's raw lane takes strings, numbers and booleans as interpolations and rejects a `Date` or an array, so the input goes in as JSON text cast with `::jsonb`. On a rollback no run, outbox event or idempotency row is left; calling it twice with one key returns the same id, and the run is `PENDING` until a host claims it.

### Signature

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
) RETURNS text   -- the workflow run id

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

It writes exactly the rows `run.create` writes, in the same order: the
idempotency key, the run, and the `workflow:created` outbox event. The run is
left `PENDING` for `run.claimPending`, exactly as `run.create` leaves it — no
job is enqueued here, so a host picks it up like any other run. Calling twice
with one idempotency key returns the same run id and creates nothing the second
time.

Pass `p_tenant_id` and `p_labels` to the nine-argument form to store an
opaque tenant ID and a JSON object with string values. NULL stores neither. Both enqueue paths
reject the `__proto__` key so all Prisma majors persist the same labels. Label keys and values
use well-formed Unicode without null characters.
The key row records the run
ID in `workflowRunId`. PostgreSQL `run.create` and SQL enqueue send the new run
ID on `workflow_engine_runs` when their transaction commits. Replay and
rollback leave the channel silent. Kernel notifications require a
transaction, including when the caller owns it. A PostgreSQL transaction
view can forward either a raw query or a raw execute method to send the wake.
A delegate-only view with definition versioning disabled can still create
runs, which hosts find through polling.

A test in the engine's suite (`sql-enqueue.test.ts`, gated on `DATABASE_URL`)
creates one run each way and asserts the two `workflow_runs` rows, the two
`idempotency_keys` results and the two outbox events agree column by column,
and that both runs execute to the same output. That test is what keeps the two
paths from drifting.

### What SQL cannot do, and what the function does about it

**It cannot validate the input.** `run.create` parses the input against the
workflow's Zod input schema and refuses a bad one. Bad input passed here fails
at the first stage instead, as a failed run. If the caller is a trigger on your
own table that is usually fine; if it is an untrusted boundary, validate before
calling.

**It cannot compute the definition version.** A run's `definitionVersion` is a
SHA-256 of the workflow's structural snapshot, computed in TypeScript from the
built definition. So the default is to create the run **unpinned**
(`definitionVersion` NULL) — the same state as a deployment that has not adopted
definition versioning, and claimable by any host. Pass `p_definition_version`
when the caller does know it (a TypeScript service reaching for a transactional
enqueue can read `workflow.definitionVersion`); the function then refuses unless
the matching `workflow_definitions` row already exists, because pinning a run to
an unregistered version would strand it where no host will serve it.

**It cannot merge stage config defaults.** `run.create` merges
`workflow.getDefaultConfig()` under the caller's config before storing it; this
function stores `p_config` verbatim. Behaviour is unaffected — every stage
re-parses its slice of the config through its own schema when it executes, which
applies the same defaults — but the stored `config` column differs in what it
shows a reader. Pass the merged config if you want the column to match.

Two smaller differences: run ids are `gen_random_uuid()::text` rather than
Prisma's cuid (both opaque), and the in-progress idempotency marker never becomes
visible, because the claim and the result live in one transaction here — a
concurrent caller with the same key blocks on the unique index and then reads the
finished result.

---

## Database Configuration

### 1. PostgreSQL Setup (Recommended)
By default, the persistence factories assume a PostgreSQL environment. Under the hood, the job queue uses Postgres `FOR UPDATE SKIP LOCKED` row locking to safely dequeue jobs in multi-worker setups.

```typescript
import {
  createPrismaWorkflowPersistence,
  createPrismaJobQueue,
  createPrismaAICallLogger,
  createPrismaStepLedger,
  createPrismaBlobStore,
} from "@bratsos/workflow-engine/persistence/prisma";
import { PrismaClient } from "@prisma/client"; // or your Prisma 7 generator's output path
import { PrismaPg } from "@prisma/adapter-pg";

// Prisma 7. On Prisma 6, `new PrismaClient()` with the URL in the schema's datasource;
// on Prisma 8, `const prisma = fromPrisma8(db)` (see "Prisma 8" above).
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

const persistence = createPrismaWorkflowPersistence(prisma);
const jobQueue = createPrismaJobQueue(prisma);   // adopts the host's workerId on start()
const aiCallLogger = createPrismaAICallLogger(prisma);
const stepLedger = createPrismaStepLedger(prisma);
const blobStore = createPrismaBlobStore(prisma); // needs the WorkflowBlob model
```

The adapters take a structural client type and never import `@prisma/client`, so any generated client — Prisma 6 or 7, default or custom `output` — satisfies them as long as it has the delegates. A Prisma 8 client has no delegates, so wrap it first: `fromPrisma8(db)` returns a client that satisfies the same type ([Prisma 8](#prisma-8)).

A transaction client works too, on all three majors. Build the ports over the `tx` inside your own transaction and the whole kernel tick runs there under your `SET LOCAL` and row-level security. Its outbox flush returns `deferred: true` without calling the sink. After commit, run `outbox.flush` on a kernel built over the root client. On Prisma 6 and 7 that is the `tx` of your `$transaction(async (tx) => ...)`; on Prisma 8 it is `fromPrisma8(tx, { contract: db.contract })` inside `db.transaction(async (tx) => ...)`. (The Prisma step ledger and idempotency-key inserts use `createMany({ skipDuplicates: true })` on Postgres precisely so a conflict does not abort an enclosing transaction.)

Options worth knowing:

* `createPrismaWorkflowPersistence(prisma, { statusEnumName })` names the Prisma enum the Postgres claim statement casts with (default `"Status"`).
* `createPrismaWorkflowPersistence(prisma, { definitionVersioning })` skips the adapter's own check for the `workflow_definitions` table: `false` for a client whose schema has the model against a database deliberately left unmigrated, `true` for a client wrapper the structural check cannot see. Left unset, the adapter confirms the generated client's answer against the database once, lazily, with a catalogue read that returns "absent" rather than raising — so an unmigrated database still starts, with versioning off.
* `createPrismaJobQueue(prisma, { fairness: { maxConcurrentPerGroup, groupBy: "config.tenantId" } })` turns on the opt-in per-group concurrency cap in the PostgreSQL dequeue (off by default; it costs more on a deep queue).
* On PostgreSQL the job lease runs on the database clock; `PrismaJobQueueOptions.now` only affects SQLite.

### 2. SQLite Setup (Prisma 6, 7 and 8)
SQLite has no `FOR UPDATE SKIP LOCKED`, so its adapters use transaction-based claiming. Pass `{ databaseType: "sqlite" }` to every SQLite-aware adapter. Prisma 8 also checks that this option matches `contract.target`; a mismatch fails when you construct the adapter and tells you which value to use. `fromPrisma8(db)` reads the target itself and takes no new option.

```typescript
const sqlitePersistence = createPrismaWorkflowPersistence(prisma, {
  databaseType: "sqlite",
});

const sqliteJobQueue = createPrismaJobQueue(prisma, {
  databaseType: "sqlite",
});

const sqliteStepLedger = createPrismaStepLedger(prisma, {
  databaseType: "sqlite",
});

const sqliteLogger = createPrismaAICallLogger(prisma, {
  databaseType: "sqlite",
});
```

`createPrismaBlobStore` reads the database type from a Prisma 8 wrapper. On Prisma 6 or 7 SQLite, pass `{ databaseType: "sqlite" }` when a facade exposes only `$queryRawUnsafe`; full clients and tagged-raw facades do not need the option for blob prefix reads. The other SQLite-aware adapters take the same `{ databaseType: "sqlite" }` option.

SQLite is for a single host process per file. In the Prisma 8 wrapper, engine writes through one root client are serialized and root reads remain available. Several root clients of one file in one process (a `fromPrisma8(db)` over each of several `db` objects) share one write queue, keyed by the file `PRAGMA database_list` reports, so symlinked and relative paths join it too. A queued write that waited behind another first yields to the event loop, so timers keep firing during a burst. Each autocommit write first holds back the other roots' reads in flight, as described below for commits; an adapter transaction does so only at its commit, so its callback can read through another root of the file. A write through another root inside a transaction's callback waits for that transaction (SQLite has one writer) and fails it with `P2028` at its deadline; use the transaction client. A raw `BEGIN` left open on a root before its first adapter call makes engine writes on that root wait for it, for at most 5 s, and then fail with a busy error. On another root of the file they wait only while it can hold their commit back: on a rollback journal for as long as it is open, in WAL only once it has written (a read-only one blocks no writer there). Held engine writes wait without blocking the event loop and resume in call order; a statement of that transaction that may write first waits for the engine write in progress, so it never meets one between the check and its commit. The error names the connection: `the SQLite root connection is inside a transaction ...` for the write's own root, `another SQLite root connection of this process on the same file ...` for another root. Closing a client (`db.close()`) ends its raw transaction, so writes waiting on it go at once, and removes its root from the file's queue; the file keeps the queue until the writes queued on it, a `$transaction` included, have run, so a root opened meanwhile still waits behind them. Three cases are not coordinated, as before this queue: a database `ATTACH`ed to a root under another root's file name (it is keyed by its main file only), your own `db.transaction(...)` on any root, and a read your code iterates on another root and pauses: on a rollback-journal file an engine write then waits the busy timeout synchronously and fails `database is locked`. Use WAL for those. A direct `db.transaction(...)` call made by your code does not use that queue and can still contend with an engine write. On Prisma 8 such an engine call through the root client waits up to the root connection's `busy_timeout` (5 s by default) and then fails with a transient SQLite busy error. A failed root write leaves nothing behind, and every later root write commits: a root statement that is not provably a read (`SELECT`, `VALUES`, `EXPLAIN`, or `WITH` ending in `SELECT` or `VALUES`) waits in the root write queue, and only its turn in the queue runs it, inside `BEGIN IMMEDIATE` when it returns rows, through the driver's `execute` when it returns none, and as it is when it is a `PRAGMA` that returns rows (none of SQLite's opens a write transaction). A root read that fails this way at its first step is a limit of the Prisma 8 SQLite driver: `node:sqlite` does not reset that statement, the adapter cannot reach it, and it stays active on the root connection until it is garbage collected (within milliseconds under steady root traffic; after seconds, or not until the next collection, in an idle process). Until then, with a rollback journal the root holds its read lock, so other connections, the adapter's own `$transaction` connections included, cannot commit (they fail busy after their own timeout) while root writes still commit; in WAL the root reads a stale snapshot, its writes fail with `SQLITE_BUSY_SNAPSHOT` (errcode 517) once another connection has committed, and checkpoints are held back. No write is acknowledged and then lost. The driver also hands every root read's rows over one at a time across microtasks, holding the read lock in between (a read of one row for 17 microtasks, about 14 more per row, whatever the row width). So on a rollback-journal file an adapter transaction (`$transaction`, the kernel's transactions, a `createMany` split into chunks) waits before its commit for the root reads in flight, and root reads that start meanwhile wait for that commit; without this its COMMIT on another connection of the same process waited its busy timeout synchronously and failed with `Transaction commit failed`. Root reads therefore stay available except while such a commit waits, and WAL files skip the wait (when reads are in flight the adapter reads `PRAGMA journal_mode` at that commit, so a mode changed later is followed). In WAL, a root write that fails `SQLITE_BUSY_SNAPSHOT` because a root read in flight still holds an older snapshot waits for those reads and runs once more. Every one of these waits is bounded, and none waits on a read that is not moving. The wrapper's own reads are waited for up to 5 s (the default busy timeout); the commit then gets only what is left of those 5 s, so it fails no later than it would without the wait. A read that your code iterates (`for await` over `db.orm`, `db.query`, or an iterator you leave unfinished) is waited for only while it keeps handing over rows: once a whole event-loop turn passes without a row, its consumer holds it, perhaps while awaiting this very write, and the write goes ahead at once. A write you await inside such a loop is therefore not delayed by the loop's read; on a rollback-journal file an adapter transaction committed under a read your code holds open fails with `Transaction commit failed` after the busy timeout, as it would without the wrapper (finish or `return()` the iterator, or use WAL). Each wait releases the reads it held back when it ends, whatever its outcome, so one stuck caller never stops the others. A consumer's own `db.transaction(...)` is outside this: on a rollback-journal file its COMMIT fails with `Transaction commit failed` when a root read is in flight in the same process. Concurrent work in one process with your own transactions needs WAL. This covers every statement on the client's root connection, whatever API sends it: the wrapper, `db.orm`, `db.sql`, `db.query`/`db.execute` with `db.raw`, and prepared statements. The wrapper takes over the root driver of the client you pass (`db.runtime().driver`, which Prisma 8 rc.21 does not type) at its first call, not when it is built, so `db.connect()` before or after `fromPrisma8(db)` behaves as without it. Statements you send through `db.orm`, `db.sql`, `db.query` or `db.execute` before that first call are not coordinated. A read from then that is still returning rows is not counted: on a rollback-journal file an adapter commit then fails with `Transaction commit failed` after the busy timeout, and in WAL the engine's write fails `SQLITE_BUSY_SNAPSHOT`, as without the wrapper. Neither is a read you start inside a transaction opened then and still hold after its `COMMIT`: an engine write during it fails after the busy timeout (`Transaction commit failed` on a rollback journal, `database is locked` in WAL), as without the wrapper. A write sent then runs at once, outside the write queue, as without the wrapper. A `BEGIN` or `SAVEPOINT` sent then runs, and is handled as described below. The driver is shared by every wrapper and every copy of the engine over that client: a read through any of them is counted as above, and a statement that may write runs in the wrapper's write queue, one at a time with the engine's. A root write that returns rows also holds root reads back until it commits, so no read sees rows that a failed COMMIT then takes back. Opening a transaction on the root (`BEGIN` or `SAVEPOINT`, through the wrapper, `db.execute` or `db.query`) is refused with `fromPrisma8: BEGIN on the root ... Use $transaction`, because other callers' writes would join it: use `$transaction(...)` or `db.transaction(...)`, where savepoints are allowed. Ending one (`COMMIT`, `END`, `ROLLBACK`, `ROLLBACK TO`, `RELEASE`) is never refused. The wrapper reads the root connection's transaction state from the connection itself when it takes the driver over, and again after each of your statements while the root is in a transaction it did not open. Such a transaction can only come from a `BEGIN` or `SAVEPOINT` sent before the first adapter call. While it lasts, the statements you send through `db.execute` and `db.query` run inside it as they would without the wrapper; raw statements through the wrapper (`$executeRaw`, `$executeRawUnsafe`) count as engine writes, so send yours through `db.execute`. Every engine write (each adapter call on the root, each `$transaction`, each `kernel.dispatch`) waits for it to end, for at most 5 s. If it has not ended by then, the write fails with a busy error (`code: "SQLITE_BUSY"`): `fromPrisma8: the SQLite root connection is inside a transaction this adapter did not open ...`. An engine write never joins your transaction, so your `ROLLBACK`, or closing the client without `COMMIT`, never takes back a write the engine acknowledged. If a future Prisma 8 build has no such driver, the wrapper logs one warning (`fromPrisma8: this Prisma 8 build exposes no root driver ...`) and sees only its own reads: reads through `db.orm` or `db.query` then make an adapter commit fail on a rollback-journal file as described for your own transactions, writes sent there are not queued with the engine's, and raw transaction control through `db.execute` is not refused. It needs another connection to keep the root from reading for longer than the root's busy timeout: with a rollback journal, by holding the file's `EXCLUSIVE` or `PENDING` lock (`BEGIN EXCLUSIVE`, or a commit waiting for readers), not by an open transaction that has written, which leaves readers alone; in WAL, by holding the file in exclusive locking mode. The engine's own transactions in one process did not cause it in testing. Keep the default 5 s busy timeout or longer, prefer WAL, and keep other processes and tools off the file. Always build transactional ports over the passed transaction client. A root write or transaction from another caller waits for the active transaction and then runs, whether that transaction commits or rolls back. An adapter call made from inside a transaction's own callback belongs to it: it is rejected with `P2028` once that transaction rolls back, at the deadline if the callback is waiting on it. A `$transaction` started inside a callback, on that root client or on another root of the file, belongs to it too: it waits for the outer transaction, is rejected with `P2028` (`Transaction rolled back before an outer adapter write could run`) when that transaction rolls back at its deadline, and neither commits. Never start one there. A callback that enters an external `AsyncResource` loses that link, so its root write runs after the rollback and persists; use the transaction client for anything that must roll back with the transaction. On Prisma 6/7, the adapters serialize root writes through one client and observe its native SQLite transaction lifecycle after they are constructed, so a transaction opened on that client takes a turn in the same queue; create the root ports before starting consumer transactions. On SQLite on Prisma 6 and 7, `maxWait` does not bound the time a raw transaction waits in that queue; everything ahead of it has a deadline. Direct writes through an unwrapped consumer client remain the consumer’s responsibility: on Prisma 7 one made during an open transaction runs on that transaction's connection and goes with its rollback. Calling a root port inside a raw `client.$transaction(fn)` used to commit with that transaction on Prisma 7 by accident of the shared connection; it now fails with `P2028` after 5 s while the adapter write persists alone. Build ports over `tx`. Do not run multiple processes against one SQLite file; use PostgreSQL for production or multi-process fleets.

Change `journal_mode` on a database the engine is using only through the wrapped client's root connection, after the adapter's first call and outside a `$transaction` callback (sent from inside one, the statement waits for that transaction and times out). In the SQLite that `node:sqlite` ships on Node 22 and 24, a connection that leaves WAL keeps its page cache as of its last read, and its next write then loses rows that another connection committed. The wrapper drops the root connection's page cache, attached databases included, after any root statement that names `journal_mode`, however it is spelled and whichever API sends it (the wrapper, `db.query`, `db.orm`, `db.sql`). A mode change from any other connection or process (the `sqlite3` tool, a plain Prisma 8 client), or sent to the root before the adapter's first call, is not covered: it can lose rows the engine committed, so make it before the engine starts.

Known limitation under Bun: changing `journal_mode` at runtime, or leaving WAL, after the engine has committed a transaction can fail with `database is locked`. Bun's `node:sqlite` `close()` leaves a connection (its locks and WAL membership) open until its statements are collected, and the Prisma 8 driver gives each transaction a connection of its own. Staying in one journal mode is unaffected; set it before the engine starts.

Turn on write-ahead logging once, after the database file exists. With 50 hosts in one process, workflows ran about 40% faster on Prisma 8 than on SQLite's default journal, and more than that on Prisma 7. The SQLite suites give the same results on 6, 7 and 8 with it on.

```bash
sqlite3 ./dev.db 'PRAGMA journal_mode=WAL;'
# Without the sqlite3 tool, on Node 22.20 or later:
node -e "new (require('node:sqlite').DatabaseSync)('./dev.db').exec('PRAGMA journal_mode=WAL')"
```

The setting stays in the file. While the database is open, SQLite keeps `dev.db-wal` and `dev.db-shm` beside it and recent commits can be only in `dev.db-wal`, so copy the file for a backup after `db.close()`, or copy all three with the process stopped. WAL needs a local disk: do not use it on a network file system.

#### Prisma 6 and 7: clean-room SQLite setup

Start in a new project directory. These instructions copy the complete shipped engine schema and convert only the PostgreSQL-specific parts that SQLite cannot represent. They use the same conversion as `packages/prisma-fixtures/schema.cjs`; no fixture package is needed in your application.

Initialise the project and install exactly one Prisma major. Prisma 6:

```bash
npm init -y
npm pkg set type=module
npm install --save-exact @bratsos/workflow-engine@1.0.0-alpha.23 zod@4 prisma@6.19.3 @prisma/client@6.19.3
```

For Prisma 7, use this install line instead:

```bash
npm install --save-exact @bratsos/workflow-engine@1.0.0-alpha.23 zod@4 prisma@7.10.1 @prisma/client@7.10.1 @prisma/adapter-better-sqlite3@7.10.1
```

Create `scripts/sqlite-schema.cjs` with this content. It keeps every shipped model, default, relation and index except the SQLite-specific `Status` and JSON-default conversions shown below:

```js
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");

const major = process.argv[2];
if (major !== "6" && major !== "7") throw new Error("Usage: node scripts/sqlite-schema.cjs 6|7");

let schema = readFileSync(
  resolve("node_modules/@bratsos/workflow-engine/prisma/schema.prisma"),
  "utf8",
);
const generator = 'generator client {\n  provider = "prisma-client-js"\n}';
if (!schema.includes(generator)) throw new Error("The shipped generator block changed; review the conversion.");
schema = schema.replace(generator, `${generator.slice(0, -1)}\n  output   = "./sqlite-client"\n}`);
const provider = 'provider = "postgresql"';
if (!schema.includes(provider)) throw new Error("The shipped datasource provider changed; review the conversion.");
schema = schema.replace(
  provider,
  `provider = "sqlite"${major === "6" ? '\n  url      = env("DATABASE_URL")' : ""}`,
);
const statusEnum = /^enum Status \{[\s\S]*?^\}\n\n/m;
if (!statusEnum.test(schema)) throw new Error("Expected the shipped Status enum.");
schema = schema.replace(statusEnum, "");
const statusFields = (schema.match(/\bstatus\s+Status\s+@default\(PENDING\)/g) ?? []).length;
if (statusFields !== 3) throw new Error(`Expected 3 Status fields; found ${statusFields}.`);
schema = schema.replace(/(\bstatus\s+)Status\s+@default\(PENDING\)/g, '$1String @default("PENDING")');
const jsonDefault = /(\bconfig\s+Json)\s+@default\("\{\}"\)/;
if (!jsonDefault.test(schema)) throw new Error("Expected the shipped WorkflowRun.config JSON default.");
schema = schema.replace(jsonDefault, '$1 @default(dbgenerated("\'{}\'"))');
schema = schema.replace(/\s+@db\.Text/g, "");
if (/\bStatus\b|@db\.Text|config\s+Json\s+@default\("\{\}"\)/.test(schema)) {
  throw new Error("SQLite conversion left a PostgreSQL-only type or attribute.");
}
mkdirSync(resolve("prisma"), { recursive: true });
writeFileSync(resolve("prisma/schema.prisma"), schema);
console.log(`Wrote complete SQLite schema for Prisma ${major}.`);
```

Save it under `scripts/`, then create `scripts/prisma-sqlite.cjs`. Prisma's SQLite URL parser needs the resolved absolute path after `file:` with Windows backslashes changed to forward slashes. Keep spaces and Unicode literal. On Windows, Prisma 6/7 accepts `file:C:/...`; the `file:///C:/...` URL from `pathToFileURL` fails `db push` with OS error 161. This keeps the CLI and runtime on the same database file. The Prisma 6 URL adds `connection_limit=1` so its native client serializes writes:

```js
const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");

const [major, ...args] = process.argv.slice(2);
if ((major !== "6" && major !== "7") || args.length === 0) {
  throw new Error("Usage: node scripts/prisma-sqlite.cjs 6|7 <prisma command>");
}
const fileUrl = `file:${resolve("prisma/dev.db").replace(/\\/g, "/")}`;
const databaseUrl = major === "6" ? `${fileUrl}?connection_limit=1` : fileUrl;
execFileSync(
  process.execPath,
  [
    require.resolve("prisma/build/index.js"),
    ...args,
    "--schema",
    "prisma/schema.prisma",
  ],
  {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "inherit",
  }
);
```

Generate the client and push the schema into this new file. For Prisma 6:

```bash
node scripts/sqlite-schema.cjs 6
node scripts/prisma-sqlite.cjs 6 generate
node scripts/prisma-sqlite.cjs 6 db push --skip-generate
```

For Prisma 7, first create `prisma.config.ts` (Prisma 7 keeps the URL out of the schema):

```ts
import { defineConfig } from "prisma/config";

export default defineConfig({
  datasource: { url: process.env.DATABASE_URL ?? "" },
});
```

Then run:

```bash
node scripts/sqlite-schema.cjs 7
node scripts/prisma-sqlite.cjs 7 generate
node scripts/prisma-sqlite.cjs 7 db push
```

The generated client is at `prisma/sqlite-client`. Use the same normalized absolute SQLite URL at runtime that the runner used for `generate` and `db push`.

For Prisma 6, save this as `db.mjs`. Its native pool is limited to one connection so engine writes are serialized:

On Windows ARM64, Prisma 6.19.3's native client was verified with Node 24.11.0 x64 under emulation; its native query engine did not load under Node 24.11.0 ARM64. Prisma 7.10.1 passed on ARM64 Node 24.11.0.

```js
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createPrismaWorkflowPersistence } from "@bratsos/workflow-engine/persistence/prisma";

const require = createRequire(import.meta.url);
const { PrismaClient } = require("./prisma/sqlite-client");
const fileUrl = `file:${resolve("prisma/dev.db").replace(/\\/g, "/")}`;
export const prisma = new PrismaClient({
  datasourceUrl: `${fileUrl}?connection_limit=1`,
});
export const persistence = createPrismaWorkflowPersistence(prisma, {
  databaseType: "sqlite",
});
```

For Prisma 7, use the native better-sqlite3 driver adapter. Save this `db.mjs` instead:

```js
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createPrismaWorkflowPersistence } from "@bratsos/workflow-engine/persistence/prisma";

const require = createRequire(import.meta.url);
const { PrismaClient } = require("./prisma/sqlite-client");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");
const url = `file:${resolve("prisma/dev.db").replace(/\\/g, "/")}`;
export const prisma = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url }),
});
export const persistence = createPrismaWorkflowPersistence(prisma, {
  databaseType: "sqlite",
});
```

Use the same `{ databaseType: "sqlite" }` option on the other SQLite-aware factories. The client adapter setup is different on Prisma 6 and 7; the engine factories are not.

#### A SQLite file belongs to the Prisma major that created it

Prisma 6 stores `DateTime` values in SQLite as integer epoch milliseconds, Prisma 7 and Prisma 8 as ISO text. SQLite orders every integer before every text value, so a comparison between a stored value of one kind and a parameter of the other is decided by the type, not by the time. Do not point one Prisma major at a SQLite file another one created, in either direction. Real-file checks of the engine's own queries (a file written by Prisma 6, read through Prisma 7, holding a run completed a moment ago, a `RUNNING` run updated a moment ago and a `SUSPENDED` stage not due for an hour):

- `listRunsForPurge` with a cutoff of one hour ago returned the run completed a moment ago, so `retention` would delete it;
- `getStuckRuns` with a threshold of one hour ago returned the run updated a moment ago, so `run.reapStuck` would fail it;
- `getSuspendedStages` for a time before the deadline returned the stage that is not due, so it would be polled early;
- `engine.stats` reported two stages as due where one was (`suspendedDue`). The dead-lettered count was right: it is a bare `IS NOT NULL` count, which does not depend on the storage class.

Read the other way (a file written by Prisma 7, read through Prisma 6), a stage whose deadline had passed was not returned, so it would never be polled. Follow the [SQLite major-switch procedure](#switching-sqlite-prisma-majors) before opening a file with a different major.

The engine refuses such a file, and it does not run on a file it could not check. On SQLite, `PrismaWorkflowPersistence`, `PrismaJobQueue`, `PrismaStepLedger` and `PrismaAICallLogger` check before every method, and the console read port before every read. The check is one statement through the client's own raw read (the tagged `$queryRaw`, or `$queryRawUnsafe` when that is all the client has): the oldest and the newest stored value of every date column that has an index leading with it (`workflow_runs.createdAt`, `outbox_events.publishedAt` and `dlqAt`, `workflow_stages.nextPollAt`, `job_queue.nextPollAt`), the required date of one row of each table whose rows no run implies (`job_queue.createdAt`, `outbox_events.occurredAt`, `idempotency_keys.createdAt`, `ai_calls.createdAt`), and a `Date` as this client binds it, read off the client and not from a table of majors. It compares the storage class (integer or text) and, when both are text, the form (the text with every digit replaced, which tells Prisma 7's `...+00:00` from Prisma 8's `...Z`). Each method is covered by name, not by how the code was compiled (a bundler that lowers `async` changes nothing), so every entry point passes the check: a kernel command, a host's tick or job loop, `engine.stats`, a direct call.

| What the check finds | What the operation does | Remembered for the client |
| --- | --- | --- |
| A stored date of another class or form | Throws `SqliteDateStorageError` (`code: "SQLITE_DATE_STORAGE_MISMATCH"`, `kind: "class"` or `"form"`, `column`) before it reads or writes anything; the message shows what is stored, what is bound and where, and links this section. | No: every call checks again, so a fixed file runs without a restart. |
| A date in SQLite's own form (`2026-11-18 06:30:09`) anywhere in an indexed date column, or as the oldest, newest or sampled value | Throws `SqliteDateStorageError` with `kind: "sqlite-timestamp"`, `column`, and `recovery`: the statement that rewrites those rows (see [below](#rows-in-sqlites-own-timestamp-form)). | No: once the rows are rewritten, the next call runs. |
| Stored dates, all of this client's class and form | Runs. | Yes: no further check on this client. On a Prisma 8 root client whose connection is inside a transaction the consumer opened, the check saw uncommitted rows, so it is not remembered. |
| No stored date (an empty file, or one holding only workflow definitions and blobs) | Runs. | No: the next call checks again. |
| The check fails (a database error, a missing table, a busy file) | Throws `SqliteDateStorageUnverifiedError` (`code: "SQLITE_DATE_STORAGE_UNVERIFIED"`, `reason: "probe-failed"`, the original rejection as `cause`) and does not run. If the rejection cannot be formatted, the message says `Unprintable error`. | No: the next call checks again. |
| The client exposes neither `$queryRaw` nor `$queryRawUnsafe` | Throws `SqliteDateStorageUnverifiedError` with `reason: "no-raw-query"`, naming both, on every call. | Not applicable. |

The engine samples what the driver binds, including when a better-sqlite3 adapter uses `timestampFormat: "unixepoch-ms"`. SQLite compares INTEGER and REAL numerically, so a REAL parameter can match a date stored as INTEGER. It still refuses a foreign text format. [Prisma 6 SQLite driver options](https://www.prisma.io/docs/orm/v6/overview/databases/sqlite#using-the-better-sqlite3-driver), [Prisma 7 SQLite driver options](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/sqlite#common-considerations), [Prisma 8 SQLite storage](https://www.prisma.io/docs/orm/supported-databases#what-the-labels-mean)

If the probe never settles, the guarded calls sharing that client stay pending, including host startup or the serverless entry point. They issue no downstream operations. A different client makes its own probe.

Both errors are exported from `@bratsos/workflow-engine`. All six cross directions using the default timestamp modes are refused (6 against 7, 6 against 8, 7 against 6, 7 against 8, 8 against 6, 8 against 7), checked on real files written by one major and opened by another, for each adapter, the console read port and both hosts, with the full client, a client without `$queryRaw`, a client without `$queryRawUnsafe` and the console's minimum client (`$queryRawUnsafe` only); a client with no raw read is refused as unverified.

**Why an operation on a file with no stored date is safe.** The check reads a date from every table that can hold a row without a run, and every other engine table's rows belong to a run, whose `createdAt` it reads. So when it sees no date, no engine table holds a row the operation could compare (only `workflow_definitions` and `workflow_blobs` may hold rows, and the engine compares none of their dates): its comparisons match nothing, and what it writes is in this client's own form. The next call sees what was written and decides from it.

**One Prisma major per file, also when the file is empty.** While a file holds no date, no check can tell which major will write it. Run one major against a file at a time. If two processes of different majors start on the same empty file, both run until one of them writes; after that, the other refuses on its next call. Measured on real files in all six directions: a process that had read `engine.stats` and started its Node host on the empty file refused `run.reapStuck`, `engine.stats` and every other call once the other major had written a `RUNNING` run, and the run stayed `RUNNING`. What the check cannot cover is an operation of the second process whose check ran before the first write and whose comparison runs after it.

- **Hosts fail fast.** `createNodeHost(...).start()` rejects with the error before it starts a timer, a loop or a signal handler; a `stop()` while that check is still pending cancels the start (nothing is installed when the check settles). The serverless host's `handleJob`, `processAvailableJobs` and `runMaintenanceTick` check before they dispatch anything, on every call. Both call the optional `JobTransport.verifyStorage()`, which the Prisma job queue implements; a custom transport without it starts as before.
- **The console refuses too.** `createPrismaConsoleReadPort` binds dates in its filters and keyset cursors, so on a foreign file it listed the wrong runs; on SQLite it now runs the same check before each read, through `$queryRawUnsafe` when that is all its client has.
- **Cost.** One statement per client until a check is conclusive, shared by every adapter and the console on that client: ten index lookups, four one-row reads, a column metadata check, and one index seek per stored day in each of the five indexed columns (the walk for [SQLite's own form](#rows-in-sqlites-own-timestamp-form)). Measured locally on a file with 100,000 runs and 100,000 published events, the statement took a median 0.02 ms when every date fell on one day, 0.36 ms over 365 days and 1.03 ms over 1,000 days: about half a microsecond per stored day and column. A pass is remembered, so a client pays this once. On a file with no stored date, and on a refused file, every call checks again.
- **Not checked:** the blob store compares no dates.

What a bounded probe cannot see: the other ISO text form (Prisma 7's `+00:00` among Prisma 8's `Z`, or the reverse) on rows strictly between the oldest and the newest of an indexed column, since the two forms interleave within a day; and any row of a sampled table (`job_queue.createdAt`, `outbox_events.occurredAt`, `idempotency_keys.createdAt`, `ai_calls.createdAt`) other than the one it reads, SQLite's own form included. It also does not read the other date columns, of any table: on the tables it probes, `workflow_runs.updatedAt`, `startedAt` and `completedAt`, every `workflow_stages` date but `nextPollAt`, and `job_queue.lockedAt`, `startedAt` and `completedAt` among them. Another form there, SQLite's own `CURRENT_TIMESTAMP` text in `workflow_runs.updatedAt` for example, passes the check, and a filter on that column then compares by storage type. Such a row in a probed or sampled column is seen once it becomes the oldest, the newest or the row read, for example after `run.purge` or a queue cleanup deletes the rows around it: the file is then refused from that call on. A class mix in an indexed column is always seen, because every integer sorts before every text value and so changes the oldest or the newest of its column. While one major at a time uses a file, the ISO mix cannot arise (the first call on a foreign file refuses); only a file an earlier release mixed, or two majors writing one file at once, can hold it.

#### Rows in SQLite's own timestamp form

SQLite's date functions and `CURRENT_TIMESTAMP` write `2026-11-18 06:30:09`: a space, not a `T`, and no fraction or zone. The engine never writes this form. Other SQL does: an insert that leaves `createdAt` out of `workflow_runs`, `job_queue`, `idempotency_keys` or `ai_calls` in a Prisma 6 or 7 schema (their column default is `CURRENT_TIMESTAMP`; Prisma 8's default writes the client's own form), any statement or tool that writes `CURRENT_TIMESTAMP` or `datetime('now')`, and seed or migration scripts that do either. Such a row is compared wrongly: as text it sorts after every integer date of a Prisma 6 file, and before every ISO date of its own day in a Prisma 7 or 8 file, so retention, the stuck-run reaper and stage polls treat it as up to a day early.

The check walks each indexed date column day by day (`workflow_runs.createdAt`, `outbox_events.publishedAt` and `dlqAt`, `workflow_stages.nextPollAt`, `job_queue.nextPollAt`): within a day this form sorts first, so the first text value of each stored day reveals it, one index seek per day that holds a date, wherever the row lies. The file is refused with `kind: "sqlite-timestamp"`, and the error's `recovery` is the statement for the column it names. Rewrite the rows in your client's form, in a separate process (for example the `sqlite3` shell with `.timeout 10000`), for that column and every other date column your SQL writes, then retry; no restart is needed, since a refusal is not remembered. Per major, for `workflow_runs.createdAt`:

```sql
-- Prisma 6 (integer epoch milliseconds; also Prisma 7 with timestampFormat "unixepoch-ms")
UPDATE "workflow_runs" SET "createdAt" = CAST(ROUND((julianday("createdAt") - 2440587.5) * 86400000) AS INTEGER)
WHERE typeof("createdAt") = 'text' AND substr("createdAt", 11, 1) = ' ';
-- Prisma 7 (ISO text ending in +00:00)
UPDATE "workflow_runs" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%f+00:00', "createdAt")
WHERE substr("createdAt", 11, 1) = ' ';
-- Prisma 8 (ISO text ending in Z)
UPDATE "workflow_runs" SET "createdAt" = strftime('%Y-%m-%dT%H:%M:%fZ', "createdAt")
WHERE substr("createdAt", 11, 1) = ' ';
```

`CURRENT_TIMESTAMP` is UTC, as the rewritten values are. To keep it from happening, set the date in your SQL in the client's form, or insert through the Prisma client.

### Switching SQLite Prisma majors

The drain-and-open procedure below supports Prisma 6 → 7, 6 → 8, 7 → 6, 7 → 8, and 8 → 7 with the physical schema checks below. Stop every process using the file and close its clients. Use the current writer's Prisma major and the schema with the nullable `deliveryClaim` field. If the file needs the column or its indexes, apply that schema migration in its own process before draining, with all other clients closed.

Before targeting Prisma 6, check the physical schema with `SELECT type FROM pragma_table_info('workflow_runs') WHERE name = 'createdAt';`. If it shows `TEXT`, start with a fresh file and migrate application data. This includes a Prisma 8 file previously switched to Prisma 7. Draining leaves the column affinity unchanged, and the numeric writer refuses it before its first engine write.

Check for orphaned jobs before the drain. A direct `persistence.deleteRun` can leave them behind. Review the returned jobs and resolve or explicitly discard them before switching. `run.purge` removes only jobs attached to runs it purges.

```sql
SELECT j.id, j.status FROM job_queue j
WHERE NOT EXISTS (
  SELECT 1 FROM workflow_runs r WHERE r.id = j."workflowRunId"
);
```

1. Dispatch `run.cancel` for every non-terminal run (`PENDING`, `RUNNING` or `SUSPENDED`). Cancellation appends outbox events.
2. Run `outbox.flush` on a root client with the creating major until `engine.stats` reports `outbox.unpublished: 0`. That figure includes claimed events. With every other flusher stopped, allow any live claim to expire and flush again. Before deleting rows, verify that there are no unpublished events. A zero count also rules out live claims. Published and dead-lettered rows may retain a rotation rank.
3. Resolve the dead letters. When the sink can accept them, run `plugin.replayDLQ` and flush again until there are no unpublished events, live claims or dead letters. If you choose to discard dead letters, record that decision before the outbox DELETE.
4. Dispatch `run.purge` with an `olderThan` in the future until `purged` is 0. This removes the run history and its associated rows. Export what you need first, including any AI call history.
5. Execute the following with the creating major. `run.purge` leaves all three tables intact.

   ```sql
   DELETE FROM outbox_events;
   DELETE FROM idempotency_keys;
   DELETE FROM ai_calls;
   ```

6. Open the file with the new major. On Prisma 8, use `sqlite({ contract, path })` on the drained file. Use `prisma db init` for fresh files.

On real files with delivery claims, omitting the outbox, idempotency or AI DELETE caused the new major to refuse the file in `outbox_events.publishedAt`, `idempotency_keys.createdAt` or `ai_calls.createdAt`, respectively. Retain `workflow_definitions` and your application tables.


#### Prisma 8 with SQLite

For SQLite Early Access with Prisma 8.0.1, [render the SQLite contract](#prisma-8) and use the matching package versions. The example below uses the pinned release candidates.

Prisma 8 SQLite uses `@prisma/orm-sqlite`, a SQLite contract, and the runtime's `path` option. Use Node.js 22.20+, 24.11+ or 26+: the Prisma 8 CLI declares `^22.18.0 || ^24.11.0 || >=26.0.0`, and 22.20.0 is the lowest Node 22 release this project tests and supports for SQLite (22.18 and 22.19 are not tested). This does not change the engine's general Node.js `>=22.11` requirement. CI runs the SQLite suite for each Prisma major on Node 24, for Prisma 6 and 7 also on 22.12.0, and for Prisma 8 also on its lowest releases, 22.20.0, 24.11.0 and 26.0.0. Text containing a NUL character needs Node.js 24.16+ or 26.1+: before that, `node:sqlite` stores the NUL but reads the value back cut at it, which would change a stage or step ID without an error, so the engine throws instead of writing it. This applies to every Node 22 release (22.23.5 is the latest checked), not to Prisma 6 and 7. The engine cannot see a NUL that is already in the file, for example text written on Node 24.16+ and then opened on an older Node: that value is read back cut at the NUL, with no error. Start with a new file so `db init` creates the database. The following setup starts from an empty directory:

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

Emit the contract and initialise that new database file:

```bash
npx prisma contract emit
npx prisma db init
```

The contract must start with `// use prisma-8`. Use the shipped SQLite contract as-is; it declares SQLite's text status values and `DateTime`/`Json` columns. The Postgres contract's native enum, timestamp codec and mixed-order-index SQL do not apply to SQLite.

Create the runtime from the emitted contract and wrap it once:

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

Pass `prisma` to the same factories shown above with `{ databaseType: "sqlite" }`. For the console, use `createPrismaConsoleReadPort(prisma, { databaseType: "sqlite" })`; `workflow-console --database-url` still requires `@prisma/client`, so configure the console with `--config` on Prisma 8. SQLite does not implement PostgreSQL's `statement_timeout`; `statementTimeoutMs` does not cancel an SQLite statement.

---

## Workflow concurrency index

The expression index is required for bounded workflow `maxConcurrent` claims. Install it from `sql/job-workflow-index.postgresql.sql` or `sql/job-workflow-index.sqlite.sql` in the engine package. Run the PostgreSQL file outside a transaction so the index builds concurrently. The SQL upgrade for job runtime controls includes the index. Databases provisioned from a Prisma schema or contract need the matching SQL file. With the index missing, the queue still enforces the cap and warns once per adapter that the fallback can scan the backlog. Restart workers after installing the index so their adapters detect it.

## Environments

### A schema other than `public`

* **Prisma 6:** `?schema=name` in the connection URL works.
* **Prisma 7:** the driver adapter's `schema` option, `new PrismaPg({ connectionString }, { schema: "name" })`, qualifies the SQL Prisma generates but not the engine's own raw SQL (`FROM job_queue`). Every dequeue then fails with `P2010 relation "job_queue" does not exist`, the host retries in a loop and runs stay `PENDING`. Set `search_path` as well: `new PrismaPg({ connectionString, options: "-c search_path=name" }, { schema: "name" })`.
* **Prisma 8:** the engine's tables must be in `public`. `fromPrisma8` reads the contract's `public` namespace, so with the engine's models in another namespace it throws an error saying the engine's models must be in the contract's `public` namespace, and `mixed-order-indexes.sql` fails with `relation "workflow_runs" does not exist`.

### TLS

Against a server with a self-signed or private-CA certificate, `?sslmode=require`, `sslmode=prefer` or no `sslmode` connects on Prisma 6 and fails on Prisma 7 and 8 with `DEPTH_ZERO_SELF_SIGNED_CERT`: the Postgres driver those two use treats `require` as `verify-full`, and `sslaccept=accept_invalid_certs` is ignored. These worked on all three majors: `sslmode=verify-full&sslrootcert=/path/to/ca.pem`, `sslmode=verify-ca&sslrootcert=/path/to/ca.pem`, and `sslmode=no-verify`.

### PgBouncer

PgBouncer in transaction mode works on Prisma 6, 7 and 8 (tested on PgBouncer 1.26.1 with `max_prepared_statements` 0 and 100): isolation levels, raw reads, the console read port and 16 concurrent claim loops over 1,000 jobs, each job claimed once. Prisma 6 needs `?pgbouncer=true` on the URL: without it 2,458 calls failed with prepared-statement errors and 238 of 1,000 jobs completed (none was claimed twice).

The adapters do not use Prisma 8's `db.prepare`. It relies on named statements, which these setups cannot keep between transactions, and it gave no measurable gain at the default poll intervals.

---

## Database Indexes

Verify that your index declarations (`@@index`) are preserved. On the pinned Prisma 8 release candidate, the six indexes with a descending column come from [`mixed-order-indexes.sql`](#the-mixed-order-indexes). Prisma 8.0.1 uses the rendered contract. The ones that matter operationally:
* `workflow_runs`: `[status, priority DESC, createdAt]` serves the run claim; the four `(…, createdAt DESC, id DESC)` indexes serve every "newest first" listing (the console's included) as one index range scan; `[definitionVersion]` and `[status, workflowId, definitionVersion]` serve the version-filtered claim and `run.listVersions`.
* For `ai_calls`, indexes on `[tenantId, createdAt]`, `[workflowRunId]`, `[createdAt]` and `[textExpiresAt]` support attribution and retention lookups. `prompt` and `response` remain required.
* The `idempotency_keys` indexes on `[workflowRunId]` and `[createdAt]` support lookups by run and by key age.
* `job_queue`: `[status, priority DESC, createdAt]` serves the dequeue without a sort node whatever the queue depth; `[status, createdAt]` serves queue health; `[nextPollAt]` serves retries. `@@unique([workflowRunId, stageId])` is what makes the enqueue idempotent on a redrive.
* `workflow_steps`: `@@unique([stageRecordId, stepId])` is the step ledger's claim; the foreign key to `workflow_stages` with `ON DELETE CASCADE` is what lets `run.purge` (and a hand-written `DELETE FROM workflow_runs`) take the ledger with the run.
* `outbox_events`: `[dlqAt]` serves the dead-letter view; on Postgres prefer a partial index (`WHERE "dlqAt" IS NOT NULL`) if you write the migration by hand.
* `workflow_annotations`: `[workflowRunId, key]` enables efficient range queries (e.g. `keyPrefix: "decision."`).

`workflow_definitions` deliberately has no `(workflowId)` index: the compound primary key already leads with it. If an earlier draft of your migration created one, `DROP INDEX CONCURRENTLY IF EXISTS "workflow_definitions_workflowId_idx";` is safe.
