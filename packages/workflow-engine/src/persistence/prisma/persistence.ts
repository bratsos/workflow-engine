import { literalPrefixQuery, prefixCandidates } from "./literal-prefix.js";
import {
  armSqliteAdapter,
  guardSqliteAdapter,
  shareSqliteGuard,
} from "./sqlite-date-guard.js";
import {
  isNativeTransaction,
  withTransactionWriteGuard,
} from "./transaction-writes.js";
/**
 * PrismaWorkflowPersistence - Prisma implementation of WorkflowPersistence
 *
 * This is the default persistence implementation used by the workflow engine.
 * It wraps Prisma client operations to match the WorkflowPersistence interface.
 * Raw SQL requires the shipped table/column names; `workflow_definitions` must not be remapped.
 */

import type {
  ActiveWorkStats,
  AnnotationFilters,
  CreateAnnotationInput,
  CreateDefinitionInput,
  CreateLogInput,
  CreateOutboxEventInput,
  CreateRunInput,
  CreateStageInput,
  DefinitionVersionCount,
  DefinitionVersionCountFilter,
  OutboxRecord,
  PurgeableRun,
  PurgeableRunStatus,
  RunPurgeFence,
  RunPurgePersistenceCounts,
  SaveArtifactInput,
  ServedDefinition,
  Status,
  UpdateRunInput,
  UpdateStageInput,
  UpsertStageInput,
  WorkflowAnnotationRecord,
  WorkflowArtifactRecord,
  WorkflowDefinitionRecord,
  WorkflowPersistence,
  WorkflowRunRecord,
  WorkflowStageRecord,
} from "../interface";
import {
  ACTIVE_STATUSES,
  DefinitionRegistrationRetryableError,
  RUN_ERASURE_COMMAND,
  RUN_WRITE_LEASE_MS,
  SIGNAL_WAKE,
  StaleVersionError,
} from "../interface";
import { countActiveByStatus, SQLITE_RARE, sqliteDate } from "./active-stats";
import { createEnumHelper, type PrismaEnumHelper } from "./enum-compat";
import {
  type OutboxClaimPage,
  OutboxClaimUnsupportedError,
  outboxClaimOwner,
  outboxSchemaError,
  postgresOutboxClaim,
  readOutboxSql,
  releasedOutboxClaim,
  sqliteOutboxClaim,
} from "./outbox-claim";
import {
  type EnginePrismaClient,
  rawFor,
  validateDatabaseType,
} from "./prisma-client-type";
import {
  prefixRange,
  pruneRows,
  RetentionIndexes,
  RUN_WRITER,
  writeRetentionSql,
} from "./retention-sql.js";
import {
  isSerializationFailure,
  isSqliteBusy,
  isUniqueViolation,
} from "./sql-errors";
import { hasBaseReads, registerSqliteTransaction } from "./transaction-reads";
import { utcTimestampParam } from "./utc-timestamps";

// Structural client type -- see prisma-client-type.ts. Kept as a local
// alias so the rest of this file (and its many `PrismaClient`-typed
// locals/params) doesn't need to change name.
type PrismaClient = EnginePrismaClient;

export type DatabaseType = "postgresql" | "sqlite";

export interface PrismaWorkflowPersistenceOptions {
  /**
   * Database type. Defaults to "postgresql".
   * Set to "sqlite" when using SQLite (uses optimistic locking instead of FOR UPDATE SKIP LOCKED).
   */
  databaseType?: DatabaseType;
  /**
   * Skip interactive transactions. Defaults to false.
   * Set to true in single-process environments where transactions are not needed.
   */
  skipInteractiveTransactions?: boolean;
  /** Set by a wrapper over a caller-owned transaction that hides its transaction marker. */
  transactionView?: boolean;
  /**
   * Name of the Prisma enum behind `status` columns. Defaults to `"Status"`.
   * The Postgres claim path casts with `::"<name>"` (since 0.11); a schema
   * that names the enum differently (`WorkflowStatus`) fails with
   * `42704 type "Status" does not exist` without this.
   */
  statusEnumName?: string;
  /**
   * Time source for the timestamps the raw claim statement writes. Defaults
   * to `() => new Date()`. Bound as a parameter rather than `NOW()` so the
   * value is UTC like every Prisma write, and honours an injected clock.
   */
  now?: () => Date;
  /**
   * Whether the schema behind this client carries definition versioning
   * (`workflow_runs.definitionVersion`, `workflow_runs.redriveCount` and
   * the `workflow_definitions` table).
   *
   * Left unset, it is detected in two stages. The generated client is
   * checked synchronously (versioning is off unless the client exposes a
   * `workflowDefinition` model), and the *database* is checked once,
   * lazily, the first time a versioning-sensitive path runs — see
   * {@link PrismaWorkflowPersistence.ensureDefinitionVersioningDetected}.
   * The client check alone is not enough: `prisma generate` after editing
   * the schema but before `migrate deploy` (every consumer passes through
   * that state, and so does any rolling deploy that ships code first)
   * leaves a client that advertises the models against a database that
   * has neither, and every claim then dies with a raw `42703`.
   *
   * Set it explicitly to skip both checks: `false` on a client whose
   * schema carries the models but whose database is deliberately left
   * unmigrated, `true` on a client whose model surface the structural
   * detection cannot see (a hand-written wrapper, a proxy).
   */
  definitionVersioning?: boolean;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** True when the generated client exposes the `workflow_definitions` model. */
function detectDefinitionVersioning(prisma: PrismaClient): boolean {
  const model = prisma.workflowDefinition;
  return (
    typeof model?.findUnique === "function" &&
    typeof model?.create === "function"
  );
}

/**
 * Capability state, shared by reference between a persistence and every
 * transactional clone of it, so the database probe below runs once per
 * client and a downgrade one of them discovers is visible to all of them.
 */
interface DefinitionVersioningState {
  /** Current best knowledge: whether versioning columns may be touched. */
  enabled: boolean;
  /** True when the caller configured the answer, so nothing may probe. */
  pinned: boolean;
  /** The in-flight or settled probe, memoised. */
  probe: Promise<boolean> | null;
}

/**
 * Asks the *database* whether the definition-versioning schema is present.
 *
 * Deliberately a catalogue read and nothing else. A probe that touched the
 * real tables (`SELECT "definitionVersion" FROM "workflow_runs" LIMIT 0`)
 * would raise `42703` on an unmigrated database, and an error inside a
 * consumer's interactive transaction aborts *their* transaction — the one
 * thing this adapter must never do. `to_regclass` and `pragma_table_info`
 * return "absent" rather than raising, so this is safe to run anywhere,
 * including inside someone else's transaction.
 *
 * Returns `null` when the answer cannot be established (no raw-query
 * escape hatch, an unrecognised database, or an unexpected failure), in
 * which case the caller keeps the structural answer it already had.
 */
async function probeDefinitionVersioningSchema(
  prisma: PrismaClient,
  databaseType: DatabaseType,
): Promise<boolean | null> {
  // Called through `prisma.` rather than a destructured local: Prisma's
  // runtime reads internal state off `this` inside its own method bodies.
  if (typeof prisma.$queryRawUnsafe !== "function") return null;
  const sql =
    databaseType === "postgresql"
      ? `SELECT
           (to_regclass('"workflow_definitions"') IS NOT NULL) AS has_table,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_attribute
             WHERE attrelid = to_regclass('"workflow_runs"')
               AND attname = 'definitionVersion'
               AND NOT attisdropped
           ) AS has_column`
      : databaseType === "sqlite"
        ? `SELECT
             (SELECT COUNT(*) FROM sqlite_master
               WHERE type = 'table' AND name = 'workflow_definitions') AS has_table,
             (SELECT COUNT(*) FROM pragma_table_info('workflow_runs')
               WHERE name = 'definitionVersion') AS has_column`
        : null;
  if (sql === null) return null;
  try {
    const rows = await rawFor(prisma, {
      has_table: "bool",
      has_column: "bool",
    }).$queryRawUnsafe!<Array<{ has_table: unknown; has_column: unknown }>>(
      sql,
    );
    const row = rows[0];
    if (!row) return null;
    return truthy(row.has_table) && truthy(row.has_column);
  } catch {
    // A catalogue read should not fail; if it does, the safe answer is
    // "no new information" rather than turning a working process off.
    return null;
  }
}

/** Postgres returns booleans, SQLite returns 0/1 (as number or bigint). */
function truthy(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  return false;
}

/** Pruning removes a run writer registration this many leases after its last refresh. */
const ABANDONED_WRITER_LEASES = 10;

const IDEMPOTENCY_IN_PROGRESS_MARKER = {
  __workflowEngineState: "in_progress",
};

/**
 * Bounds retry loops for optimistic-lock claim/dequeue paths so heavy
 * contention degrades to "try again later" instead of unbounded recursion.
 */
const MAX_CLAIM_ATTEMPTS = 10;

function isInProgressResult(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return (
    (result as Record<string, unknown>).__workflowEngineState === "in_progress"
  );
}

/**
 * Unpublished, non-dead-lettered outbox events, including live claims.
 *
 * It selects the same rows as `publishedAt IS NULL AND dlqAt IS NULL`. The
 * extra disjunct, `publishedAt IS NOT NULL`, contradicts the first term, so it
 * is false for every possible row, whatever the data holds; it is there only
 * to keep `dlqAt IS NULL` from being used as an index key. `dlqAt IS NULL` is
 * true of nearly every row, and both databases plan as if it were selective:
 * - SQLite drives the query from `outbox_events_dlqAt_idx` and walks every
 *   published row: with 100,000 published events and no `ANALYZE` the claim's
 *   candidate select took 5.0 ms at the median and 81 ms at worst;
 * - Postgres with no statistics estimates `IS NULL` at 0.5%, puts the whole
 *   NULL range of `outbox_events_dlqAt_idx` into a BitmapAnd with
 *   `outbox_events_publishedAt_idx`, and reads one entry per published row:
 *   with 500,000 published events and no `ANALYZE` the claim read 500,028
 *   index entries (432 buffers, 9.1 ms).
 * With the disjunct the only usable key is `publishedAt IS NULL`
 * (`outbox_events_publishedAt_idx` holds the unpublished rows' NULLs, 35 in the
 * Postgres case above: 38 buffers, 0.1 ms), and `dlqAt` is read from those
 * rows only.
 *
 * Used for the stats aggregate and inspection reads. Delivery claims seek
 * directly to live run heads using the composite indexes.
 */
const LIVE_OUTBOX = {
  publishedAt: null,
  OR: [{ dlqAt: null }, { publishedAt: { not: null } }],
};

/**
 * The live-outbox count and its oldest `occurredAt` on SQLite, in the shape of
 * the model API's `aggregate`. `likelihood()` tells the planner the
 * unpublished rows are few, which they are whenever the outbox drains: without
 * it, statistics from an `ANALYZE` that ran while the rows were unpublished
 * (or while the table was small) make SQLite scan the whole table once it has
 * grown by published events, on Prisma 6, 7 and 8. With it the read is a
 * search of `outbox_events_publishedAt_idx` whatever `sqlite_stat1` says.
 */
async function liveOutboxSqlite(prisma: PrismaClient) {
  const rows = await readOutboxSql<{ n: bigint | number; oldest: unknown }>(
    prisma,
    "sqlite",
    { n: "bigint", oldest: "timestamp" },
    `SELECT COUNT(*) AS n, MIN("occurredAt") AS oldest FROM "outbox_events" WHERE likelihood("publishedAt" IS NULL, ${SQLITE_RARE}) AND ("dlqAt" IS NULL OR "publishedAt" IS NOT NULL)`,
    [],
  );
  return {
    _count: { _all: Number(rows[0]?.n ?? 0) },
    _min: { occurredAt: sqliteDate(rows[0]?.oldest) },
  };
}

/** SUSPENDED stages due by `now` on SQLite, searched on the status index whatever the statistics (see `liveOutboxSqlite`). */
async function dueStagesSqlite(prisma: PrismaClient, now: Date) {
  const rows = await readOutboxSql<{ n: bigint | number; oldest: unknown }>(
    prisma,
    "sqlite",
    { n: "bigint", oldest: "timestamp" },
    `SELECT COUNT(*) AS n, MIN("nextPollAt") AS oldest FROM "workflow_stages" WHERE likelihood("status" = 'SUSPENDED', ${SQLITE_RARE}) AND "nextPollAt" <= $1`,
    [now],
  );
  return {
    _count: { _all: Number(rows[0]?.n ?? 0) },
    _min: { nextPollAt: sqliteDate(rows[0]?.oldest) },
  };
}

/**
 * Bounds of the dead-letter count on Postgres (see `countDeadLettered`): every
 * `dlqAt` the engine writes lies between them, it being the application clock
 * at the time of the move. A dead letter stamped before 1970 (a test clock set
 * that far back) is not counted.
 */
const DLQ_AT_LOWER_BOUND = new Date(0);
const DLQ_AT_UPPER_BOUND = new Date("9999-12-31T23:59:59.999Z");

function ownsOutboxClaim(stored: string | null, claim: string): boolean {
  return stored !== null && outboxClaimOwner(stored) === claim;
}

function outboxOwnerFilter(id: string, deliveryClaim: string | null) {
  return {
    id,
    // The false id disjunct keeps stale estimates for other ranges from
    // displacing the unique id lookup.
    OR: [
      { deliveryClaim, publishedAt: null, dlqAt: null },
      { id: { not: id } },
    ],
  };
}

/**
 * The idempotency keys of earlier releases carry no run id. SQLite is held to
 * their partial index: its statistics can prefer `workflowRunId`'s, which
 * reads every unstamped key.
 */
function legacyKeys(databaseType: DatabaseType, index: string) {
  return databaseType === "postgresql"
    ? `"idempotency_keys"`
    : `"idempotency_keys" INDEXED BY "${index}"`;
}

export class PrismaWorkflowPersistence implements WorkflowPersistence {
  private enums: PrismaEnumHelper;
  private databaseType: DatabaseType;
  private skipTransactions: boolean;
  private isOutboxTransaction: boolean;
  private readonly rawOutboxQueries: boolean;
  private statusEnumName: string;
  private now: () => Date;
  private readonly retentionIndexes: RetentionIndexes;
  /**
   * Shared with every transactional clone (see `withTransaction`), so the
   * database probe runs once per client rather than once per transaction.
   */
  private versioning: DefinitionVersioningState;

  /** The options as given, re-applied to every transactional clone. */
  private readonly options: PrismaWorkflowPersistenceOptions;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaWorkflowPersistenceOptions = {},
  ) {
    this.options = options;
    this.statusEnumName = options.statusEnumName ?? "Status";
    if (!IDENTIFIER.test(this.statusEnumName)) {
      throw new Error(
        `statusEnumName must be a plain SQL identifier, got "${this.statusEnumName}"`,
      );
    }
    this.enums = createEnumHelper(prisma, {
      statusEnumName: this.statusEnumName,
    });
    this.isOutboxTransaction =
      options.transactionView === true ||
      prisma.$inTransaction === true ||
      isNativeTransaction(prisma);
    this.rawOutboxQueries = Boolean(prisma.$queryRawUnsafe || prisma.$queryRaw);
    // The claim calls these members on the root, on both dialects.
    if (!this.rawOutboxQueries && !this.isOutboxTransaction)
      throw new OutboxClaimUnsupportedError();
    this.prisma = withTransactionWriteGuard(
      prisma,
      options.databaseType ?? "postgresql",
    );
    this.databaseType = options.databaseType ?? "postgresql";
    validateDatabaseType(prisma, this.databaseType);
    if (this.databaseType === "sqlite") armSqliteAdapter(this, prisma);
    this.skipTransactions = options.skipInteractiveTransactions ?? false;
    this.now = options.now ?? (() => new Date());
    this.retentionIndexes = new RetentionIndexes(
      this.prisma,
      this.databaseType,
    );
    this.versioning = {
      enabled:
        options.definitionVersioning ?? detectDefinitionVersioning(prisma),
      pinned: options.definitionVersioning !== undefined,
      probe: null,
    };
  }

  supportsDefinitionVersioning(): boolean {
    return this.versioning.enabled;
  }

  /**
   * Confirms the synchronous capability guess against the database, once
   * per client, and returns the answer every later
   * `supportsDefinitionVersioning()` will give.
   *
   * The guess is structural: it reads the *generated client*, so it is
   * true the moment `prisma generate` runs, which is before `migrate
   * deploy` on every first migration and on any rolling deploy that ships
   * code ahead of its migration. Left unconfirmed, `run.create` fails
   * `P2022`, `insertDefinitionIfAbsent` fails `P2021` and every claim dies
   * on a raw `42703` — the process cannot serve a single run.
   *
   * The confirmation only ever turns versioning *off*: a client with no
   * `workflowDefinition` delegate cannot use the tables however migrated
   * the database is. It is a catalogue read (see
   * `probeDefinitionVersioningSchema`), so it cannot abort a caller's
   * transaction, and it is skipped entirely when `definitionVersioning`
   * was configured explicitly.
   *
   * Called by the kernel from the paths that would otherwise touch the
   * columns — `run.create`'s snapshot recording, `run.claimPending` and
   * `run.listVersions` — so consumers do not have to call it themselves.
   */
  async ensureDefinitionVersioningDetected(): Promise<boolean> {
    const state = this.versioning;
    if (state.pinned || !state.enabled) return state.enabled;
    state.probe ??= probeDefinitionVersioningSchema(
      this.prisma,
      this.databaseType,
    ).then((result) => {
      if (result === false) state.enabled = false;
      return state.enabled;
    });
    return state.probe;
  }

  async withTransaction<T>(
    fn: (tx: WorkflowPersistence) => Promise<T>,
  ): Promise<T> {
    if (
      this.skipTransactions ||
      typeof this.prisma.$transaction !== "function"
    ) {
      return fn(this);
    }
    let closeReads: (() => void) | undefined;
    const transaction = this.prisma.$transaction(async (tx: PrismaClient) => {
      // The transactional clone must carry every option: a clone built
      // without `statusEnumName` cast with `::"Status"` inside the
      // transaction (`42704 type "Status" does not exist` on every
      // `run.claimPending` for a schema that names the enum differently).
      const txPersistence = new PrismaWorkflowPersistence(tx, {
        ...this.options,
        transactionView: true,
      });
      // Share the capability state by reference: the clone must not
      // re-probe on every transaction, and a downgrade either side
      // discovers has to be visible to the other.
      txPersistence.versioning = this.versioning;
      txPersistence.isOutboxTransaction = true;
      if (this.databaseType !== "sqlite") return fn(txPersistence);
      // The date check ran before this transaction opened; do not repeat it in it.
      shareSqliteGuard(txPersistence, this);
      closeReads = registerSqliteTransaction(
        txPersistence,
        this,
        this.prisma,
        tx,
      );
      try {
        return await fn(txPersistence);
      } finally {
        closeReads();
      }
    });
    // A driver deadline may reject before its callback settles.
    return this.databaseType === "sqlite"
      ? transaction.finally(() => closeReads?.())
      : transaction;
  }

  // ============================================================================
  // WorkflowRun Operations
  // ============================================================================

  async createRun(data: CreateRunInput): Promise<WorkflowRunRecord> {
    const run = await this.prisma.workflowRun.create({
      data: {
        id: data.id,
        workflowId: data.workflowId,
        workflowName: data.workflowName,
        workflowType: data.workflowType,
        input: data.input as unknown,
        config: (data.config ?? {}) as unknown,
        priority: data.priority ?? 5,
        tenantId: data.tenantId,
        labels: data.labels,
        metadata: (data.metadata ?? null) as unknown,
        // Only written when the schema has the column: on an unmigrated
        // database Prisma would reject the unknown argument and every
        // run.create would fail.
        ...(this.versioning.enabled
          ? { definitionVersion: data.definitionVersion ?? null }
          : {}),
      },
    });
    return this.mapWorkflowRun(run);
  }

  async notifyRunCreated(workflowRunId: string): Promise<void> {
    // A transaction-less port cannot tie a notification to the run's commit.
    if (this.databaseType !== "postgresql" || !this.isOutboxTransaction) return;
    const raw = rawFor(this.prisma, { sent: "int" });
    if (raw.$queryRaw) {
      await raw.$queryRaw`SELECT 1 AS sent FROM pg_notify('workflow_engine_runs', ${workflowRunId})`;
    } else if (raw.$queryRawUnsafe) {
      await raw.$queryRawUnsafe(
        "SELECT 1 AS sent FROM pg_notify('workflow_engine_runs', $1)",
        workflowRunId,
      );
    } else if (this.prisma.$executeRaw) {
      await this.prisma
        .$executeRaw`SELECT pg_notify('workflow_engine_runs', ${workflowRunId})`;
    } else {
      await this.prisma.$executeRawUnsafe?.(
        "SELECT pg_notify('workflow_engine_runs', $1)",
        workflowRunId,
      );
    }
  }

  async updateRun(id: string, data: UpdateRunInput): Promise<void> {
    const updateData = this.buildRunUpdateData(data);

    if (data.expectedVersion === undefined) {
      await this.prisma.workflowRun.update({
        select: { id: true },
        where: { id },
        data: { ...updateData, version: { increment: 1 } },
      });
      return;
    }

    const result = await this.prisma.workflowRun.updateMany({
      where: { id, version: data.expectedVersion },
      data: {
        ...updateData,
        version: { increment: 1 },
      },
    });

    if (result.count === 0) {
      const current = await this.prisma.workflowRun.findUnique({
        where: { id },
        select: { version: true },
      });
      throw new StaleVersionError(
        "WorkflowRun",
        id,
        data.expectedVersion,
        current?.version ?? -1,
      );
    }
  }

  async getRun(id: string): Promise<WorkflowRunRecord | null> {
    const run = await this.prisma.workflowRun.findUnique({ where: { id } });
    return run ? this.mapWorkflowRun(run) : null;
  }

  async getLegacyRunMetadata(
    id: string,
  ): Promise<Pick<WorkflowRunRecord, "id" | "metadata" | "createdAt"> | null> {
    if (!hasBaseReads(this, PrismaWorkflowPersistence.prototype, ["getRun"]))
      return this.getRun(id);
    return this.prisma.workflowRun.findUnique({
      where: { id },
      select: { id: true, metadata: true, createdAt: true },
    });
  }

  async getRunStatus(id: string): Promise<Status | null> {
    const run = await this.prisma.workflowRun.findUnique({
      where: { id },
      select: { status: true },
    });
    return run?.status ?? null;
  }

  async getRunsByStatus(status: Status): Promise<WorkflowRunRecord[]> {
    const runs = await this.prisma.workflowRun.findMany({
      where: { status: this.enums.status(status) },
      orderBy: { createdAt: "asc" },
    });
    return runs.map((run: any) => this.mapWorkflowRun(run));
  }

  async listTenantRunsForPurge(
    tenantId: string,
    limit: number,
  ): Promise<string[]> {
    const terminal = ["COMPLETED", "FAILED", "CANCELLED"].map((status) =>
      this.enums.status(status),
    );
    const find = (
      status: { in: typeof terminal } | { notIn: typeof terminal },
      take: number,
    ) =>
      this.prisma.workflowRun.findMany({
        where: { tenantId, status },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
        take,
      });
    const rows = await find({ in: terminal }, limit);
    if (rows.length < limit) {
      rows.push(...(await find({ notIn: terminal }, limit - rows.length)));
    }
    return rows.map((row: { id: string }) => row.id);
  }

  async listArchivedStageRecordIds(workflowRunId: string): Promise<string[]> {
    // `run.redrive` (alpha.21 included) archives every record it supersedes
    // as this annotation, in the transaction that deletes the record.
    const key = "run.supersededAttempt";
    const rows = await this.prisma.workflowAnnotation.findMany({
      where: { workflowRunId, key },
      select: { payload: true },
    });
    const ids = [
      ...new Set<string>(
        rows
          .map((row: { payload: any }) => row.payload?.stageRecordId)
          .filter((id: unknown): id is string => typeof id === "string"),
      ),
    ];
    if (ids.length === 0) return [];
    // A record another run names, as its own or in its archive, is not this
    // run's to erase: callers can write annotations too.
    const taken = new Set<string>();
    const archived =
      this.databaseType === "postgresql"
        ? `("payload"->>'stageRecordId')`
        : `json_extract("payload", '$.stageRecordId')`;
    // Both arms seek on the candidate ids (primary key and the partial
    // workflow_annotations_archived_record_idx). Keep SQLite bind counts
    // bounded even when a native driver expands repeated placeholders.
    for (let offset = 0; offset < ids.length; offset += 400) {
      const chunk = ids.slice(offset, offset + 400);
      const params = chunk.map((_, i) => `$${i + 2}`).join(", ");
      const claims = await readOutboxSql<{ id: string }>(
        this.prisma,
        this.databaseType,
        { id: "text" },
        `SELECT "id" FROM "workflow_stages"
          WHERE "id" IN (${params}) AND "workflowRunId" <> $1
         UNION
         SELECT ${archived} AS "id" FROM "workflow_annotations"
          WHERE "key" = '${key}' AND ${archived} IN (${params}) AND "workflowRunId" <> $1`,
        [workflowRunId, ...chunk],
      );
      for (const claim of claims) taken.add(claim.id);
    }
    return ids.filter((id) => !taken.has(id));
  }

  async beginRunWrite(
    workflowRunId: string,
    token: string,
    options?: { unchecked?: boolean; endedOk?: boolean },
  ): Promise<boolean> {
    const row = {
      id: token,
      key: token,
      commandType: RUN_WRITER,
      workflowRunId,
      createdAt: this.now(),
      result: IDEMPOTENCY_IN_PROGRESS_MARKER,
    };
    if (options?.unchecked) {
      await this.prisma.idempotencyKey.create({
        data: row,
        select: { id: true },
      });
      return true;
    }
    const pg = this.databaseType === "postgresql";
    // One statement: SQLite takes its writer lock before the check, and
    // PostgreSQL's share lock makes a concurrent status change wait for this
    // insert to commit, or re-checks the status that change committed.
    const registered =
      (await writeRetentionSql(
        this.prisma,
        this.databaseType,
        `INSERT INTO "idempotency_keys" ("id", "key", "commandType", "workflowRunId", "createdAt", "result")
          SELECT $1, $1, $2, $3, ${pg ? utcTimestampParam(4) : "$4"}, $5${pg ? "::jsonb" : ""}
          WHERE EXISTS (SELECT 1 FROM "workflow_runs" WHERE "id" = $3${
            options?.endedOk
              ? ""
              : ` AND ${pg ? '"status"::text' : '"status"'} NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`
          }${pg ? " FOR SHARE" : ""})`,
        [
          token,
          RUN_WRITER,
          workflowRunId,
          pg ? row.createdAt.toISOString() : row.createdAt,
          JSON.stringify(IDEMPOTENCY_IN_PROGRESS_MARKER),
        ],
      )) !== 0;
    if (!registered || !options?.endedOk) return registered;
    // The registration has committed, so an erasure that marks the run after
    // this look finds it, and one that marked it before is seen here.
    const marked = await this.prisma.idempotencyKey.findFirst({
      where: { workflowRunId, commandType: RUN_ERASURE_COMMAND },
      select: { id: true },
    });
    if (!marked) return true;
    await this.releaseIdempotencyKey(token, RUN_WRITER);
    return false;
  }

  async refreshRunWrite(token: string): Promise<boolean> {
    const now = this.now();
    // A lapsed lease stays lapsed: erasure may already have seen no writers.
    const { count } = await this.prisma.idempotencyKey.updateMany({
      where: {
        key: token,
        commandType: RUN_WRITER,
        createdAt: { gt: new Date(now.getTime() - RUN_WRITE_LEASE_MS) },
      },
      data: { createdAt: now },
    });
    return count > 0;
  }

  async endRunWrite(token: string): Promise<void> {
    await this.releaseIdempotencyKey(token, RUN_WRITER);
  }

  async hasRunWriters(workflowRunId: string): Promise<boolean> {
    const since = new Date(this.now().getTime() - RUN_WRITE_LEASE_MS);
    return Boolean(
      await this.prisma.idempotencyKey.findFirst({
        where: {
          workflowRunId,
          commandType: RUN_WRITER,
          createdAt: { gt: since },
        },
        select: { id: true },
      }),
    );
  }

  /** Probe each legacy prefix as an indexed range, never a LIKE pattern.
   * Keep the command in each branch so SQLite can seek both index columns.
   * UNION ALL avoids a large OR whose plan can scan a whole command type. */
  private async deleteLegacyKeys(
    commandType: string,
    prefixes: readonly string[],
  ): Promise<number> {
    const pg = this.databaseType === "postgresql";
    const collate = pg ? ' COLLATE "C"' : "";
    if (!prefixes.length) return 0;
    // Keep the outer mutation on the primary key. Repeating the partial
    // predicate directly makes SQLite scan every unstamped key of this type.
    const pk = pg
      ? undefined
      : (await this.retentionIndexes.of("idempotency_keys")).primaryKey;
    const target = pk ? ` INDEXED BY "${pk.replaceAll('"', '""')}"` : "";
    const recheck = pg
      ? ' AND (SELECT "workflowRunId" IS NULL AND "commandType" = $1)'
      : "";
    const source = legacyKeys(
      this.databaseType,
      "idempotency_keys_legacy_prefix_idx",
    );
    let removed = 0;
    for (let offset = 0; offset < prefixes.length; offset += 64) {
      const chunk = prefixes.slice(offset, offset + 64);
      const lookups = chunk
        .map(
          (_, i) =>
            `SELECT "id" FROM ${source}
          WHERE "workflowRunId" IS NULL AND "commandType" = $1
          AND "key"${collate} >= $${2 * i + 2} AND "key"${collate} < $${2 * i + 3}`,
        )
        .join(" UNION ALL ");
      const matches = pg ? `= ANY(ARRAY(${lookups}))` : `IN (${lookups})`;
      removed += await writeRetentionSql(
        this.prisma,
        this.databaseType,
        `DELETE FROM "idempotency_keys"${target} WHERE "id" ${matches}${recheck}`,
        [commandType, ...chunk.flatMap(prefixRange)],
      );
    }
    return removed;
  }

  async purgeJobKeys(jobIds: readonly string[]): Promise<number> {
    return this.deleteLegacyKeys(
      "job.execute",
      jobIds.map((id) => `job:${id}:attempt:`),
    );
  }

  private async lockPurgeFence(fence: RunPurgeFence): Promise<void> {
    const status =
      this.databaseType === "postgresql" ? '"status"::text' : '"status"';
    // Keep Prisma's updatedAt and version unchanged while taking the writer lock.
    const locked = await writeRetentionSql(
      this.prisma,
      this.databaseType,
      `UPDATE "workflow_runs" SET "version" = "version"
        WHERE "id" = $1 AND "version" = $2 AND ${status} = $3`,
      [fence.id, fence.version, fence.status],
    );
    if (locked !== 1) throw new Error("Run changed during erasure");
  }

  async purgeRun(
    workflowRunId: string,
    fence: RunPurgeFence | null,
    stageRecordIds: readonly string[],
  ): Promise<RunPurgePersistenceCounts> {
    if (!this.isOutboxTransaction)
      throw new Error("Run erasure requires a persistence transaction");
    const where = { workflowRunId };
    const execute = (sql: string, ...args: unknown[]) =>
      writeRetentionSql(this.prisma, this.databaseType, sql, args);
    const pg = this.databaseType === "postgresql";
    // Stamped keys include writer registrations, which have all ended. The
    // erasure mark stays until the run is gone, and is not a key of the run's.
    let { count: idempotencyKeys } =
      await this.prisma.idempotencyKey.deleteMany({
        where: { ...where, commandType: { not: RUN_ERASURE_COMMAND } },
      });
    const legacyRunId = pg
      ? `"result"->>'workflowRunId'`
      : `json_extract("result", '$.workflowRunId')`;
    idempotencyKeys += await execute(
      `DELETE FROM ${legacyKeys(this.databaseType, "idempotency_keys_legacy_run_idx")}
        WHERE "workflowRunId" IS NULL AND (${legacyRunId}) = $1`,
      workflowRunId,
    );
    idempotencyKeys += await this.deleteLegacyKeys(
      SIGNAL_WAKE,
      stageRecordIds.map((id) => `[${JSON.stringify(id)},`),
    );
    const steps = await execute(
      `DELETE FROM "workflow_steps" WHERE "stageRecordId" IN (
        SELECT "id" FROM "workflow_stages" WHERE "workflowRunId" = $1
      )`,
      workflowRunId,
    );
    let { count: logs } = await this.prisma.workflowLog.deleteMany({ where });
    logs += await execute(
      `DELETE FROM "workflow_logs" WHERE "workflowStageId" IN (
        SELECT "id" FROM "workflow_stages" WHERE "workflowRunId" = $1
      )`,
      workflowRunId,
    );
    const { count: artifacts } = await this.prisma.workflowArtifact.deleteMany({
      where,
    });
    const { count: annotations } =
      await this.prisma.workflowAnnotation.deleteMany({ where });
    const { count: stages } = await this.prisma.workflowStage.deleteMany({
      where,
    });
    // Share the lock order of engine.prune (run, then outbox) and redrive
    // (stages, then run). The final delete still verifies the fence.
    if (fence) await this.lockPurgeFence(fence);
    const { count: outboxEvents } = await this.prisma.outboxEvent.deleteMany({
      where,
    });
    if (fence) {
      const { count: runs } = await this.prisma.workflowRun.deleteMany({
        where: {
          id: workflowRunId,
          status: this.enums.status(fence.status),
          version: fence.version,
        },
      });
      if (runs !== 1) throw new Error("Run changed during erasure");
    }
    await this.prisma.idempotencyKey.deleteMany({
      where: { ...where, commandType: RUN_ERASURE_COMMAND },
    });
    return {
      stages,
      steps,
      logs,
      artifacts,
      annotations,
      outboxEvents,
      idempotencyKeys,
    };
  }

  async pruneOutbox(publishedOlderThan: Date, limit: number): Promise<number> {
    return pruneRows(
      this.prisma,
      this.databaseType,
      "outbox",
      publishedOlderThan,
      limit,
      this.retentionIndexes,
    );
  }

  async pruneIdempotencyKeys(olderThan: Date, limit: number): Promise<number> {
    const completed = await pruneRows(
      this.prisma,
      this.databaseType,
      "idempotencyKeys",
      olderThan,
      limit,
      this.retentionIndexes,
    );
    if (completed >= limit) return completed;
    // Registrations of writers that stopped refreshing them, such as a host
    // that crashed. A live one is in progress and is never pruned, and one
    // that only looks lapsed to a host whose clock runs ahead is left too:
    // this only needs to clear what has been abandoned for good.
    const abandoned = new Date(
      this.now().getTime() - ABANDONED_WRITER_LEASES * RUN_WRITE_LEASE_MS,
    );
    return (
      completed +
      (await pruneRows(
        this.prisma,
        this.databaseType,
        "runWriters",
        abandoned,
        limit - completed,
        this.retentionIndexes,
      ))
    );
  }

  ownsStepLedger(prisma: EnginePrismaClient): boolean {
    return this.prisma === prisma;
  }

  async listRunsForPurge(
    cutoff: Date,
    statuses: readonly PurgeableRunStatus[],
    limit: number,
    options?: { includeStageRecordIds?: boolean },
  ): Promise<PurgeableRun[]> {
    if (statuses.length === 0 || limit <= 0) return [];
    if (!Number.isSafeInteger(limit))
      throw new Error("Purge limit must be an integer");
    if (!this.rawOutboxQueries) {
      // A caller-owned transaction view may expose only model delegates.
      const rows = await this.prisma.workflowRun.findMany({
        where: this.purgeable(cutoff, statuses),
        orderBy: [{ completedAt: "asc" }, { updatedAt: "asc" }],
        take: limit,
        select: {
          id: true,
          workflowType: true,
          status: true,
          ...(options?.includeStageRecordIds === false
            ? {}
            : { stages: { select: { id: true } } }),
        },
      });
      return rows.map(({ id, workflowType, status, stages }: any) => ({
        id,
        workflowType,
        status,
        stageRecordIds: stages?.map((row: { id: string }) => row.id) ?? [],
      }));
    }
    const pg = this.databaseType === "postgresql";
    // One ordered seek per terminal status, then merge at most 3 * limit rows.
    // NULL completion times use the same effective date for filtering AND
    // ordering as deleteRun. The old two-column sort disagreed across dialects.
    const age = 'COALESCE("completedAt", "updatedAt")';
    const wanted = [...new Set(statuses)];
    const parts = wanted.map(
      (_, i) => `SELECT * FROM (
      SELECT "id", "workflowType", ${pg ? '"status"::text' : '"status"'} AS "status", ${age} AS finished
      FROM "workflow_runs" WHERE "status" IN ('COMPLETED', 'FAILED', 'CANCELLED')
        AND "status" = $${i + 3}${pg ? `::"${this.statusEnumName}"` : ""}
        AND ${age} <= ${pg ? utcTimestampParam(1) : "$1"}
      ORDER BY ${age}, "id" LIMIT $2
    ) AS candidates`,
    );
    const runs = await readOutboxSql<Omit<PurgeableRun, "stageRecordIds">>(
      this.prisma,
      this.databaseType,
      { id: "text", workflowType: "text", status: "text" },
      `SELECT "id", "workflowType", "status" FROM (${parts.join(" UNION ALL ")}) AS eligible
        ORDER BY finished, "id" LIMIT $2`,
      [pg ? cutoff.toISOString() : cutoff, limit, ...wanted],
    );
    const byId = new Map<string, PurgeableRun>(
      runs.map((run) => [run.id, { ...run, stageRecordIds: [] }]),
    );
    if (options?.includeStageRecordIds === false) return [...byId.values()];
    for (let offset = 0; offset < runs.length; offset += 400) {
      const stages = await this.prisma.workflowStage.findMany({
        where: {
          workflowRunId: {
            in: runs.slice(offset, offset + 400).map((run) => run.id),
          },
        },
        select: { id: true, workflowRunId: true },
      });
      for (const stage of stages)
        byId.get(stage.workflowRunId)?.stageRecordIds.push(stage.id);
    }
    return [...byId.values()];
  }

  async deleteRun(
    id: string,
    cutoff: Date,
    statuses: readonly PurgeableRunStatus[],
  ): Promise<boolean> {
    // deleteMany rather than delete: a missing row is a no-op, not P2025.
    // Stages, logs, artifacts, annotations and (via workflow_stages) the
    // workflow_steps ledger go with it through the schema's cascades.
    const { count } = await this.prisma.workflowRun.deleteMany({
      where: { id, ...this.purgeable(cutoff, statuses) },
    });
    return count > 0;
  }

  /** One statement decides, so a redrive commits either before it or not at all. */
  private purgeable(cutoff: Date, statuses: readonly PurgeableRunStatus[]) {
    return {
      status: { in: statuses.map((status) => this.enums.status(status)) },
      OR: [
        { completedAt: { lte: cutoff } },
        { completedAt: null, updatedAt: { lte: cutoff } },
      ],
    };
  }

  async getStuckRuns(
    stuckSince: Date,
    options?: { skipWaiting?: boolean },
  ): Promise<WorkflowRunRecord[]> {
    // Find RUNNING runs where both the run and ALL its stages
    // have not been updated since the threshold.
    const runs = await this.prisma.workflowRun.findMany({
      where: {
        status: this.enums.status("RUNNING"),
        updatedAt: { lte: stuckSince },
        // No stage updated after the threshold
        stages: {
          none: {
            updatedAt: { gt: stuckSince },
          },
        },
      },
      orderBy: { updatedAt: "asc" },
    });
    if (!options?.skipWaiting || runs.length < 2)
      return runs.map((run: any) => this.mapWorkflowRun(run));
    // Long sleeps repeatedly qualify as stuck. Batch the waiting check so
    // each sleeper avoids separate status, job and stage queries every tick.
    // Keep the handler's fresh check for every candidate we actually reap.
    const candidates: WorkflowRunRecord[] = [];
    for (let i = 0; i < runs.length; i += 400) {
      const chunk = runs.slice(i, i + 400);
      const stages = await this.prisma.workflowStage.findMany({
        where: {
          workflowRunId: { in: chunk.map((r: WorkflowRunRecord) => r.id) },
          OR: [
            { status: this.enums.status("PENDING") },
            {
              status: this.enums.status("SUSPENDED"),
              nextPollAt: { gt: stuckSince },
            },
          ],
        },
        select: { workflowRunId: true, status: true },
      });
      const waiting = new Set<string>();
      const pending = new Set<string>();
      for (const stage of stages)
        (stage.status === "PENDING" ? pending : waiting).add(
          stage.workflowRunId,
        );
      for (const run of chunk)
        if (!waiting.has(run.id) || pending.has(run.id))
          candidates.push(this.mapWorkflowRun(run));
    }
    return candidates;
  }

  async claimPendingRun(id: string): Promise<boolean> {
    // Atomic update: only succeeds if status is still PENDING
    // This prevents race conditions when multiple workers try to claim the same run
    const result = await this.prisma.workflowRun.updateMany({
      where: {
        id,
        status: this.enums.status("PENDING"),
      },
      data: {
        status: this.enums.status("RUNNING"),
        startedAt: new Date(),
        version: { increment: 1 },
      },
    });

    // updateMany returns { count: N } - if count is 0, another worker already claimed it
    return result.count > 0;
  }

  async claimNextPendingRun(options?: {
    now?: Date;
    serves?: readonly ServedDefinition[];
  }): Promise<WorkflowRunRecord | null> {
    // A schema without the column cannot be filtered on it; such a
    // database has no pinned runs either, so ignoring `serves` is exact.
    const serves = this.versioning.enabled ? options?.serves : undefined;
    if (this.databaseType === "sqlite") {
      return this.claimNextPendingRunOptimistic(0, serves);
    }
    // The tagged-template path cannot bind a variadic row-value IN list,
    // so a version-filtered claim on a client without $queryRawUnsafe
    // falls back to the optimistic loop rather than dropping the filter.
    if (serves !== undefined && !this.prisma.$queryRawUnsafe) {
      return this.claimNextPendingRunOptimistic(0, serves);
    }
    const [claimed] = await this.claimPendingRunsPostgres(
      options?.now ?? this.now(),
      serves,
    );
    return claimed ?? null;
  }

  async claimPendingRuns(
    limit: number,
    options: { now: Date; serves?: readonly ServedDefinition[] },
  ): Promise<WorkflowRunRecord[] | undefined> {
    if (
      this.databaseType !== "postgresql" ||
      !this.prisma.$queryRawUnsafe ||
      !this.isOutboxTransaction ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !hasBaseReads(this, PrismaWorkflowPersistence.prototype, [
        "claimNextPendingRun",
      ])
    )
      return undefined;
    return this.claimPendingRunsPostgres(
      options.now,
      this.versioning.enabled ? options.serves : undefined,
      limit,
    );
  }

  /**
   * Prisma `where` clause restricting a claim to the definitions a host
   * serves: a run pinned to a version in `serves`, or an unpinned run —
   * one created before the consumer migrated — of a workflow this host
   * *has*.
   *
   * The workflow-id restriction on the unpinned arm is the point. Left off,
   * the pre-migration population is claimable by every host in the fleet
   * including one whose registry has never heard of the workflow, and
   * `run.claimPending` then adopts it and marks it FAILED with
   * `WORKFLOW_NOT_FOUND` — destroying, at claim time, exactly the runs
   * versioning exists to protect. Deciding it here rather than after
   * adopting the row means the host never takes work it cannot do.
   *
   * `serves` empty means the registry enumerated no workflows: this host
   * serves nothing, and the honest predicate is "no row".
   */
  private servesFilter(
    serves: readonly ServedDefinition[],
  ): Record<string, unknown> {
    // `id IN ()` rather than `OR: []`: unambiguously "no row" on every
    // Prisma version, where an empty `OR` has changed meaning between them.
    if (serves.length === 0) return { id: { in: [] as string[] } };
    const workflowIds = [...new Set(serves.map((s) => s.workflowId))];
    return {
      OR: [
        { definitionVersion: null, workflowId: { in: workflowIds } },
        ...serves.map((s) => ({
          workflowId: s.workflowId,
          definitionVersion: s.version,
        })),
      ],
    };
  }

  /**
   * PostgreSQL implementation using FOR UPDATE SKIP LOCKED for zero-contention claiming.
   * This atomically:
   * 1. Finds the highest priority PENDING run (FIFO within same priority)
   * 2. Locks it exclusively (other workers skip locked rows)
   * 3. Updates it to RUNNING
   * 4. Returns the claimed run
   */
  private async claimPendingRunsPostgres(
    now: Date,
    serves?: readonly ServedDefinition[],
    limit = 1,
  ): Promise<WorkflowRunRecord[]> {
    // NOTE: deliberately calling `this.prisma.$queryRawUnsafe` /
    // `$queryRaw` directly below rather than destructuring into a local
    // first -- Prisma's runtime reads internal state off `this` inside its
    // own method bodies, so an unbound reference throws at call time.
    //
    // The enum type name is an identifier, which a tagged template cannot
    // bind, so the statement is built as text with positional parameters
    // for every value. Timestamps are bound as ISO strings from the
    // injected clock and converted with `AT TIME ZONE 'UTC'` -- never
    // `NOW()`, never a bare parameter and never a JS Date, which write
    // session-local time into the naive TIMESTAMP columns Prisma fills with
    // UTC (see utc-timestamps.ts).
    const pending = this.enums.status("PENDING");
    const running = this.enums.status("RUNNING");
    let results: any[];
    if (this.prisma.$queryRawUnsafe) {
      const enumType = `"${this.statusEnumName}"`;
      // $1 = PENDING, $2 = RUNNING, $3 = now; the served (workflowId,
      // version) pairs, if any, are bound from $4 onwards as row values.
      const extraParams: unknown[] = [];
      let servesClause = "";
      if (serves !== undefined) {
        if (serves.length === 0) {
          // The registry enumerated nothing: this host serves no workflow,
          // so it claims no run. Claiming the unpinned population here
          // (the pre-1.0 predicate) hands it runs it will immediately fail
          // with WORKFLOW_NOT_FOUND.
          servesClause = `AND false`;
        } else {
          const rows = serves.map((s) => {
            const base = 4 + extraParams.length;
            extraParams.push(s.workflowId, s.version);
            return `($${base}, $${base + 1})`;
          });
          const ids = [...new Set(serves.map((s) => s.workflowId))].map(
            (workflowId) => {
              extraParams.push(workflowId);
              return `$${3 + extraParams.length}`;
            },
          );
          // Two arms, and the second one's workflow-id restriction is the
          // point: an unpinned run (created before the consumer migrated)
          // is claimable by any host that *has* the workflow, but not by a
          // host whose registry has never heard of it — which would adopt
          // it and mark it FAILED with WORKFLOW_NOT_FOUND.
          servesClause = `AND (("workflowId", "definitionVersion") IN (${rows.join(
            ", ",
          )})
            OR ("definitionVersion" IS NULL AND "workflowId" IN (${ids.join(
              ", ",
            )})))`;
        }
      }
      const count = limit === 1 ? "1" : `$${4 + extraParams.length}`;
      if (limit !== 1) extraParams.push(limit);
      results = await rawFor(this.prisma, "workflow_runs").$queryRawUnsafe!<
        any[]
      >(
        `WITH claimed AS (
          SELECT id
          FROM "workflow_runs"
          WHERE status = $1::${enumType}
          ${servesClause}
          ORDER BY priority DESC, "createdAt" ASC
          LIMIT ${count}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "workflow_runs"
        SET status = $2::${enumType},
            "startedAt" = ${utcTimestampParam(3)},
            "updatedAt" = ${utcTimestampParam(3)},
            version = version + 1
        FROM claimed
        WHERE "workflow_runs".id = claimed.id
        RETURNING "workflow_runs".*`,
        pending,
        running,
        now.toISOString(),
        ...extraParams,
      );
    } else if (this.prisma.$queryRaw) {
      if (this.statusEnumName !== "Status") {
        throw new Error(
          "statusEnumName requires a Prisma client with $queryRawUnsafe (the Postgres claimNextPendingRun path)",
        );
      }
      const nowIso = now.toISOString();
      results = await rawFor(this.prisma, "workflow_runs").$queryRaw!<any[]>`
        WITH claimed AS (
          SELECT id
          FROM "workflow_runs"
          WHERE status = ${pending}::"Status"
          ORDER BY priority DESC, "createdAt" ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "workflow_runs"
        SET status = ${running}::"Status",
            "startedAt" = ${nowIso}::timestamptz AT TIME ZONE 'UTC',
            "updatedAt" = ${nowIso}::timestamptz AT TIME ZONE 'UTC',
            version = version + 1
        FROM claimed
        WHERE "workflow_runs".id = claimed.id
        RETURNING "workflow_runs".*
      `;
    } else {
      throw new Error(
        "Prisma client does not support $queryRawUnsafe or $queryRaw (required for the Postgres claimNextPendingRun path)",
      );
    }

    // UPDATE RETURNING can emit rows in heap order. Restore the claim
    // order before the kernel schedules their post-commit enqueues.
    return results
      .map((row) => this.mapWorkflowRun(row))
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );
  }

  /**
   * SQLite implementation using optimistic locking.
   * SQLite doesn't support FOR UPDATE SKIP LOCKED, so we use a two-step approach:
   * 1. Find a PENDING run
   * 2. Atomically update it (only succeeds if still PENDING)
   * 3. If another worker claimed it, retry
   */
  private async claimNextPendingRunOptimistic(
    attempt = 0,
    serves?: readonly ServedDefinition[],
  ): Promise<WorkflowRunRecord | null> {
    if (attempt >= MAX_CLAIM_ATTEMPTS) {
      return null;
    }

    // Step 1: Find the next PENDING run this host can serve
    const run = await this.prisma.workflowRun.findFirst({
      where: {
        status: this.enums.status("PENDING"),
        ...(serves !== undefined ? this.servesFilter(serves) : {}),
      },
      select: { id: true },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    });

    if (!run) {
      return null;
    }

    // Step 2: Atomically claim it (only succeeds if still PENDING)
    const claim = {
      where: {
        id: run.id,
        status: this.enums.status("PENDING"), // Optimistic lock
      },
      data: {
        status: this.enums.status("RUNNING"),
        startedAt: new Date(),
        updatedAt: new Date(),
        version: { increment: 1 },
      },
    };
    const runs = this.prisma.workflowRun;
    if (runs.updateManyAndReturn) {
      const [claimed] = await runs.updateManyAndReturn(claim);
      return claimed
        ? this.mapWorkflowRun(claimed)
        : this.claimNextPendingRunOptimistic(attempt + 1, serves);
    }
    const result = await runs.updateMany(claim);
    if (result.count === 0) {
      // Another worker claimed it, retry (bounded to avoid unbounded
      // recursion under heavy contention)
      return this.claimNextPendingRunOptimistic(attempt + 1, serves);
    }

    // Fetch the updated record
    const claimedRun = await this.prisma.workflowRun.findUnique({
      where: { id: run.id },
    });

    return claimedRun ? this.mapWorkflowRun(claimedRun) : null;
  }

  // ============================================================================
  // WorkflowDefinition Operations
  // ============================================================================

  async insertDefinitionIfAbsent(
    input: CreateDefinitionInput,
  ): Promise<WorkflowDefinitionRecord | null> {
    const model = this.prisma.workflowDefinition;
    if (!this.versioning.enabled || !model) return null;
    if (typeof this.prisma.$executeRaw !== "function") {
      throw new Error(
        "Prisma client does not support $executeRaw (required for the insertDefinitionIfAbsent path)",
      );
    }
    const snapshot = JSON.stringify(input.snapshot);
    try {
      // A caught unique violation aborts a PostgreSQL transaction. Insert
      // atomically, then read separately so READ COMMITTED sees the winner.
      if (this.databaseType === "sqlite") {
        // Prisma 8 raw binds require text; 6 and 7 keep their native Date
        // encoding so raw and model timestamps agree on each driver.
        const createdAt = new Date();
        const timestamp =
          this.prisma.$databaseType === "sqlite"
            ? createdAt.toISOString()
            : createdAt;
        await this.prisma.$executeRaw`
          INSERT INTO "workflow_definitions"
            ("workflowId", version, snapshot, "structureHash", "createdAt")
          VALUES (${input.workflowId}, ${input.version}, ${snapshot}, ${input.structureHash}, ${timestamp})
          ON CONFLICT ("workflowId", version) DO NOTHING
        `;
      } else {
        await this.prisma.$executeRaw`
          INSERT INTO "workflow_definitions"
            ("workflowId", version, snapshot, "structureHash")
          VALUES (${input.workflowId}, ${input.version}, ${snapshot}::jsonb, ${input.structureHash})
          ON CONFLICT ("workflowId", version) DO NOTHING
        `;
      }
      const row = await model.findUnique({
        where: {
          workflowId_version: {
            workflowId: input.workflowId,
            version: input.version,
          },
        },
      });
      if (!row) {
        throw new DefinitionRegistrationRetryableError(
          input.workflowId,
          input.version,
        );
      }
      return this.mapDefinition(row);
    } catch (error) {
      if (
        isSerializationFailure(error) ||
        (this.databaseType === "sqlite" && isSqliteBusy(error))
      ) {
        throw new DefinitionRegistrationRetryableError(
          input.workflowId,
          input.version,
          error,
        );
      }
      throw error;
    }
  }

  async getDefinition(
    workflowId: string,
    version: string,
  ): Promise<WorkflowDefinitionRecord | null> {
    const model = this.prisma.workflowDefinition;
    if (!this.versioning.enabled || !model) return null;
    const row = await model.findUnique({
      where: { workflowId_version: { workflowId, version } },
    });
    return row ? this.mapDefinition(row) : null;
  }

  async countRunsByDefinitionVersion(
    filter?: DefinitionVersionCountFilter,
  ): Promise<DefinitionVersionCount[]> {
    if (!this.versioning.enabled) return [];
    const groupBy = this.prisma.workflowRun.groupBy;
    if (typeof groupBy !== "function") {
      throw new Error(
        "countRunsByDefinitionVersion requires a Prisma client whose workflowRun delegate supports groupBy.",
      );
    }
    const where: Record<string, unknown> = {};
    if (filter?.workflowId) where.workflowId = filter.workflowId;
    if (filter?.definitionVersion !== undefined) {
      where.definitionVersion = filter.definitionVersion;
    }
    if (filter?.status && filter.status.length > 0) {
      where.status = { in: filter.status.map((v) => this.enums.status(v)) };
    }

    const grouped = await groupBy.call(this.prisma.workflowRun, {
      by: ["workflowId", "definitionVersion", "status"],
      where,
      _count: { _all: true },
      _min: { createdAt: true },
    });

    return (grouped as any[]).map((row) => ({
      workflowId: row.workflowId,
      definitionVersion: row.definitionVersion ?? null,
      status: row.status as Status,
      count: row._count?._all ?? 0,
      oldestCreatedAt: row._min?.createdAt ?? null,
    }));
  }

  /**
   * Active work for `engine.stats`. Each statement is planned from an index
   * that leads with the active column, so none reads a terminal row: on SQLite
   * in every statistics state (the active terms are marked rare with
   * `likelihood()`), on Postgres when the tables were never analysed or their
   * statistics are current. Postgres statistics taken while most rows were
   * active, then outgrown by terminal rows, make the runs, jobs and
   * unpublished-outbox counts read the whole table until the next ANALYZE
   * (see `stats-query-plans.test.ts`):
   *
   * - runs by status, oldest PENDING: `workflow_runs_status_createdAt_id_idx`
   *   (covering: status and createdAt);
   * - stages by status: `workflow_stages_status_nextPollAt_idx`;
   * - SUSPENDED stages that are due: `workflow_stages_status_nextPollAt_idx` for the
   *   `status` equality (SQLite, and Postgres without statistics), or
   *   `workflow_stages_nextPollAt_idx` for the range (Postgres once its
   *   statistics say few stages carry a deadline). Both stay bounded: the
   *   second reads only stages with a deadline, and a terminal stage keeps its
   *   deadline only until its job is settled;
   * - unpublished outbox events: `outbox_events_publishedAt_idx`, with the
   *   `dlqAt` and `occurredAt` terms read from those rows only (`LIVE_OUTBOX`);
   * - dead letters: `outbox_events_dlqAt_idx`, read from the first non-NULL
   *   entry, so only the dead letters' entries are visited. See
   *   `countDeadLettered` for how each database is made to plan it that way.
   */
  async getActiveWorkStats(now: Date): Promise<ActiveWorkStats> {
    const active = ACTIVE_STATUSES.map((status) => this.enums.status(status));
    const sqlite =
      this.databaseType === "sqlite" && this.rawOutboxQueries
        ? this.prisma
        : undefined;
    const [runs, stages, due, unpublished, deadLettered] = await Promise.all([
      countActiveByStatus(
        this.prisma.workflowRun,
        active,
        true,
        sqlite && { prisma: sqlite, table: "workflow_runs" },
      ),
      countActiveByStatus(
        this.prisma.workflowStage,
        active,
        false,
        sqlite && { prisma: sqlite, table: "workflow_stages" },
      ),
      sqlite
        ? dueStagesSqlite(sqlite, now)
        : this.prisma.workflowStage.aggregate({
            where: {
              status: this.enums.status("SUSPENDED"),
              nextPollAt: { lte: now },
            },
            _count: { _all: true },
            _min: { nextPollAt: true },
          }),
      sqlite
        ? liveOutboxSqlite(sqlite)
        : this.prisma.outboxEvent.aggregate({
            where: LIVE_OUTBOX,
            _count: { _all: true },
            _min: { occurredAt: true },
          }),
      this.countDeadLettered(),
    ]);

    return {
      runs,
      stages: {
        byStatus: stages.byStatus,
        suspendedDue: due._count?._all ?? 0,
        oldestSuspendedDueAt: due._min?.nextPollAt ?? null,
      },
      outbox: {
        unpublished: unpublished._count?._all ?? 0,
        oldestUnpublishedAt: unpublished._min?.occurredAt ?? null,
        deadLettered,
      },
    };
  }

  /**
   * Events with `dlqAt` set, from `outbox_events_dlqAt_idx` alone.
   *
   * SQLite: a bare `COUNT(*) ... WHERE dlqAt IS NOT NULL` is a range search of
   * the index from its first non-NULL entry on every SQLite the three Prisma
   * majors use. It is raw SQL because Prisma 6 and 7 wrap `count` in a
   * subselect (`SELECT COUNT(*) FROM (SELECT id ... LIMIT -1 OFFSET 0)`) that
   * SQLite plans as a table scan for this filter. Unlike a comparison with a
   * date it does not depend on how the file stores dates (integer
   * milliseconds written by Prisma 6, ISO text by Prisma 7), which decides
   * every `<`, `>` and `<=` on a date column.
   *
   * Postgres: `dlqAt IS NOT NULL` and `dlqAt > epoch` alone are estimated at
   * 99.5% and 33% of the table when it has no statistics (never analysed: a
   * fresh bulk load, autovacuum off or behind), which makes a sequential scan
   * the cheaper plan: measured with 500,000 published events, a parallel
   * sequential scan of the table, 247 ms. Ordering the select by `dlqAt` does
   * not change the choice (the sort is added to every plan alike). A lower
   * and an upper bound together are estimated at 0.5%, so the index is
   * chosen; with statistics the estimate is accurate and it is chosen too.
   * The bounds exclude a `dlqAt` before 1970 or after the year 9999, which
   * the engine never writes.
   */
  private async countDeadLettered(): Promise<number> {
    if (this.databaseType === "sqlite" && this.rawOutboxQueries) {
      const rows = await readOutboxSql<{ n: bigint | number }>(
        this.prisma,
        "sqlite",
        { n: "bigint" },
        `SELECT COUNT(*) AS n FROM "outbox_events" WHERE likelihood("dlqAt" IS NOT NULL, ${SQLITE_RARE})`,
        [],
      );
      return Number(rows[0]?.n ?? 0);
    }
    return this.prisma.outboxEvent.count({
      where: { dlqAt: { gte: DLQ_AT_LOWER_BOUND, lt: DLQ_AT_UPPER_BOUND } },
    });
  }

  private mapDefinition(row: any): WorkflowDefinitionRecord {
    return {
      workflowId: row.workflowId,
      version: row.version,
      createdAt: row.createdAt,
      snapshot: row.snapshot,
      structureHash: row.structureHash,
    };
  }

  // ============================================================================
  // WorkflowStage Operations
  // ============================================================================

  async insertPendingStages(
    stages: readonly CreateStageInput[],
    mode: "create" | "upsert",
  ): Promise<ReadonlySet<string>> {
    const runId = stages[0]?.workflowRunId;
    const ids = new Set(stages.map((stage) => stage.stageId));
    if (
      !this.isOutboxTransaction ||
      !runId ||
      ids.size !== stages.length ||
      !hasBaseReads(this, PrismaWorkflowPersistence.prototype, [
        "createStage",
        "upsertStage",
      ]) ||
      stages.some(
        (stage) => stage.workflowRunId !== runId || stage.status !== "PENDING",
      )
    )
      return new Set();
    const now = new Date();
    const model = this.prisma.workflowStage;
    const data = stages.map((stage) => ({
      ...stage,
      status: this.enums.status("PENDING"),
      attempt: stage.attempt ?? 0,
      startedAt: stage.startedAt ?? (mode === "upsert" ? now : undefined),
    }));
    if (mode === "upsert") {
      // A conflict must still bump the existing record's version and check
      // its actual status. Only skip the kernel upsert for returned IDs.
      if (
        this.databaseType === "postgresql" ||
        this.prisma.$databaseType === "sqlite"
      ) {
        if (!model.createManyAndReturn) return new Set();
        const inserted = await model.createManyAndReturn({
          data,
          skipDuplicates: true,
          select: { stageId: true },
        });
        return new Set(inserted.map((row) => row.stageId));
      }
      // Native SQLite lacks skipDuplicates. Updating the parent run has
      // already taken the writer lock, so the existence check is stable.
      for (let i = 0; i < stages.length; i += 400) {
        const existing = await model.findMany({
          where: {
            workflowRunId: runId,
            stageId: {
              in: stages.slice(i, i + 400).map((stage) => stage.stageId),
            },
          },
          select: { stageId: true },
        });
        for (const row of existing) ids.delete(row.stageId);
      }
    }
    if (ids.size)
      await model.createMany({
        data: data.filter((row) => ids.has(row.stageId)),
      });
    return ids;
  }

  async createStage(data: CreateStageInput): Promise<WorkflowStageRecord> {
    const stage = await this.prisma.workflowStage.create({
      data: {
        workflowRunId: data.workflowRunId,
        stageId: data.stageId,
        stageName: data.stageName,
        stageNumber: data.stageNumber,
        executionGroup: data.executionGroup,
        attempt: data.attempt ?? 0,
        status: data.status
          ? this.enums.status(data.status)
          : this.enums.status("PENDING"),
        startedAt: data.startedAt,
        config: data.config as unknown,
        inputData: data.inputData as unknown,
      },
    });
    return this.mapWorkflowStage(stage);
  }

  async upsertStage(data: UpsertStageInput): Promise<WorkflowStageRecord> {
    const stage = await this.prisma.workflowStage.upsert({
      where: {
        workflowRunId_stageId: {
          workflowRunId: data.workflowRunId,
          stageId: data.stageId,
        },
      },
      create: {
        workflowRunId: data.create.workflowRunId,
        stageId: data.create.stageId,
        stageName: data.create.stageName,
        stageNumber: data.create.stageNumber,
        executionGroup: data.create.executionGroup,
        attempt: data.create.attempt ?? 0,
        status: data.create.status
          ? this.enums.status(data.create.status)
          : this.enums.status("RUNNING"),
        startedAt: data.create.startedAt ?? new Date(),
        config: data.create.config as unknown,
        inputData: data.create.inputData as unknown,
      },
      update: {
        ...this.buildStageUpdateData(data.update),
        version: { increment: 1 },
      },
    });
    return this.mapWorkflowStage(stage);
  }

  async updateStage(id: string, data: UpdateStageInput): Promise<void> {
    const updateData = this.buildStageUpdateData(data);

    if (data.expectedVersion === undefined) {
      await this.prisma.workflowStage.update({
        select: { id: true },
        where: { id },
        data: { ...updateData, version: { increment: 1 } },
      });
      return;
    }

    const result = await this.prisma.workflowStage.updateMany({
      where: { id, version: data.expectedVersion },
      data: {
        ...updateData,
        version: { increment: 1 },
      },
    });

    if (result.count === 0) {
      const current = await this.prisma.workflowStage.findUnique({
        where: { id },
        select: { version: true },
      });
      throw new StaleVersionError(
        "WorkflowStage",
        id,
        data.expectedVersion,
        current?.version ?? -1,
      );
    }
  }

  async updateStageByRunAndStageId(
    workflowRunId: string,
    stageId: string,
    data: UpdateStageInput,
  ): Promise<void> {
    const updateData = this.buildStageUpdateData(data);

    if (data.expectedVersion === undefined) {
      await this.prisma.workflowStage.update({
        select: { id: true },
        where: {
          workflowRunId_stageId: { workflowRunId, stageId },
        },
        data: { ...updateData, version: { increment: 1 } },
      });
      return;
    }

    const result = await this.prisma.workflowStage.updateMany({
      where: {
        workflowRunId,
        stageId,
        version: data.expectedVersion,
      },
      data: {
        ...updateData,
        version: { increment: 1 },
      },
    });

    if (result.count === 0) {
      const current = await this.prisma.workflowStage.findFirst({
        where: { workflowRunId, stageId },
        select: { id: true, version: true },
      });
      throw new StaleVersionError(
        "WorkflowStage",
        current?.id ?? `${workflowRunId}/${stageId}`,
        data.expectedVersion,
        current?.version ?? -1,
      );
    }
  }

  private buildRunUpdateData(data: UpdateRunInput): Record<string, unknown> {
    return {
      status: data.status ? this.enums.status(data.status) : undefined,
      startedAt: data.startedAt,
      completedAt: data.completedAt,
      duration: data.duration,
      output: data.output as unknown,
      totalCost: data.totalCost,
      totalTokens: data.totalTokens,
      ...(this.versioning.enabled
        ? {
            definitionVersion: data.definitionVersion,
            redriveCount: data.redriveCount,
          }
        : {}),
    };
  }

  private buildStageUpdateData(
    data: UpdateStageInput,
  ): Record<string, unknown> {
    return {
      status: data.status ? this.enums.status(data.status) : undefined,
      startedAt: data.startedAt,
      completedAt: data.completedAt,
      duration: data.duration,
      outputData: data.outputData as unknown,
      config: data.config as unknown,
      suspendedState: data.suspendedState as unknown,
      resumeData: data.resumeData as unknown,
      nextPollAt: data.nextPollAt,
      pollInterval: data.pollInterval,
      maxWaitUntil: data.maxWaitUntil,
      metrics: data.metrics as unknown,
      embeddingInfo: data.embeddingInfo as unknown,
      errorMessage: data.errorMessage,
      attempt: data.attempt,
    };
  }

  async getStage(
    runId: string,
    stageId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findUnique({
      where: {
        workflowRunId_stageId: { workflowRunId: runId, stageId },
      },
    });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async getStageById(id: string): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findUnique({ where: { id } });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async getCompletedStageOutputs(
    runId: string,
  ): Promise<Pick<WorkflowStageRecord, "stageId" | "outputData">[]> {
    if (
      !hasBaseReads(this, PrismaWorkflowPersistence.prototype, [
        "getStagesByRun",
      ])
    ) {
      return this.getStagesByRun(runId, {
        status: "COMPLETED",
        orderBy: "asc",
      });
    }
    return this.prisma.workflowStage.findMany({
      where: { workflowRunId: runId, status: this.enums.status("COMPLETED") },
      select: { stageId: true, outputData: true },
      orderBy: [{ executionGroup: "asc" }, { stageNumber: "asc" }],
    });
  }

  async getStagesByRun(
    runId: string,
    options?: { status?: Status; orderBy?: "asc" | "desc" },
  ): Promise<WorkflowStageRecord[]> {
    const stages = await this.prisma.workflowStage.findMany({
      where: {
        workflowRunId: runId,
        ...(options?.status && { status: this.enums.status(options.status) }),
      },
      orderBy: [
        { executionGroup: options?.orderBy ?? "asc" },
        { stageNumber: options?.orderBy ?? "asc" },
      ],
    });
    return stages.map((s: Record<string, unknown>) => this.mapWorkflowStage(s));
  }

  async getSuspendedStages(
    beforeDate: Date,
    options?: {
      limit?: number;
      serves?: readonly ServedDefinition[];
      includeSettlements?: boolean;
    },
  ): Promise<WorkflowStageRecord[]> {
    // `serves` filters through the relation to `workflow_runs`, so it can
    // only be applied on a schema that has the column at all.
    const serves = this.versioning.enabled ? options?.serves : undefined;
    const stages = await this.prisma.workflowStage.findMany({
      where: {
        status: options?.includeSettlements
          ? {
              in: ["SUSPENDED", "COMPLETED", "FAILED"].map((status) =>
                this.enums.status(status as Status),
              ),
            }
          : this.enums.status("SUSPENDED"),
        nextPollAt: { lte: beforeDate },
        ...(serves !== undefined
          ? { workflowRun: this.servesFilter(serves) }
          : {}),
      },
      // Oldest deadline first, so the cap below takes the stages that have
      // been waiting longest rather than whatever the heap hands back.
      orderBy: [{ nextPollAt: "asc" }],
      ...(options?.limit !== undefined ? { take: options.limit } : {}),
    });
    return stages.map((s: Record<string, unknown>) => this.mapWorkflowStage(s));
  }

  async getFirstSuspendedStageReadyToResume(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findFirst({
      where: {
        workflowRunId: runId,
        status: this.enums.status("SUSPENDED"),
        nextPollAt: null, // Ready to resume (poll cleared by orchestrator)
      },
      // stageNumber tiebreak matches getStagesByRun/InMemoryWorkflowPersistence
      // so ties within an execution group resolve identically on both adapters.
      orderBy: [{ executionGroup: "asc" }, { stageNumber: "asc" }],
    });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async getFirstFailedStage(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findFirst({
      where: {
        workflowRunId: runId,
        status: this.enums.status("FAILED"),
      },
      // Ascending -- "first" means earliest in pipeline order (lowest
      // executionGroup/stageNumber), matching InMemoryWorkflowPersistence's
      // getStagesByRun(..., { status: "FAILED" })[0] (default ascending).
      orderBy: [{ executionGroup: "asc" }, { stageNumber: "asc" }],
    });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async getLastCompletedStage(
    runId: string,
  ): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findFirst({
      where: {
        workflowRunId: runId,
        status: this.enums.status("COMPLETED"),
      },
      // stageNumber tiebreak matches getStagesByRun/InMemoryWorkflowPersistence
      // so ties within an execution group resolve identically on both adapters.
      orderBy: [{ executionGroup: "desc" }, { stageNumber: "desc" }],
    });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async getLastCompletedStageBefore(
    runId: string,
    executionGroup: number,
  ): Promise<WorkflowStageRecord | null> {
    const stage = await this.prisma.workflowStage.findFirst({
      where: {
        workflowRunId: runId,
        status: this.enums.status("COMPLETED"),
        executionGroup: { lt: executionGroup },
      },
      // stageNumber tiebreak matches getStagesByRun/InMemoryWorkflowPersistence
      // so ties within an execution group resolve identically on both adapters.
      orderBy: [{ executionGroup: "desc" }, { stageNumber: "desc" }],
    });
    return stage ? this.mapWorkflowStage(stage) : null;
  }

  async deleteStage(id: string): Promise<void> {
    await this.prisma.workflowStage.delete({
      where: { id },
      select: { id: true },
    });
  }

  // ============================================================================
  // WorkflowLog Operations
  // ============================================================================

  async createLog(data: CreateLogInput): Promise<void> {
    await this.prisma.workflowLog.create({
      select: { id: true },
      data: {
        workflowRunId: data.workflowRunId,
        workflowStageId: data.workflowStageId,
        level: this.enums.logLevel(data.level),
        message: data.message,
        metadata: data.metadata as unknown,
      },
    });
  }

  // ============================================================================
  // WorkflowArtifact Operations
  // ============================================================================

  async saveArtifact(data: SaveArtifactInput): Promise<void> {
    await this.prisma.workflowArtifact.upsert({
      select: { id: true },
      where: {
        workflowRunId_key: {
          workflowRunId: data.workflowRunId,
          key: data.key,
        },
      },
      create: {
        workflowRunId: data.workflowRunId,
        workflowStageId: data.workflowStageId,
        key: data.key,
        type: this.enums.artifactType(data.type),
        data: data.data as unknown,
        size: data.size,
        metadata: data.metadata as unknown,
      },
      update: {
        data: data.data as unknown,
        size: data.size,
        metadata: data.metadata as unknown,
      },
    });
  }

  async loadArtifact(runId: string, key: string): Promise<unknown> {
    const artifact = await this.prisma.workflowArtifact.findUnique({
      select: { data: true },
      where: {
        workflowRunId_key: { workflowRunId: runId, key },
      },
    });
    return artifact?.data;
  }

  async hasArtifact(runId: string, key: string): Promise<boolean> {
    const artifact = await this.prisma.workflowArtifact.findUnique({
      where: {
        workflowRunId_key: { workflowRunId: runId, key },
      },
      select: { id: true },
    });
    return artifact !== null;
  }

  async deleteArtifact(runId: string, key: string): Promise<void> {
    await this.prisma.workflowArtifact.delete({
      select: { id: true },
      where: {
        workflowRunId_key: { workflowRunId: runId, key },
      },
    });
  }

  async listArtifacts(runId: string): Promise<WorkflowArtifactRecord[]> {
    const artifacts = await this.prisma.workflowArtifact.findMany({
      where: { workflowRunId: runId },
    });
    return artifacts.map((a: Record<string, unknown>) =>
      this.mapWorkflowArtifact(a),
    );
  }

  async getStageIdForArtifact(
    runId: string,
    stageId: string,
  ): Promise<string | null> {
    const stage = await this.prisma.workflowStage.findUnique({
      where: {
        workflowRunId_stageId: { workflowRunId: runId, stageId },
      },
      select: { id: true },
    });
    return stage?.id ?? null;
  }

  // ============================================================================
  // WorkflowAnnotation Operations
  // ============================================================================

  async appendAnnotations(inputs: CreateAnnotationInput[]): Promise<void> {
    if (inputs.length === 0) return;

    const rows = inputs.map((input) => ({
      workflowRunId: input.workflowRunId,
      workflowStageRecordId: input.workflowStageRecordId ?? null,
      attempt: input.attempt ?? 0,
      scope: input.scope,
      scopeId: input.scopeId ?? null,
      actorKind: input.actor?.kind ?? null,
      actorId: input.actor?.id ?? null,
      actorVersion: input.actor?.version ?? null,
      key: input.key,
      value: input.value as unknown,
      payload: (input.payload ?? null) as unknown,
      idempotencyKey: input.idempotencyKey ?? null,
    }));

    const hasIdempotencyKey = rows.some((r) => r.idempotencyKey !== null);

    // Fast path: no idempotency keys → no dedup needed (NULL values are
    // distinct under the unique constraint). Plain createMany works on
    // both Postgres and SQLite.
    if (!hasIdempotencyKey) {
      await this.prisma.workflowAnnotation.createMany({ data: rows });
      return;
    }

    // Slow path: at least one row has an idempotency key, so the unique
    // constraint on (workflowRunId, key, idempotencyKey) may trigger.
    if (
      this.databaseType === "postgresql" ||
      this.prisma.$databaseType === "sqlite"
    ) {
      // PostgreSQL and the Prisma 8 SQLite facade implement conflict-safe
      // bulk inserts. Native Prisma 6/7 SQLite lacks skipDuplicates.
      await this.prisma.workflowAnnotation.createMany({
        data: rows,
        skipDuplicates: true,
      });
      return;
    }

    // SQLite: per-row create + catch P2002. Unlike Postgres, SQLite
    // does not abort the surrounding transaction on a constraint
    // violation, so swallowing the JS error is safe here.
    for (const row of rows) {
      try {
        await this.prisma.workflowAnnotation.create({
          data: row,
          select: { id: true },
        });
      } catch (error: any) {
        if (isUniqueViolation(error)) continue;
        throw error;
      }
    }
  }

  async listAnnotations(
    workflowRunId: string,
    filters: AnnotationFilters = {},
  ): Promise<WorkflowAnnotationRecord[]> {
    const where: Record<string, unknown> = { workflowRunId };

    if (filters.key !== undefined) {
      where.key = filters.key;
    } else if (filters.keyPrefix !== undefined) {
      where.key = { startsWith: prefixCandidates(filters.keyPrefix) };
    }

    if (filters.scope !== undefined) where.scope = filters.scope;
    if (filters.scopeId !== undefined) where.scopeId = filters.scopeId;
    if (filters.actorId !== undefined) where.actorId = filters.actorId;
    if (filters.actorKind !== undefined) where.actorKind = filters.actorKind;
    if (filters.attempt !== undefined) where.attempt = filters.attempt;

    if (filters.since !== undefined || filters.until !== undefined) {
      const createdAt: Record<string, Date> = {};
      if (filters.since !== undefined) createdAt.gte = filters.since;
      if (filters.until !== undefined) createdAt.lte = filters.until;
      where.createdAt = createdAt;
    }

    if (filters.key === undefined && filters.keyPrefix !== undefined) {
      const values: unknown[] = [workflowRunId];
      let suffix = ' AND "workflowRunId" = $2';
      for (const field of [
        "scope",
        "scopeId",
        "actorId",
        "actorKind",
        "attempt",
      ] as const) {
        if (filters[field] === undefined) continue;
        values.push(filters[field]);
        suffix += ` AND "${field}" = $${values.length + 1}`;
      }
      for (const [date, operator] of [
        [filters.since, ">="],
        [filters.until, "<="],
      ] as const) {
        if (date === undefined) continue;
        values.push(this.databaseType === "sqlite" ? date : date.toISOString());
        const parameter = values.length + 1;
        suffix += ` AND "createdAt" ${operator} ${
          this.databaseType === "sqlite"
            ? `$${parameter}`
            : utcTimestampParam(parameter)
        }`;
      }
      values.push(filters.limit ?? 1000);
      suffix += ` ORDER BY "createdAt" ASC, "id" ASC LIMIT $${
        values.length + 1
      }`;
      const nativeSqlite =
        this.databaseType === "sqlite" && !this.prisma.$databaseType;
      const literal = literalPrefixQuery<any>(
        this.prisma,
        "workflow_annotations",
        "key",
        filters.keyPrefix,
        {
          databaseType: this.databaseType,
          suffix,
          values,
          ...(nativeSqlite
            ? {
                // Native SQLite raw reads need JSON scalars carried as text.
                select: [
                  "id",
                  "createdAt",
                  "workflowRunId",
                  "workflowStageRecordId",
                  "attempt",
                  "scope",
                  "scopeId",
                  "actorKind",
                  "actorId",
                  "actorVersion",
                  "key",
                  "value",
                  "payload",
                  "idempotencyKey",
                ]
                  .map((column) =>
                    ["value", "payload"].includes(column)
                      ? `CAST("${column}" AS TEXT) AS "${column}"`
                      : `"${column}"`,
                  )
                  .join(", "),
                jsonColumns: ["value", "payload"],
              }
            : {}),
        },
      );
      if (literal)
        return (await literal).map((record) =>
          this.mapWorkflowAnnotation(record),
        );
    }

    const records = await this.prisma.workflowAnnotation.findMany({
      where,
      // Secondary order by `id` keeps timeline deterministic when many
      // rows are inserted in the same transaction (same `createdAt`).
      // CUIDs are roughly chronological, so this preserves insert order.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      ...(filters.key === undefined && filters.keyPrefix !== undefined
        ? {}
        : { take: filters.limit ?? 1000 }),
    });
    return records
      .filter(
        (record: any) =>
          filters.key !== undefined ||
          filters.keyPrefix === undefined ||
          record.key.startsWith(filters.keyPrefix),
      )
      .slice(0, filters.limit ?? 1000)
      .map((r: any) => this.mapWorkflowAnnotation(r));
  }

  private mapWorkflowAnnotation(record: any): WorkflowAnnotationRecord {
    return {
      id: record.id,
      createdAt: record.createdAt,
      workflowRunId: record.workflowRunId,
      workflowStageRecordId: record.workflowStageRecordId ?? null,
      attempt: record.attempt ?? 0,
      scope: record.scope,
      scopeId: record.scopeId ?? null,
      actorKind: record.actorKind ?? null,
      actorId: record.actorId ?? null,
      actorVersion: record.actorVersion ?? null,
      key: record.key,
      value: record.value,
      payload: record.payload ?? null,
      idempotencyKey: record.idempotencyKey ?? null,
    };
  }

  // ============================================================================
  // Stage Output Convenience Methods
  // ============================================================================

  async saveStageOutput(
    runId: string,
    workflowType: string,
    stageId: string,
    output: unknown,
  ): Promise<string> {
    // Generate key with consistent pattern: workflow-v2/{type}/{runId}/{stageId}/output.json
    const key = `workflow-v2/${workflowType}/${runId}/${stageId}/output.json`;

    const json = JSON.stringify(output);
    const size = Buffer.byteLength(json, "utf8");

    // Get the workflowStage record ID for linking
    const workflowStageId = await this.getStageIdForArtifact(runId, stageId);

    await this.prisma.workflowArtifact.upsert({
      select: { id: true },
      where: {
        workflowRunId_key: { workflowRunId: runId, key },
      },
      update: {
        data: output as unknown,
        size,
        workflowStageId,
      },
      create: {
        workflowRunId: runId,
        workflowStageId,
        key,
        type: this.enums.artifactType("STAGE_OUTPUT"),
        data: output as unknown,
        size,
      },
    });

    return key;
  }

  // ============================================================================
  // Outbox Operations
  // ============================================================================

  get outboxDeliveryDeferred(): boolean {
    return this.isOutboxTransaction;
  }

  async appendOutboxEvents(events: CreateOutboxEventInput[]): Promise<void> {
    if (events.length === 0) return;

    // Group by workflowRunId to assign sequences per-run
    const byRun = new Map<string, CreateOutboxEventInput[]>();
    for (const event of events) {
      const list = byRun.get(event.workflowRunId) ?? [];
      list.push(event);
      byRun.set(event.workflowRunId, list);
    }

    const runIds = [...byRun.keys()].sort();
    if (this.databaseType === "postgresql" && this.isOutboxTransaction) {
      // Acquire reservations in the same order even if callers order their
      // input batches differently.
      const tails = await this.outboxTails(runIds);
      for (const runId of runIds) {
        await this.reserveOutboxSequence(
          runId,
          byRun.get(runId)!,
          tails.get(runId),
        );
      }
      return;
    }

    // A root without interactive transactions still inserts the entire batch
    // atomically. Retry the whole statement on sequence contention.
    for (let attempt = 0; ; attempt++) {
      const rows = [];
      const tails = await this.outboxTails(runIds);
      for (const runId of runIds) {
        rows.push(
          ...(await this.outboxRows(
            runId,
            byRun.get(runId)!,
            tails.get(runId),
          )),
        );
      }
      try {
        await this.prisma.outboxEvent.createMany({ data: rows });
        return;
      } catch (error) {
        if (!isUniqueViolation(error) || attempt >= MAX_CLAIM_ATTEMPTS)
          throw error;
      }
    }
  }

  /** One reverse index seek per run, in one trip per chunk. A grouped MAX
   * would walk all retained events for these runs. */
  private async outboxTails(runIds: string[]): Promise<Map<string, number>> {
    const tails = new Map<string, number>();
    if (runIds.length < 2 || !this.rawOutboxQueries) return tails;
    for (let i = 0; i < runIds.length; i += 400) {
      const chunk = runIds.slice(i, i + 400);
      const rows = await readOutboxSql<{ run: string; tail: number }>(
        this.prisma,
        this.databaseType,
        { run: "text", tail: "int" },
        `WITH requested(run) AS (VALUES ${chunk.map((_, j) => `($${j + 1})`).join(", ")})
          SELECT run, COALESCE((SELECT sequence FROM "outbox_events"
            WHERE "workflowRunId" = requested.run ORDER BY sequence DESC LIMIT 1), 0) AS tail
          FROM requested`,
        chunk,
      );
      for (const row of rows) tails.set(row.run, Number(row.tail));
    }
    return tails;
  }

  private async outboxRows(
    workflowRunId: string,
    runEvents: CreateOutboxEventInput[],
    tail?: number,
  ) {
    const last =
      tail !== undefined
        ? { sequence: tail }
        : await this.prisma.outboxEvent.findFirst({
            where: { workflowRunId },
            orderBy: { sequence: "desc" },
            select: { sequence: true },
          });
    let seq = last?.sequence ?? 0;

    return runEvents.map((event) => ({
      workflowRunId: event.workflowRunId,
      sequence: ++seq,
      eventType: event.eventType,
      payload: event.payload as any,
      causationId: event.causationId,
      occurredAt: event.occurredAt,
    }));
  }

  /** A conflicting reservation leaves the caller's transaction usable. */
  private async reserveOutboxSequence(
    runId: string,
    events: CreateOutboxEventInput[],
    tail?: number,
  ): Promise<void> {
    for (let attempt = 0; attempt <= MAX_CLAIM_ATTEMPTS; attempt++) {
      const rows = await this.outboxRows(
        runId,
        events,
        attempt === 0 ? tail : undefined,
      );
      const reserved = await this.prisma.outboxEvent.createMany({
        data: rows.slice(0, 1),
        skipDuplicates: true,
      });
      if (!reserved.count) continue;
      if (rows.length > 1) {
        await this.prisma.outboxEvent.createMany({ data: rows.slice(1) });
      }
      return;
    }
    throw new Error(`Could not reserve an outbox sequence for run ${runId}`);
  }

  async getUnpublishedOutboxEvents(limit?: number): Promise<OutboxRecord[]> {
    const effectiveLimit = limit ?? 100;
    if (this.rawOutboxQueries) {
      // The SQLite index provides the live range in run/sequence order.
      // On Postgres the equivalent sort expression keeps a small limit
      // from walking the unfiltered run/sequence index through history.
      const sql =
        this.databaseType === "sqlite"
          ? `SELECT * FROM "outbox_events" INDEXED BY outbox_events_live_run_sequence_idx
           WHERE "publishedAt" IS NULL AND "dlqAt" IS NULL
           ORDER BY "workflowRunId", sequence LIMIT $1`
          : `SELECT * FROM "outbox_events"
           WHERE "publishedAt" IS NULL AND ("dlqAt" IS NULL OR "publishedAt" IS NOT NULL)
           ORDER BY ("workflowRunId" || ''), sequence LIMIT $1`;
      const rows = await readOutboxSql<any>(
        this.prisma,
        this.databaseType,
        "outbox_events",
        sql,
        [effectiveLimit],
      ).catch((error: unknown) => {
        throw outboxSchemaError(error);
      });
      return rows.map((row) => this.mapOutboxEvent(row));
    }
    const records = await this.prisma.outboxEvent.findMany({
      where: LIVE_OUTBOX,
      orderBy: [{ workflowRunId: "asc" }, { sequence: "asc" }],
      take: effectiveLimit,
    });
    return records.map((r: any) => this.mapOutboxEvent(r));
  }

  async claimOutboxDelivery(
    limit: number,
    claim: string,
    now: Date,
    excludedRunIds: readonly string[],
    signal?: Pick<AbortSignal, "aborted">,
  ): Promise<OutboxRecord[]> {
    if (limit <= 0 || signal?.aborted) return [];
    // One statement reads the rotation cursor, walks the run heads from it
    // through the wrap, and claims. Bound each page independently of the
    // caller's flush budget.
    const page: OutboxClaimPage = {
      limit: Math.min(limit, 128),
      claim,
      deadline: `${now.toISOString()}~`,
      excluded: excludedRunIds,
    };
    const claimPage = async (prisma: PrismaClient) => {
      if (signal?.aborted) return [];
      if (!prisma.$queryRawUnsafe && !prisma.$queryRaw)
        throw new OutboxClaimUnsupportedError();
      // The SQLite claim is a write: with no live row, an idle flush takes no
      // write lock at all. Pinned: statistics taken on live rows plan a scan
      // through every published row.
      if (
        this.databaseType === "sqlite" &&
        !(
          await readOutboxSql<{ id: string }>(
            prisma,
            "sqlite",
            { id: "text" },
            `SELECT id FROM "outbox_events" INDEXED BY outbox_events_live_run_sequence_idx WHERE "publishedAt" IS NULL AND "dlqAt" IS NULL LIMIT 1`,
            [],
          )
        ).length
      )
        return [];
      const { sql, args } =
        this.databaseType === "sqlite"
          ? sqliteOutboxClaim(page)
          : postgresOutboxClaim(page);
      const rows = await readOutboxSql<any>(
        prisma,
        this.databaseType,
        "outbox_events",
        sql,
        args,
      );
      // Fixed-width ranks sort in walk order: runs in rotation order, a
      // run's events in sequence order.
      rows.sort((a, b) =>
        a.deliveryClaim < b.deliveryClaim
          ? -1
          : a.deliveryClaim > b.deliveryClaim
            ? 1
            : a.sequence - b.sequence,
      );
      return rows.map((row) => this.mapOutboxEvent(row));
    };
    const claimRows = (prisma: PrismaClient) =>
      claimPage(prisma).catch((error: unknown) => {
        throw outboxSchemaError(error);
      });
    if (
      this.databaseType === "postgresql" &&
      !this.skipTransactions &&
      this.prisma.$transaction
    ) {
      // The walk may take as long as the lease (claimDurationMs); Prisma's 5 s default stays the floor.
      const lease =
        Date.parse(claim.slice(0, claim.indexOf("|"))) - now.getTime();
      const rows = await this.prisma.$transaction(
        async (tx: PrismaClient) => {
          if (signal?.aborted) return [];
          // A wrapper whose transaction view cannot read raw: the same one
          // statement runs on the root, without the planner settings.
          if (!tx.$queryRawUnsafe && !tx.$queryRaw) return undefined;
          // Keep the ordered probes on the indexed ranges under stale
          // statistics, in one statement for the transaction. A sort of the
          // bounded result is still allowed. JIT is off so that the penalty
          // for a sort does not compile a small page.
          await readOutboxSql(
            tx,
            "postgresql",
            { planner: "text" },
            `SELECT concat(${[
              "enable_seqscan",
              "enable_bitmapscan",
              "enable_sort",
              "enable_incremental_sort",
              "jit",
            ]
              .map((name) => `set_config('${name}', 'off', true)`)
              .join(", ")}) AS planner`,
            [],
          );
          return claimRows(tx);
        },
        {
          isolationLevel: "ReadCommitted",
          timeout: Number.isNaN(lease)
            ? 5_000
            : Math.min(2_147_483_647, Math.max(5_000, lease)),
        },
      );
      if (rows) return rows;
    }
    return claimRows(this.prisma);
  }

  async isOutboxDeliveryClaimActive(
    id: string,
    claim: string,
    now: Date,
  ): Promise<boolean> {
    if (claim.slice(0, 24) <= now.toISOString()) return false;
    const row = await this.prisma.outboxEvent.findUnique({
      where: { id },
      select: { deliveryClaim: true, publishedAt: true, dlqAt: true },
    });
    return Boolean(
      row &&
        row.publishedAt === null &&
        row.dlqAt === null &&
        ownsOutboxClaim(row.deliveryClaim, claim),
    );
  }

  /** One write for the accepted events of a page that this claim still owns. */
  async completeOutboxDeliveries(
    ids: readonly string[],
    claim: string,
    now: Date,
  ): Promise<number> {
    if (!ids.length) return 0;
    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: [...ids] },
        // As in outboxOwnerFilter: the false disjunct keeps the primary key
        // lookup under stale estimates for the live ranges.
        OR: [
          {
            deliveryClaim: { endsWith: `|${claim}` },
            publishedAt: null,
            dlqAt: null,
          },
          { id: { notIn: [...ids] } },
        ],
      },
      data: { publishedAt: now },
    });
    return result.count;
  }

  async completeOutboxDelivery(
    id: string,
    claim: string,
    now: Date,
  ): Promise<boolean> {
    const row = await this.prisma.outboxEvent.findUnique({
      where: { id },
      select: { deliveryClaim: true },
    });
    if (!row || !ownsOutboxClaim(row.deliveryClaim, claim)) return false;
    const result = await this.prisma.outboxEvent.updateMany({
      where: outboxOwnerFilter(id, row.deliveryClaim),
      data: { publishedAt: now },
    });
    return result.count > 0;
  }

  async failOutboxDelivery(
    id: string,
    claim: string,
    maxRetries: number,
    now: Date,
  ): Promise<"retry" | "dead-lettered" | "lost"> {
    const row = await this.prisma.outboxEvent.findUnique({
      where: { id },
      select: { retryCount: true, deliveryClaim: true, workflowRunId: true },
    });
    if (!row || !ownsOutboxClaim(row.deliveryClaim, claim)) return "lost";
    const dead = row.retryCount + 1 >= maxRetries;
    const released = releasedOutboxClaim(row.deliveryClaim);
    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        ...outboxOwnerFilter(id, row.deliveryClaim),
        retryCount: row.retryCount,
      },
      data: {
        retryCount: { increment: 1 },
        deliveryClaim: released,
        ...(dead ? { dlqAt: now } : {}),
      },
    });
    if (!result.count) return "lost";
    // The same claim holds the run's later events of this page; release them
    // for the next flush without counting a failure. Runs ranked alike (at
    // the rank ceiling) share the stored claim, so the run scopes it; the
    // pair is the bounded index outbox_events_delivery_cursor_idx whatever
    // the statistics. Published rows of the batch keep their rank.
    await this.prisma.outboxEvent.updateMany({
      where: {
        deliveryClaim: row.deliveryClaim,
        workflowRunId: row.workflowRunId,
      },
      data: { deliveryClaim: released },
    });
    return dead ? "dead-lettered" : "retry";
  }

  async markOutboxEventsPublished(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.outboxEvent.updateMany({
      where: { id: { in: ids } },
      data: { publishedAt: new Date() },
    });
  }

  // ============================================================================
  // Outbox DLQ Operations
  // ============================================================================

  async incrementOutboxRetryCount(id: string): Promise<number> {
    const record = await this.prisma.outboxEvent.update({
      where: { id },
      data: { retryCount: { increment: 1 } },
      select: { retryCount: true },
    });
    return record.retryCount;
  }

  /** Move a row to the DLQ and clear any legacy stamp and delivery claim. */
  async moveOutboxEventToDLQ(id: string): Promise<void> {
    await this.prisma.outboxEvent.update({
      select: { id: true },
      where: { id },
      data: { dlqAt: new Date(), publishedAt: null, deliveryClaim: null },
    });
  }

  async replayDLQEvents(maxEvents: number): Promise<number> {
    const dlqEvents = await this.prisma.outboxEvent.findMany({
      where: { dlqAt: { not: null } },
      take: maxEvents,
      select: { id: true },
    });

    if (dlqEvents.length === 0) return 0;

    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: dlqEvents.map((e: any) => e.id) },
        dlqAt: { not: null },
      },
      // Also clears a publication stamp left by older versions. The
      // dead-letter write already revoked the lease and kept its rank.
      data: {
        dlqAt: null,
        retryCount: 0,
        publishedAt: null,
      },
    });
    return result.count;
  }

  // ============================================================================
  // Idempotency Operations
  // ============================================================================

  async acquireIdempotencyKey(
    key: string,
    commandType: string,
    options?: {
      now?: Date;
      staleInProgressAfterMs?: number;
      /** Atomically reacquire an obsolete cached result if this returns false. */
      canReplay?: (result: unknown) => boolean;
      workflowRunId?: string;
    },
  ): ReturnType<WorkflowPersistence["acquireIdempotencyKey"]> {
    const row = {
      key,
      commandType,
      ...(options?.workflowRunId !== undefined
        ? { workflowRunId: options.workflowRunId }
        : {}),
      result: IDEMPOTENCY_IN_PROGRESS_MARKER as any,
      // Explicit rather than relying on the schema's `@default(now())`
      // so a caller-supplied `options.now` (e.g. a FakeClock in tests,
      // or a kernel using an injected Clock) is authoritative for the
      // staleness math below, not the DB's wall-clock time.
      createdAt: options?.now ?? new Date(),
    };
    if (this.databaseType === "postgresql") {
      // ON CONFLICT DO NOTHING: a caught unique violation would abort a
      // consumer's enclosing transaction (25P02) on every replayed dispatch.
      const { count } = await this.prisma.idempotencyKey.createMany({
        data: [row],
        skipDuplicates: true,
      });
      if (count > 0) return { status: "acquired" };
    } else {
      try {
        await this.prisma.idempotencyKey.create({
          data: row,
          select: { id: true },
        });
        return { status: "acquired" };
      } catch (error: any) {
        if (!isUniqueViolation(error)) {
          throw error;
        }
      }
    }

    const existing = await this.prisma.idempotencyKey.findUnique({
      where: { key_commandType: { key, commandType } },
      select: { id: true, result: true, createdAt: true },
    });

    if (!existing) {
      // Raced with a concurrent release between our failed create and
      // this read -- treat as still in progress; the caller can retry.
      return { status: "in_progress" };
    }

    if (!isInProgressResult(existing.result)) {
      if (options?.canReplay?.(existing.result) !== false) {
        return { status: "replay", result: existing.result };
      }
      // Older builds cached version refusals. Only replace that exact
      // result, never a concurrent winner's acquisition or completion.
      const reclaimed = await this.prisma.idempotencyKey.updateMany({
        where: {
          id: existing.id,
          createdAt: existing.createdAt,
          result: { equals: existing.result },
        },
        data: { createdAt: row.createdAt, result: row.result },
      });
      return reclaimed.count > 0
        ? { status: "acquired" }
        : { status: "in_progress" };
    }

    // The key is stuck `in_progress` (e.g. a previous dispatcher crashed
    // between committing its transaction and calling
    // `completeIdempotencyKey`). Reclaim it if it's older than the
    // configured threshold. The update is gated on `id` + the exact
    // `createdAt` + `result` we just read, so if another dispatcher wins
    // the race (reclaims or completes it first) this update matches zero
    // rows and we fall back to re-reading the row.
    const staleAfterMs = options?.staleInProgressAfterMs;
    if (staleAfterMs !== undefined) {
      const now = options?.now ?? new Date();
      const ageMs = now.getTime() - existing.createdAt.getTime();
      if (ageMs >= staleAfterMs) {
        const reclaimed = await this.prisma.idempotencyKey.updateMany({
          where: {
            id: existing.id,
            createdAt: existing.createdAt,
            result: { equals: IDEMPOTENCY_IN_PROGRESS_MARKER as any },
          },
          data: {
            createdAt: now,
            ...(options?.workflowRunId !== undefined
              ? { workflowRunId: options.workflowRunId }
              : {}),
            result: IDEMPOTENCY_IN_PROGRESS_MARKER as any,
          },
        });

        if (reclaimed.count > 0) {
          return { status: "acquired" };
        }

        const after = await this.prisma.idempotencyKey.findUnique({
          where: { key_commandType: { key, commandType } },
          select: { result: true },
        });

        if (!after || isInProgressResult(after.result)) {
          return { status: "in_progress" };
        }

        return { status: "replay", result: after.result };
      }
    }

    return { status: "in_progress" };
  }

  async completeIdempotencyKey(
    key: string,
    commandType: string,
    result: unknown,
    workflowRunId: string | null,
    acquiredAt?: Date,
  ): Promise<void> {
    // updateMany: a key erased with its run (`run.purge`) is not recreated,
    // and with `acquiredAt` another command's acquisition since is kept.
    await this.prisma.idempotencyKey.updateMany({
      where: {
        key,
        commandType,
        ...(acquiredAt && {
          createdAt: acquiredAt,
          result: { equals: IDEMPOTENCY_IN_PROGRESS_MARKER as any },
        }),
      },
      data: { result: result as any, workflowRunId },
    });
  }

  async releaseIdempotencyKey(
    key: string,
    commandType: string,
    acquiredAt?: Date,
  ): Promise<void> {
    await this.prisma.idempotencyKey.deleteMany({
      where: {
        key,
        commandType,
        ...(acquiredAt && {
          createdAt: acquiredAt,
          result: { equals: IDEMPOTENCY_IN_PROGRESS_MARKER as any },
        }),
      },
    });
  }

  async releaseSignalWakeKeys(keys: readonly string[]): Promise<void> {
    const commandType = SIGNAL_WAKE;
    if (
      !hasBaseReads(this, PrismaWorkflowPersistence.prototype, [
        "releaseIdempotencyKey",
      ])
    ) {
      for (const key of keys)
        await this.releaseIdempotencyKey(key, commandType);
      return;
    }
    for (let i = 0; i < keys.length; i += 400) {
      await this.prisma.idempotencyKey.deleteMany({
        where: { commandType, key: { in: keys.slice(i, i + 400) } },
      });
    }
  }

  // ============================================================================
  // Type Mappers
  // ============================================================================

  private mapWorkflowRun(run: any): WorkflowRunRecord {
    return {
      id: run.id,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      workflowType: run.workflowType,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      duration: run.duration,
      input: run.input,
      output: run.output,
      config: run.config,
      totalCost: run.totalCost,
      totalTokens: run.totalTokens,
      priority: run.priority,
      metadata: run.metadata ?? null,
      tenantId: run.tenantId ?? null,
      labels: run.labels ?? null,
      version: run.version ?? 0,
      definitionVersion: run.definitionVersion ?? null,
      redriveCount: run.redriveCount ?? 0,
    };
  }

  private mapWorkflowStage(stage: any): WorkflowStageRecord {
    return {
      id: stage.id,
      createdAt: stage.createdAt,
      updatedAt: stage.updatedAt,
      workflowRunId: stage.workflowRunId,
      stageId: stage.stageId,
      stageName: stage.stageName,
      stageNumber: stage.stageNumber,
      executionGroup: stage.executionGroup,
      attempt: stage.attempt ?? 0,
      status: stage.status,
      startedAt: stage.startedAt,
      completedAt: stage.completedAt,
      duration: stage.duration,
      inputData: stage.inputData,
      outputData: stage.outputData,
      config: stage.config,
      suspendedState: stage.suspendedState,
      resumeData: stage.resumeData,
      nextPollAt: stage.nextPollAt,
      pollInterval: stage.pollInterval,
      maxWaitUntil: stage.maxWaitUntil,
      metrics: stage.metrics,
      embeddingInfo: stage.embeddingInfo,
      errorMessage: stage.errorMessage,
      version: stage.version ?? 0,
    };
  }

  private mapOutboxEvent(record: any): OutboxRecord {
    return {
      id: record.id,
      workflowRunId: record.workflowRunId,
      sequence: record.sequence,
      eventType: record.eventType,
      payload: record.payload,
      causationId: record.causationId,
      occurredAt: record.occurredAt,
      publishedAt: record.publishedAt,
      retryCount: record.retryCount,
      dlqAt: record.dlqAt,
    };
  }

  private mapWorkflowArtifact(artifact: any): WorkflowArtifactRecord {
    return {
      id: artifact.id,
      createdAt: artifact.createdAt,
      updatedAt: artifact.updatedAt,
      workflowRunId: artifact.workflowRunId,
      workflowStageId: artifact.workflowStageId,
      key: artifact.key,
      type: artifact.type,
      data: artifact.data,
      size: artifact.size,
      metadata: artifact.metadata,
    };
  }
}

// Every method but these synchronous ones checks a SQLite file's date storage
// first (see the module); an instance that is not SQLite runs them as before.
// A new synchronous helper must be added here, a new method needs nothing.
guardSqliteAdapter(PrismaWorkflowPersistence.prototype, [
  "buildRunUpdateData",
  "buildStageUpdateData",
  "mapDefinition",
  "mapOutboxEvent",
  "mapWorkflowAnnotation",
  "mapWorkflowArtifact",
  "mapWorkflowRun",
  "mapWorkflowStage",
  "purgeable",
  "ownsStepLedger",
  "servesFilter",
  "supportsDefinitionVersioning",
]);

/**
 * Factory function to create PrismaWorkflowPersistence
 */
export function createPrismaWorkflowPersistence(
  prisma: PrismaClient,
  options?: PrismaWorkflowPersistenceOptions,
): PrismaWorkflowPersistence {
  return new PrismaWorkflowPersistence(prisma, options);
}
