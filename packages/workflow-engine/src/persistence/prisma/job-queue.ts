import {
  isNativeTransaction,
  withTransactionWriteGuard,
} from "./transaction-writes.js";
/**
 * PrismaJobQueue - Prisma implementation of JobQueue
 *
 * Provides atomic job queue operations using PostgreSQL
 * with FOR UPDATE SKIP LOCKED for safe concurrent access.
 *
 * This is migrated from the original services/job-queue.server.ts
 */

import { type JobRetryBackoff, retryBackoffMs } from "../../core/job-runtime";
import type { Persistence } from "../../kernel/ports";
import { createLogger, isTraceTextEnabled } from "../../utils/logger";
import {
  ACTIVE_STATUSES,
  type DequeueOptions,
  type DequeueResult,
  type EnqueueJobInput,
  type JobAckFence,
  type JobAckOutcome,
  type JobQueue,
  type JobQueueFairness,
  type JobQueueStats,
  type JobReadOptions,
  type JobRecord,
  LEASE_ABSOLUTE_CAP,
  LEASE_HEARTBEAT_LOST,
  type ServedDefinition,
  type WorkflowJobLimit,
} from "../interface";
import { countActiveByStatus } from "./active-stats";
import { createEnumHelper, type PrismaEnumHelper } from "./enum-compat";
import type { DatabaseType } from "./persistence";
import {
  type EnginePrismaClient,
  type RawColumns,
  rawFor,
  readPrismaSql,
  validateDatabaseType,
} from "./prisma-client-type";
import {
  armSqliteAdapter,
  guardSqliteAdapter,
  shareSqliteGuard,
} from "./sqlite-date-guard.js";
import { hasBaseReads, sqliteTransactionReads } from "./transaction-reads";

const logger = createLogger("JobQueue");
const WORKFLOW_CLAIM_INDEX = "job_queue_status_workflow_priority_idx";
const absoluteCapReason = `${LEASE_ABSOLUTE_CAP}: exceeded its absolute lease deadline; failed as a runaway`;

/**
 * Bounds retry loops for optimistic-lock dequeue paths so heavy contention
 * degrades to "try again later" instead of unbounded recursion.
 */
const MAX_DEQUEUE_ATTEMPTS = 10;
// Hosts sharing a client claim one at a time. Concurrent claims all read the
// same head job, and every loser spends a write transaction on a failed update.
const sqliteClaims = new WeakMap<object, Promise<DequeueResult | null>>();

// Keep each delete below SQLite's expression-depth and bind limits even
// when every job belongs to a different run. The deletes and all insert
// chunks still share the same transaction.
const DELETE_BATCH_SIZE = 400;

// Structural client type -- see prisma-client-type.ts.
type PrismaClient = EnginePrismaClient;

/**
 * Row shape returned by the raw dequeue claim UPDATE statement.
 */
type DequeuedJobRow = {
  id: string;
  workflowRunId: string;
  stageId: string;
  priority: number;
  attempt: number;
  maxAttempts: number;
  retryPolicy: JobRetryBackoff | null;
  leaseTimeoutMs: number | null;
  payload: unknown;
  startedAt: Date;
};

/** The columns of `DequeuedJobRow`, for clients that need raw reads declared. */
const DEQUEUED_JOB_COLUMNS: RawColumns = {
  id: "text",
  workflowRunId: "text",
  stageId: "text",
  priority: "int",
  attempt: "int",
  maxAttempts: "int",
  retryPolicy: "json",
  leaseTimeoutMs: "int",
  payload: "json",
  startedAt: "timestamp",
};

/** Seek to each pending workflow's key, then drop saturated workflows before reading any heads. */
function workflowBuckets(bucket: string, from: string): string {
  return `, pending_workflows(bucket) AS (
    SELECT (
      SELECT ${bucket} FROM ${from}
      WHERE j.status = 'PENDING'
      ORDER BY 1 LIMIT 1
    )
    UNION ALL
    SELECT (
      SELECT ${bucket} FROM ${from}
      WHERE j.status = 'PENDING' AND ${bucket} > w.bucket
      ORDER BY 1 LIMIT 1
    )
    FROM pending_workflows w WHERE w.bucket IS NOT NULL
  ), eligible AS MATERIALIZED (
    SELECT w.bucket FROM pending_workflows w
    WHERE w.bucket IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM saturated s WHERE ':' || s.wf = w.bucket
    )
  )`;
}

/**
 * Splits a dotted payload path into the segments Postgres's `#>>` operator
 * takes as a `text[]`. Bound as a parameter, never interpolated, so a path
 * from configuration cannot reach the statement as SQL.
 */
function requireGroupLimit(maxConcurrentPerGroup: number): number {
  if (!Number.isInteger(maxConcurrentPerGroup) || maxConcurrentPerGroup < 1) {
    throw new Error(
      `JobQueueFairness.maxConcurrentPerGroup must be an integer of at least 1, got ${maxConcurrentPerGroup}`,
    );
  }
  return maxConcurrentPerGroup;
}

function splitGroupPath(groupBy: string): string[] {
  const segments = groupBy.split(".").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error(
      `JobQueueFairness.groupBy must name at least one payload field, got ${JSON.stringify(groupBy)}`,
    );
  }
  return segments;
}

export interface PrismaJobQueueOptions {
  /**
   * Unique worker identifier. Defaults to auto-generated ID.
   */
  workerId?: string;
  /**
   * Database type. Defaults to "postgresql".
   * Set to "sqlite" when using SQLite (uses optimistic locking instead of FOR UPDATE SKIP LOCKED).
   */
  databaseType?: DatabaseType;
  /**
   * Clock for dead-job acknowledgements and host-side absolute timeout sweeps.
   * Defaults to `() => new Date()`. PostgreSQL stamps leases with its database
   * clock. SQLite claims, heartbeats and stale-lease checks use system time.
   */
  now?: () => Date;
  /**
   * Per-group fairness for the dequeue. Omit (the default) and the claim
   * statement takes the first eligible priority-index row without
   * per-group accounting. See `JobQueueFairness`; PostgreSQL
   * only.
   */
  fairness?: JobQueueFairness;
}

export class PrismaJobQueue implements JobQueue {
  private workerId: string;
  /**
   * Whether `workerId` came from the caller. A generated id is a
   * placeholder the host is allowed to replace through `adoptWorkerId`;
   * one the caller chose is not.
   */
  private readonly workerIdWasConfigured: boolean;
  private prisma: PrismaClient;
  private enums: PrismaEnumHelper;
  private databaseType: DatabaseType;
  /** A Prisma 6/7 SQLite transaction client: a batch on it would wait for its own transaction. */
  private readonly inSqliteTransaction: boolean;
  private readonly fairnessPath: string[] | null;
  private readonly fairnessLimit: number;
  private workflowClaimIndex?: Promise<boolean>;

  /**
   * The dotted `groupBy` path this queue's fairness cap reads, or `null` when
   * fairness is off. Read by `createSpillingJobTransport` so a spilled payload
   * still carries its group key.
   */
  readonly fairnessGroupBy: string | null;

  private readonly now: () => Date;

  constructor(prisma: PrismaClient, options: PrismaJobQueueOptions = {}) {
    this.prisma = withTransactionWriteGuard(
      prisma,
      options.databaseType ?? "postgresql",
    );
    this.workerIdWasConfigured = Boolean(options.workerId);
    this.workerId = options.workerId || `worker-${process.pid}-${Date.now()}`;
    this.enums = createEnumHelper(prisma);
    this.databaseType = options.databaseType ?? "postgresql";
    validateDatabaseType(prisma, this.databaseType);
    if (this.databaseType === "sqlite") armSqliteAdapter(this, prisma);
    this.inSqliteTransaction =
      this.databaseType === "sqlite" && isNativeTransaction(prisma);
    this.now = options.now ?? (() => new Date());
    this.fairnessGroupBy = options.fairness
      ? (options.fairness.groupBy ?? "_groupKey")
      : null;
    this.fairnessPath = options.fairness
      ? splitGroupPath(options.fairness.groupBy ?? "_groupKey")
      : null;
    this.fairnessLimit = options.fairness
      ? requireGroupLimit(options.fairness.maxConcurrentPerGroup)
      : 0;
    if (this.fairnessPath && this.databaseType === "sqlite") {
      throw new Error(
        "JobQueueFairness is only implemented on the PostgreSQL dequeue path",
      );
    }
  }

  /** The `create` args for one enqueued job. */
  private enqueueData(job: EnqueueJobInput) {
    return {
      workflowRunId: job.workflowRunId,
      workflowId: job.workflowId,
      stageId: job.stageId,
      priority: job.priority ?? 5,
      payload: {
        ...job.payload,
        _workflowId: job.workflowId,
        ...(job.groupKey !== undefined ? { _groupKey: job.groupKey } : {}),
        // Only when the run is pinned: an unpinned job's payload is then
        // byte-identical to what every earlier release wrote.
        ...(job.definitionVersion != null
          ? { _definitionVersion: job.definitionVersion }
          : {}),
      } as unknown,
      status: this.enums.status("PENDING"),
      nextPollAt: job.scheduledFor ?? null,
      ...(job.maxAttempts !== undefined
        ? { maxAttempts: job.maxAttempts }
        : {}),
      ...(job.retryPolicy !== undefined
        ? { retryPolicy: job.retryPolicy }
        : {}),
      ...(job.leaseTimeoutMs !== undefined
        ? { leaseTimeoutMs: job.leaseTimeoutMs }
        : {}),
      ...(job.absoluteTimeoutMs !== undefined
        ? { absoluteTimeoutMs: job.absoluteTimeoutMs }
        : {}),
    };
  }

  /**
   * `deleteMany` filter matching every existing row for the
   * `(workflowRunId, stageId)` pairs being enqueued. Delete-then-insert
   * (rather than a Prisma `upsert` on a compound unique) is what makes
   * the enqueue idempotent on *any* schema: a consumer whose `job_queue`
   * predates the `@@unique([workflowRunId, stageId])` this package's
   * reference schema now declares has no `workflowRunId_stageId`
   * selector for `upsert` to target, and may already carry duplicate
   * rows for a stage — which this collapses to exactly one. The new row
   * gets a new `id`; nothing outside an in-flight host holds a job id.
   */
  private enqueueDeleteFilter(jobs: EnqueueJobInput[]) {
    const runs = new Map<string, string[]>();
    for (const { workflowRunId, stageId } of jobs) {
      const stages = runs.get(workflowRunId);
      if (stages) stages.push(stageId);
      else runs.set(workflowRunId, [stageId]);
    }
    const pairs = Array.from(runs, ([workflowRunId, stages]) => ({
      workflowRunId,
      stageId: { in: stages },
    }));
    return { where: pairs.length === 1 ? pairs[0] : { OR: pairs } };
  }

  /**
   * Take the host's worker id unless this queue was constructed with one
   * of its own; returns the id it will stamp on `job_queue.workerId`.
   */
  adoptWorkerId(workerId: string): string {
    if (!this.workerIdWasConfigured) this.workerId = workerId;
    return this.workerId;
  }

  /** The id this queue stamps on the jobs it claims. */
  getWorkerId(): string {
    return this.workerId;
  }

  /**
   * Add a job to the queue, replacing any row already queued for the same
   * `(workflowRunId, stageId)` — see the `JobQueue.enqueueParallel`
   * contract.
   */
  async enqueue(options: EnqueueJobInput): Promise<string> {
    const [id] = await this.enqueueParallel([options]);
    return id!;
  }

  /**
   * Enqueue multiple stages in parallel (same execution group).
   *
   * Idempotent on `(workflowRunId, stageId)`: rows already queued for
   * those pairs are removed in the same transaction as the insert, so a
   * `run.rerunFrom` re-enqueue or a `run.reapStuck` recovery sweep over a
   * stage that still carries its previous (terminal) job row leaves
   * exactly one PENDING row with `attempt` back at 0.
   */
  async enqueueParallel(jobs: EnqueueJobInput[]): Promise<string[]> {
    if (jobs.length === 0) return [];

    // NOTE: deliberately calling `this.prisma.$transaction` directly
    // below rather than destructuring it into a local first -- Prisma's
    // runtime reads internal state off `this` inside its own method
    // bodies, so an unbound reference throws at call time ("Cannot read
    // properties of undefined").
    if (!this.prisma.$transaction || this.inSqliteTransaction) {
      throw new Error(
        "Prisma client does not support $transaction (required for enqueueParallel)",
      );
    }

    const table = this.prisma.jobQueue;
    const deletes = [];
    for (let i = 0; i < jobs.length; i += DELETE_BATCH_SIZE) {
      deletes.push(
        table.deleteMany(
          this.enqueueDeleteFilter(jobs.slice(i, i + DELETE_BATCH_SIZE)),
        ),
      );
    }

    // RETURNING has no ordering guarantee. Correlate by the exact pair
    // (even if stages on different runs have the same ID), never by position.
    const key = (job: Pick<EnqueueJobInput, "workflowRunId" | "stageId">) =>
      JSON.stringify([job.workflowRunId, job.stageId]);
    const pairs = jobs.map(key);
    if (
      jobs.length > 1 &&
      table.createManyAndReturn &&
      new Set(pairs).size === jobs.length
    ) {
      const results = await this.prisma.$transaction([
        ...deletes,
        table.createManyAndReturn({
          data: jobs.map((job) => this.enqueueData(job)),
          select: { id: true, workflowRunId: true, stageId: true },
        }),
      ]);
      const rows: { id: string; workflowRunId: string; stageId: string }[] =
        results[deletes.length];
      const ids = new Map(rows.map((row) => [key(row), row.id]));
      return pairs.map((pair) => ids.get(pair)!);
    }

    // Also preserves legacy behaviour for duplicate inputs on old schemas
    // without the pair constraint, where the returned IDs are ambiguous.
    const results = await this.prisma.$transaction([
      ...deletes,
      ...jobs.map((job) =>
        table.create({ data: this.enqueueData(job), select: { id: true } }),
      ),
    ]);
    return (results as Array<{ id: string }>)
      .slice(deletes.length)
      .map((row) => row.id);
  }

  /**
   * Remove every job row for the given stages of a run, whatever their
   * status.
   */
  async deleteByRunAndStages(
    workflowRunId: string,
    stageIds: string[],
  ): Promise<number> {
    if (stageIds.length === 0) return 0;

    const result = await this.prisma.jobQueue.deleteMany({
      where: { workflowRunId, stageId: { in: stageIds } },
    });

    if (result.count > 0) {
      const message = `Deleted ${result.count} job row(s)`;
      logger.debug(message, { workflowRunId, stageIds }, () => [
        `${message} for run ${workflowRunId} stages [${stageIds.join(", ")}]`,
      ]);
    }
    return result.count;
  }

  /**
   * Atomically dequeue the next available job
   * Uses FOR UPDATE SKIP LOCKED (PostgreSQL) or optimistic locking (SQLite)
   */
  async dequeue(options?: DequeueOptions): Promise<DequeueResult | null> {
    if (this.databaseType === "sqlite") {
      const claim = () => this.dequeueSqlite(options);
      const turn = sqliteClaims.get(this.prisma);
      const claimed = turn ? turn.then(claim, claim) : claim();
      sqliteClaims.set(this.prisma, claimed);
      try {
        return await claimed;
      } catch (error) {
        logger.caught("Error dequeuing job:", error, {
          workerId: this.workerId,
        });
        throw error;
      } finally {
        // A long-lived client should not retain the last job's payload.
        if (sqliteClaims.get(this.prisma) === claimed)
          sqliteClaims.delete(this.prisma);
      }
    }
    return this.dequeuePostgres(
      options?.serves,
      options?.leaseTimeoutMs,
      options?.workflowLimits,
    );
  }

  /**
   * The `serves` predicate, as the three values the dequeue statements
   * bind. Kept as parameters rather than interpolated text so a workflow
   * id or version can never reach the statement as SQL.
   *
   * `active` false (no `serves` given) makes the whole predicate a
   * constant true, so the statement below is one shape whether or not
   * version filtering is on.
   */
  private servesParams(serves?: readonly ServedDefinition[]): {
    active: boolean;
    workflowIds: string[];
    versions: string[];
  } {
    if (serves === undefined) {
      return { active: false, workflowIds: [], versions: [] };
    }
    return {
      active: true,
      workflowIds: serves.map((s) => s.workflowId),
      versions: serves.map((s) => s.version),
    };
  }

  /**
   * PostgreSQL implementation using FOR UPDATE SKIP LOCKED for safe concurrency
   */
  private async dequeuePostgres(
    serves?: readonly ServedDefinition[],
    hostLeaseMs?: number,
    limits?: readonly WorkflowJobLimit[],
  ): Promise<DequeueResult | null> {
    for (let i = 0; i < MAX_DEQUEUE_ATTEMPTS; i++) {
      const job = await this.dequeuePostgresOnce(serves, hostLeaseMs, limits);
      if (job !== "dead") return job;
    }
    return null;
  }

  /** One claim; `"dead"` when the claimed row was failed as unexecutable. */
  private async dequeuePostgresOnce(
    serves?: readonly ServedDefinition[],
    hostLeaseMs?: number,
    limits?: readonly WorkflowJobLimit[],
  ): Promise<DequeueResult | null | "dead"> {
    const {
      active: servesActive,
      workflowIds: servesWorkflowIds,
      versions: servesVersions,
    } = this.servesParams(serves);
    try {
      // NOTE: deliberately calling `this.prisma.$queryRaw` directly below
      // rather than destructuring it into a local first -- Prisma's
      // runtime reads internal state off `this` inside its own method
      // bodies, so an unbound reference throws at call time ("Cannot read
      // properties of undefined").
      if (!this.prisma.$queryRaw) {
        throw new Error(
          "Prisma client does not support $queryRaw (required for the Postgres dequeue path)",
        );
      }
      // `now() AT TIME ZONE 'UTC'` renders the transaction's instant as the
      // naive UTC wall clock these `timestamp(3)` columns store, so it is
      // correct on any session timezone -- unlike a bare `NOW()`, which
      // converts through the session's zone (see utc-timestamps.ts).
      //
      // Using the database clock rather than a bound `Date` means the writer
      // of a lease and the sweeper that expires it are the same clock, so a
      // host whose system clock drifts can neither shorten nor extend a
      // lease. This is what pg-boss, Graphile Worker, River and Oban all do.
      //
      // `startedAt` comes back through `RETURNING` because it is the fence a
      // worker hands to `complete`/`fail`/`suspend`; the application no
      // longer knows the value it wrote. Defer can refund an attempt, so
      // advance the previous stamp even for a same-millisecond claim.
      //
      // The fair variant below excludes any group that already holds
      // `maxConcurrentPerGroup` RUNNING jobs, which is pg-boss v12's
      // group-concurrency mechanism.
      //
      // - It has to be a *cap*, not an ordering. Any ordering rule loses to a
      //   flood: whatever ranks the pending rows, the flooding group's next
      //   row is re-ranked to the front the instant its previous one is
      //   claimed, so a quiet group still waits behind the whole flood.
      //   Excluding a group already at its share leaves the quiet group's job
      //   as the only candidate, which is what actually breaks the starvation.
      // - `FOR UPDATE OF j SKIP LOCKED` names the base table explicitly: a
      //   plain `FOR UPDATE` is rejected on the nullable side of the LEFT
      //   JOIN against the per-group counts.
      // - The payload path is a bound `text[]` for `#>>`, never interpolated,
      //   so a `groupBy` from configuration cannot reach the statement as SQL.
      // - Fallback to `_groupKey`: a spilled payload is replaced by a claim-check
      //   reference, so the configured path is gone from the row; `_groupKey`
      //   is written outside the body by `enqueueData` and survives spilling,
      //   so it is the fallback. When `groupBy` is already `"_groupKey"` the
      //   fallback is a no-op.
      // - Cost: the CTE aggregates every RUNNING row per claim, where the
      //   default statement stops at the first index entry. That is why
      //   fairness is opt-in; the measured difference is in the release notes.
      // Unpinned jobs match the workflow alone. Each IN subquery is
      // independent of the job row, so PostgreSQL can hash the served
      // definitions once instead of rescanning unnest for every candidate.
      const result = limits?.length
        ? await this.claimPostgresLimited(limits, serves)
        : this.fairnessPath
          ? await rawFor(this.prisma, DEQUEUED_JOB_COLUMNS).$queryRaw!<
              DequeuedJobRow[]
            >`
        WITH served(wf, ver) AS (
          SELECT * FROM unnest(${servesWorkflowIds}::text[], ${servesVersions}::text[])
        ), "group_load" AS (
          SELECT COALESCE(payload #>> ${this.fairnessPath}::text[], payload ->> '_groupKey', '') AS grp,
                 count(*) AS running
          FROM "job_queue"
          WHERE status = 'RUNNING'
          GROUP BY 1
        )
        UPDATE "job_queue"
        SET
          status = 'RUNNING',
          "workerId" = ${this.workerId},
          "lockedAt" = (now() AT TIME ZONE 'UTC'),
          "startedAt" = GREATEST(now() AT TIME ZONE 'UTC', "startedAt" + interval '1 millisecond'),
          "leaseExpiresAt" = (now() AT TIME ZONE 'UTC')
            + "leaseTimeoutMs" * interval '1 millisecond',
          "absoluteExpiresAt" = (now() AT TIME ZONE 'UTC')
            + "absoluteTimeoutMs" * interval '1 millisecond',
          attempt = attempt + 1
        WHERE id = (
          SELECT j.id
          FROM "job_queue" j
          LEFT JOIN "group_load" g
            ON g.grp = COALESCE(j.payload #>> ${this.fairnessPath}::text[], j.payload ->> '_groupKey', '')
          WHERE j.status = 'PENDING'
            AND (j."nextPollAt" IS NULL
                 OR j."nextPollAt" <= (now() AT TIME ZONE 'UTC'))
            AND COALESCE(g.running, 0) < ${this.fairnessLimit}::bigint
            AND (
              NOT ${servesActive}::boolean
              OR (j.payload ->> '_workflowId') IS NULL
              OR CASE WHEN (j.payload ->> '_definitionVersion') IS NULL THEN
                (j.payload ->> '_workflowId') IN (SELECT wf FROM served)
              ELSE (j.payload ->> '_workflowId', j.payload ->> '_definitionVersion') IN (
                SELECT wf, ver FROM served
              ) END
            )
          ORDER BY j.priority DESC, j."createdAt" ASC
          LIMIT 1
          FOR UPDATE OF j SKIP LOCKED
        )
        RETURNING id, "workflowRunId", "stageId", priority, attempt, "maxAttempts", "retryPolicy", "leaseTimeoutMs", payload, "startedAt"
      `
          : await rawFor(this.prisma, DEQUEUED_JOB_COLUMNS).$queryRaw!<
              DequeuedJobRow[]
            >`
        WITH served(wf, ver) AS (
          SELECT * FROM unnest(${servesWorkflowIds}::text[], ${servesVersions}::text[])
        )
        UPDATE "job_queue"
        SET
          status = 'RUNNING',
          "workerId" = ${this.workerId},
          "lockedAt" = (now() AT TIME ZONE 'UTC'),
          "startedAt" = GREATEST(now() AT TIME ZONE 'UTC', "startedAt" + interval '1 millisecond'),
          "leaseExpiresAt" = (now() AT TIME ZONE 'UTC')
            + "leaseTimeoutMs" * interval '1 millisecond',
          "absoluteExpiresAt" = (now() AT TIME ZONE 'UTC')
            + "absoluteTimeoutMs" * interval '1 millisecond',
          attempt = attempt + 1
        WHERE id = (
          SELECT id FROM "job_queue"
          WHERE status = 'PENDING'
            AND ("nextPollAt" IS NULL
                 OR "nextPollAt" <= (now() AT TIME ZONE 'UTC'))
            AND (
              NOT ${servesActive}::boolean
              OR (payload ->> '_workflowId') IS NULL
              OR CASE WHEN (payload ->> '_definitionVersion') IS NULL THEN
                (payload ->> '_workflowId') IN (SELECT wf FROM served)
              ELSE (payload ->> '_workflowId', payload ->> '_definitionVersion') IN (
                SELECT wf, ver FROM served
              ) END
            )
          ORDER BY priority DESC, "createdAt" ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, "workflowRunId", "stageId", priority, attempt, "maxAttempts", "retryPolicy", "leaseTimeoutMs", payload, "startedAt"
      `;

      if (result.length === 0) {
        return null;
      }

      const job = result[0];

      // A row whose payload is NULL or not an object (hand-inserted or
      // migrated) can never execute: fail and acknowledge it as a dead job
      // and take the next row, instead of throwing out of the dequeue and
      // aborting the whole tick on that one row.
      if (typeof job.payload !== "object" || job.payload === null) {
        const payloadType = job.payload === null ? "null" : typeof job.payload;
        const error = `Job ${job.id} has no payload (got ${payloadType}); failed as a dead job`;
        logger.error(
          "Job has no payload; failed as a dead job",
          {
            jobId: job.id,
            workflowRunId: job.workflowRunId,
            stageId: job.stageId,
            payloadType,
          },
          () => [error],
        );
        await this.prisma.jobQueue.update({
          select: { id: true },
          where: { id: job.id },
          data: {
            status: this.enums.status("FAILED"),
            completedAt: this.now(),
            lastError: error,
            workerId: null,
            lockedAt: null,
            leaseExpiresAt: null,
            absoluteExpiresAt: null,
          },
        });
        return "dead";
      }

      logger.debug(
        "Dequeued job",
        {
          jobId: job.id,
          workflowRunId: job.workflowRunId,
          stageId: job.stageId,
          attempt: job.attempt,
          workerId: this.workerId,
        },
        () => [
          `Dequeued job ${job.id} (stage: ${job.stageId}, attempt: ${job.attempt})`,
        ],
      );

      const leaseMs = job.leaseTimeoutMs ?? hostLeaseMs;
      const payload = job.payload as Record<string, unknown>;
      const { _workflowId, _groupKey, _definitionVersion, ...rest } = payload;
      return {
        jobId: job.id,
        workflowRunId: job.workflowRunId,
        workflowId: (_workflowId as string) ?? "",
        stageId: job.stageId,
        priority: job.priority,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        ...(job.retryPolicy ? { retryPolicy: job.retryPolicy } : {}),
        payload: rest,
        ...(leaseMs !== undefined
          ? {
              leaseMs,
              ...(job.leaseTimeoutMs == null
                ? { usesHostLease: true as const }
                : {}),
            }
          : {}),
        startedAt: job.startedAt,
      };
    } catch (error) {
      logger.caught("Error dequeuing job:", error, { workerId: this.workerId });
      // Rethrow rather than swallowing: a dead database must surface as
      // an error, not look like an indefinitely empty queue. Hosts
      // already treat dequeue failure as a non-fatal, back-off-and-retry
      // path (see NodeHost's job loop).
      throw error;
    }
  }

  private async hasWorkflowClaimIndex(workflowId: string): Promise<boolean> {
    // Share the catalog read across simultaneous first claims by this adapter.
    this.workflowClaimIndex ??= this.probeWorkflowClaimIndex(workflowId).catch(
      (error) => {
        this.workflowClaimIndex = undefined;
        throw error;
      },
    );
    return this.workflowClaimIndex;
  }

  private async probeWorkflowClaimIndex(workflowId: string): Promise<boolean> {
    const raw = rawFor(this.prisma, { found: "int" });
    const [index] =
      this.databaseType === "sqlite"
        ? await raw.$queryRaw!<Array<{ found: number }>>`
            SELECT 1 AS found FROM pragma_index_list('job_queue')
            WHERE name = ${WORKFLOW_CLAIM_INDEX}
          `
        : await raw.$queryRaw!<Array<{ found: number }>>`
            SELECT 1 AS found
            FROM pg_catalog.pg_index i
            JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = pg_catalog.to_regclass('"job_queue"')
              AND c.relname = ${WORKFLOW_CLAIM_INDEX}
              AND i.indisvalid AND i.indisready
          `;
    if (!index) {
      logger.warn(
        "Missing usable workflow claim index. Workflow concurrency limits still apply with a slower claim. Apply the bundled SQL file and restart the worker to use bounded claims.",
        {
          workflowId,
          indexName: WORKFLOW_CLAIM_INDEX,
          sqlFile: `sql/job-workflow-index.${this.databaseType}.sql`,
          workerId: this.workerId,
        },
      );
    }
    return Boolean(index);
  }

  private async claimPostgresLimited(
    limits: readonly WorkflowJobLimit[],
    serves?: readonly ServedDefinition[],
  ): Promise<DequeuedJobRow[]> {
    if (!this.prisma.$transaction) {
      throw new Error("Workflow job limits require a PostgreSQL transaction");
    }

    const indexed = await this.hasWorkflowClaimIndex(limits[0]!.workflowId);
    const { active, workflowIds, versions } = this.servesParams(serves);
    const key = `COALESCE(j."workflowId", j.payload ->> '_workflowId')`;
    // The ':' prefix keeps the unknown workflow bucket separate from any ID.
    const bucket = `COALESCE(':' || ${key}, '')`;
    const candidates = `
      SELECT ${indexed ? 'j.id, j.priority, j."createdAt"' : "j.id"}
      FROM "job_queue" j
      LEFT JOIN group_load g
        ON g.grp = COALESCE(j.payload #>> $3::text[], j.payload ->> '_groupKey', '')
      WHERE j.status = 'PENDING'
        AND (j."nextPollAt" IS NULL OR j."nextPollAt" <= (statement_timestamp() AT TIME ZONE 'UTC'))
        AND ${
          indexed
            ? `${bucket} = e.bucket`
            : `NOT EXISTS (SELECT 1 FROM saturated s WHERE s.wf = ${key})`
        }
        AND (NOT $4::boolean OR COALESCE(g.running, 0) < $6::bigint)
        AND (
          NOT $7::boolean OR (j.payload ->> '_workflowId') IS NULL
          OR CASE WHEN (j.payload ->> '_definitionVersion') IS NULL THEN
            (j.payload ->> '_workflowId') IN (SELECT wf FROM served)
          ELSE (j.payload ->> '_workflowId', j.payload ->> '_definitionVersion') IN (
            SELECT wf, ver FROM served
          ) END
        )
      ORDER BY j.priority DESC, j."createdAt" ASC
      LIMIT 1
      FOR UPDATE OF j SKIP LOCKED`;
    return this.prisma.$transaction(
      async (tx: PrismaClient) => {
        // Take the lock before the claim takes its READ COMMITTED snapshot.
        await rawFor(tx, { locked: "int" }).$queryRaw!`
          SELECT 1::int AS locked FROM pg_advisory_xact_lock(1464223045, 413)
        `;

        return readPrismaSql<DequeuedJobRow>(
          tx,
          "postgresql",
          DEQUEUED_JOB_COLUMNS,
          `
          WITH RECURSIVE served(wf, ver) AS (
            SELECT * FROM unnest($8::text[], $9::text[])
          ), saturated AS MATERIALIZED (
            SELECT l.wf
            FROM unnest($1::text[], $2::integer[]) AS l(wf, cap)
            WHERE EXISTS (
              SELECT 1 FROM (
                SELECT 1 FROM "job_queue" q
                  WHERE q.status = 'RUNNING' AND q."workflowId" = l.wf
                UNION ALL
                SELECT 1 FROM "job_queue" q
                  WHERE q.status = 'RUNNING' AND q."workflowId" IS NULL
                    AND q.payload ->> '_workflowId' = l.wf
              ) running
              OFFSET (l.cap - 1) LIMIT 1
            )
          ), group_load AS (
            SELECT COALESCE(payload #>> $3::text[], payload ->> '_groupKey', '') AS grp,
                   count(*) AS running
            FROM "job_queue"
            WHERE $4::boolean AND status = 'RUNNING'
            GROUP BY 1
          )${indexed ? workflowBuckets(bucket, '"job_queue" j') : ""}
          UPDATE "job_queue"
          SET status = 'RUNNING',
              "workerId" = $5,
              "lockedAt" = (statement_timestamp() AT TIME ZONE 'UTC'),
              "startedAt" = GREATEST(statement_timestamp() AT TIME ZONE 'UTC', "startedAt" + interval '1 millisecond'),
              "leaseExpiresAt" = (statement_timestamp() AT TIME ZONE 'UTC')
                + "leaseTimeoutMs" * interval '1 millisecond',
              "absoluteExpiresAt" = (statement_timestamp() AT TIME ZONE 'UTC')
                + "absoluteTimeoutMs" * interval '1 millisecond',
              attempt = attempt + 1
          WHERE id = (${
            indexed
              ? `SELECT head.id FROM eligible e
                 CROSS JOIN LATERAL (${candidates}) head
                 ORDER BY head.priority DESC, head."createdAt" ASC LIMIT 1`
              : candidates
          })
          RETURNING id, "workflowRunId", "stageId", priority, attempt, "maxAttempts", "retryPolicy", "leaseTimeoutMs", payload, "startedAt"`,
          [
            limits.map((limit) => limit.workflowId),
            limits.map((limit) => limit.maxConcurrent),
            this.fairnessPath ?? [],
            this.fairnessPath !== null,
            this.workerId,
            this.fairnessLimit,
            active,
            workflowIds,
            versions,
          ],
        );
      },
      { isolationLevel: "ReadCommitted" },
    );
  }

  /**
   * Read only the fields needed to compute the lease, then claim and
   * return the job under SQLite's writer lock. The predicate on the old
   * stamp rejects a claim/defer race even if the row is PENDING again.
   */
  private async dequeueSqlite(
    options?: DequeueOptions,
  ): Promise<DequeueResult | null> {
    type Candidate = {
      id: string;
      startedAt: Date | null;
      workflowId: string | null;
      leaseTimeoutMs: number | null;
      absoluteTimeoutMs: number | null;
    };
    const limits = options?.workflowLimits;
    const limited = Boolean(limits?.length);
    const indexed =
      limited && (await this.hasWorkflowClaimIndex(limits![0]!.workflowId));
    const key = `COALESCE(j."workflowId", json_extract(j.payload, '$._workflowId'))`;
    const bucket = `COALESCE(':' || ${key}, '')`;
    const from = `"job_queue" j${indexed ? ` INDEXED BY "${WORKFLOW_CLAIM_INDEX}"` : ""}`;
    const columns = `j.id, j."startedAt", j."leaseTimeoutMs", j."absoluteTimeoutMs", ${limited ? key : "NULL"} AS "workflowId"`;
    // Apply serves before LIMIT, even on a deep queue. Uncorrelated IN
    // lists let SQLite build the served keys once for the whole scan.
    const serves = options?.serves;
    const served =
      serves === undefined
        ? ""
        : `AND (
      json_type(j.payload, '$._workflowId') IS NOT 'text'
      OR CASE WHEN json_type(j.payload, '$._definitionVersion') IS 'text' THEN
        (json_extract(j.payload, '$._workflowId'), json_extract(j.payload, '$._definitionVersion')) IN (
          SELECT json_extract(value, '$.workflowId'), json_extract(value, '$.version') FROM json_each($3)
        )
      ELSE json_extract(j.payload, '$._workflowId') IN (
        SELECT json_extract(value, '$.workflowId') FROM json_each($3)
      ) END
    )`;
    const candidates = `
      SELECT ${indexed ? "j.id" : columns} FROM ${from}
      WHERE j.status = 'PENDING'
        AND (j."nextPollAt" IS NULL OR j."nextPollAt" <= $2)
        ${
          !limited
            ? ""
            : indexed
              ? `AND ${bucket} = e.bucket`
              : `AND NOT EXISTS (SELECT 1 FROM saturated s WHERE s.wf = ${key})`
        }
        ${served}
      ORDER BY j.priority DESC, j."createdAt" ASC
      LIMIT 1`;
    const sql = !limited
      ? candidates
      : `
      WITH RECURSIVE saturated AS MATERIALIZED (
        SELECT json_extract(l.value, '$.workflowId') AS wf
        FROM json_each($1) l
        WHERE (
          (SELECT count(*) FROM "job_queue" q WHERE q.status = 'RUNNING'
            AND q."workflowId" = json_extract(l.value, '$.workflowId'))
          + (SELECT count(*) FROM "job_queue" q WHERE q.status = 'RUNNING'
            AND q."workflowId" IS NULL
            AND json_extract(q.payload, '$._workflowId') = json_extract(l.value, '$.workflowId'))
        ) >= json_extract(l.value, '$.maxConcurrent')
      )${indexed ? workflowBuckets(bucket, from) : ""}
      ${
        indexed
          ? `SELECT ${columns} FROM eligible e CROSS JOIN "job_queue" j
           WHERE j.id = (${candidates})
           ORDER BY j.priority DESC, j."createdAt" ASC LIMIT 1`
          : candidates
      }`;
    const encodedLimits = JSON.stringify(limits ?? []);
    const encodedServes = JSON.stringify(serves ?? []);
    for (let attempt = 0; attempt < MAX_DEQUEUE_ATTEMPTS; attempt++) {
      const now = new Date();
      const [candidate] = await readPrismaSql<Candidate>(
        this.prisma,
        "sqlite",
        {
          id: "text",
          workflowId: "text",
          startedAt: "timestamp",
          leaseTimeoutMs: "int",
          absoluteTimeoutMs: "int",
        },
        sql,
        [encodedLimits, now, encodedServes],
      );
      if (!candidate) return null;

      const cap = limits?.find(
        ({ workflowId }) => workflowId === candidate.workflowId,
      )?.maxConcurrent;
      const stamps = this.sqliteClaimTimestamps(candidate, now);
      // Recheck the cap under the write lock. Stop once we reach the cap.
      // Bind dates in the client's own format, including the previous stamp.
      const [claimed] = await readPrismaSql<DequeuedJobRow>(
        this.prisma,
        "sqlite",
        DEQUEUED_JOB_COLUMNS,
        `UPDATE "job_queue"
        SET status = 'RUNNING', "workerId" = $1, attempt = attempt + 1,
            "lockedAt" = $2, "startedAt" = $3,
            "leaseExpiresAt" = $4, "absoluteExpiresAt" = $5,
            "updatedAt" = $2
        WHERE id = $6 AND status = 'PENDING'
          AND "startedAt" IS $7
          AND ("nextPollAt" IS NULL OR "nextPollAt" <= $2)
          ${
            cap === undefined
              ? ""
              : `AND NOT EXISTS (
            SELECT 1 FROM "job_queue" q WHERE q.status = 'RUNNING'
              AND q."workflowId" = $8
            UNION ALL
            SELECT 1 FROM "job_queue" q WHERE q.status = 'RUNNING'
              AND q."workflowId" IS NULL AND json_extract(q.payload, '$._workflowId') = $8
            LIMIT 1 OFFSET $9
          )`
          }
        RETURNING id, "workflowRunId", "stageId", priority, attempt, "maxAttempts", "retryPolicy", "leaseTimeoutMs", payload, "startedAt"`,
        [
          this.workerId,
          now,
          stamps.startedAt,
          stamps.leaseExpiresAt,
          stamps.absoluteExpiresAt,
          candidate.id,
          candidate.startedAt,
          ...(cap === undefined ? [] : [candidate.workflowId, cap - 1]),
        ],
      );
      if (claimed)
        return this.sqliteClaimResult(claimed, options?.leaseTimeoutMs);
    }
    return null;
  }

  private sqliteClaimResult(
    claimedJob: DequeuedJobRow,
    hostLeaseMs?: number,
  ): DequeueResult {
    const leaseMs = claimedJob.leaseTimeoutMs ?? hostLeaseMs;
    logger.debug(
      "Dequeued job",
      {
        jobId: claimedJob.id,
        workflowRunId: claimedJob.workflowRunId,
        stageId: claimedJob.stageId,
        attempt: claimedJob.attempt,
        workerId: this.workerId,
      },
      () => [
        `Dequeued job ${claimedJob.id} (stage: ${claimedJob.stageId}, attempt: ${claimedJob.attempt})`,
      ],
    );

    const claimedPayload = claimedJob.payload as Record<string, unknown>;
    const {
      _workflowId: claimedWfId,
      _groupKey,
      _definitionVersion,
      ...claimedRest
    } = claimedPayload;
    return {
      jobId: claimedJob.id,
      workflowRunId: claimedJob.workflowRunId,
      workflowId: (claimedWfId as string) ?? "",
      stageId: claimedJob.stageId,
      priority: claimedJob.priority,
      attempt: claimedJob.attempt,
      maxAttempts: claimedJob.maxAttempts,
      ...(claimedJob.retryPolicy
        ? { retryPolicy: claimedJob.retryPolicy }
        : {}),
      payload: claimedRest,
      ...(leaseMs !== undefined
        ? {
            leaseMs,
            ...(claimedJob.leaseTimeoutMs == null
              ? { usesHostLease: true as const }
              : {}),
          }
        : {}),
      startedAt: claimedJob.startedAt,
    };
  }

  private sqliteClaimTimestamps(
    job: {
      startedAt: Date | null;
      leaseTimeoutMs: number | null;
      absoluteTimeoutMs: number | null;
    },
    now: Date,
  ) {
    const leaseMs = job.leaseTimeoutMs;
    return {
      lockedAt: now,
      // Compare the old stamp in the UPDATE as well. A competing worker
      // may have claimed and deferred the same row since our read.
      startedAt:
        job.startedAt && job.startedAt >= now
          ? new Date(job.startedAt.getTime() + 1)
          : now,
      leaseExpiresAt:
        leaseMs == null ? null : new Date(now.getTime() + leaseMs),
      absoluteExpiresAt:
        job.absoluteTimeoutMs == null
          ? null
          : new Date(now.getTime() + job.absoluteTimeoutMs),
    };
  }

  /**
   * The fenced-acknowledgement predicate: this job, still RUNNING, still
   * on the attempt whose claim handed out `fence.startedAt` and
   * `fence.attempt`. `status` matters as much as the stamp —
   * `releaseStaleJobs` puts a rescued job back to PENDING without clearing
   * `startedAt`, so the stamp alone would still let a zombie worker
   * complete a job that is waiting to be re-claimed.
   */
  private fenceWhere(jobId: string, fence: JobAckFence) {
    return {
      id: jobId,
      status: this.enums.status("RUNNING"),
      startedAt: fence.startedAt,
      attempt: fence.attempt,
    };
  }

  private ackOutcome(jobId: string, count: number, op: string): JobAckOutcome {
    if (count === 0) {
      const detail = `${op} acknowledgement superseded — the job is no longer the RUNNING attempt this worker claimed`;
      logger.warn(detail, { jobId, workerId: this.workerId }, () => [
        `Job ${jobId}: ${detail}`,
      ]);
      return "superseded";
    }
    return "acknowledged";
  }

  /**
   * Mark job as completed
   */
  async complete(jobId: string, fence?: JobAckFence): Promise<JobAckOutcome> {
    if (fence) {
      const result = await this.prisma.jobQueue.updateMany({
        where: this.fenceWhere(jobId, fence),
        data: {
          status: this.enums.status("COMPLETED"),
          completedAt: new Date(),
        },
      });
      return this.ackOutcome(jobId, result.count, "complete");
    }
    await this.prisma.jobQueue.update({
      select: { id: true },
      where: { id: jobId },
      data: {
        status: this.enums.status("COMPLETED"),
        completedAt: new Date(),
      },
    });
    logger.debug("Job completed", { jobId }, () => [`Job ${jobId} completed`]);
    return "acknowledged";
  }

  /**
   * Mark job as suspended (for async-batch)
   */
  async suspend(
    jobId: string,
    nextPollAt: Date,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome> {
    if (fence) {
      const result = await this.prisma.jobQueue.updateMany({
        where: this.fenceWhere(jobId, fence),
        data: {
          status: this.enums.status("SUSPENDED"),
          nextPollAt,
          workerId: null,
          lockedAt: null,
          leaseExpiresAt: null,
          absoluteExpiresAt: null,
        },
      });
      return this.ackOutcome(jobId, result.count, "suspend");
    }
    await this.prisma.jobQueue.update({
      select: { id: true },
      where: { id: jobId },
      data: {
        status: this.enums.status("SUSPENDED"),
        nextPollAt,
        workerId: null,
        lockedAt: null,
        leaseExpiresAt: null,
        absoluteExpiresAt: null,
      },
    });
    logger.debug("Job suspended", { jobId, nextPollAt }, () => [
      `Job ${jobId} suspended until ${nextPollAt.toISOString()}`,
    ]);
    return "acknowledged";
  }

  /**
   * Return a claimed job to PENDING with a later `nextPollAt`, *without*
   * counting the claim as an attempt: the dequeue incremented `attempt`,
   * so this decrements it back. See `JobQueue.defer` for why declining is
   * not failing.
   */
  async defer(
    jobId: string,
    nextPollAt: Date,
    reason: string,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome> {
    const data = {
      status: this.enums.status("PENDING"),
      nextPollAt,
      workerId: null,
      lockedAt: null,
      leaseExpiresAt: null,
      absoluteExpiresAt: null,
      lastError: reason,
      attempt: { decrement: 1 },
    };
    if (fence) {
      const result = await this.prisma.jobQueue.updateMany({
        where: this.fenceWhere(jobId, fence),
        data,
      });
      return this.ackOutcome(jobId, result.count, "defer");
    }
    await this.prisma.jobQueue.update({
      where: { id: jobId },
      data,
      select: { id: true },
    });
    logger.debug("Job deferred", { jobId, nextPollAt, reason }, () => [
      `Job ${jobId} deferred until ${nextPollAt.toISOString()}: ${reason}`,
    ]);
    return "acknowledged";
  }

  /**
   * Mark job as failed
   */
  async fail(
    jobId: string,
    error: string,
    shouldRetry: boolean = false,
    fence?: JobAckFence,
  ): Promise<JobAckOutcome> {
    const job = shouldRetry
      ? await this.prisma.jobQueue.findUnique({
          where: { id: jobId },
          select: { attempt: true, maxAttempts: true, retryPolicy: true },
        })
      : null;

    if (job && job.attempt < job.maxAttempts) {
      // Re-queue for retry with exponential backoff
      const backoffMs = retryBackoffMs(job.attempt, job.retryPolicy);
      const nextPollAt = new Date(Date.now() + backoffMs);

      if (fence) {
        const result = await this.prisma.jobQueue.updateMany({
          where: this.fenceWhere(jobId, fence),
          data: {
            status: this.enums.status("PENDING"),
            lastError: error,
            workerId: null,
            lockedAt: null,
            leaseExpiresAt: null,
            absoluteExpiresAt: null,
            nextPollAt: nextPollAt,
          },
        });
        return this.ackOutcome(jobId, result.count, "fail");
      }

      await this.prisma.jobQueue.update({
        select: { id: true },
        where: { id: jobId },
        data: {
          status: this.enums.status("PENDING"),
          lastError: error,
          workerId: null,
          lockedAt: null,
          leaseExpiresAt: null,
          absoluteExpiresAt: null,
          nextPollAt: nextPollAt,
        },
      });
      logger.debug("Job failed, will retry", { jobId, backoffMs }, () => [
        `Job ${jobId} failed, will retry in ${backoffMs}ms`,
      ]);
      return "acknowledged";
    } else {
      if (fence) {
        const result = await this.prisma.jobQueue.updateMany({
          where: this.fenceWhere(jobId, fence),
          data: {
            status: this.enums.status("FAILED"),
            completedAt: new Date(),
            lastError: error,
          },
        });
        return this.ackOutcome(jobId, result.count, "fail");
      }

      await this.prisma.jobQueue.update({
        select: { id: true },
        where: { id: jobId },
        data: {
          status: this.enums.status("FAILED"),
          completedAt: new Date(),
          lastError: error,
        },
      });
      logger.debug(
        "Job failed permanently",
        { jobId, ...(isTraceTextEnabled() && { error }) },
        () => [`Job ${jobId} failed permanently: ${error}`],
      );
      return "acknowledged";
    }
  }

  /**
   * Cancel all pending/suspended jobs for a workflow run.
   */
  async cancelByRun(
    workflowRunId: string,
    jobIds?: readonly string[],
  ): Promise<number> {
    if (jobIds?.length === 0) return 0;
    const result = await this.prisma.jobQueue.updateMany({
      where: {
        workflowRunId,
        ...(jobIds && { id: { in: [...jobIds] } }),
        status: {
          in: [this.enums.status("PENDING"), this.enums.status("SUSPENDED")],
        },
      },
      data: {
        status: this.enums.status("CANCELLED"),
        completedAt: new Date(),
      },
    });
    return result.count;
  }

  /**
   * Active jobs for `engine.stats`: one `GROUP BY status` over PENDING,
   * RUNNING and SUSPENDED, served index-only by
   * `job_queue_status_createdAt_idx`, which also yields the oldest PENDING
   * `createdAt`. Terminal rows (COMPLETED, FAILED, CANCELLED) are retained
   * rather than deleted and are never visited.
   */
  /**
   * Nothing to do here: on SQLite every method of this class awaits the date
   * check first (see `sqlite-date-guard.ts`), so this rejects with
   * `SqliteDateStorageError` for a file another Prisma major wrote and
   * resolves otherwise. On PostgreSQL it resolves at once.
   */
  async verifyStorage(): Promise<void> {}

  async getJobStats(): Promise<JobQueueStats> {
    const { byStatus, oldestPendingCreatedAt } = await countActiveByStatus(
      this.prisma.jobQueue,
      ACTIVE_STATUSES.map((status) => this.enums.status(status)),
      true,
      this.databaseType === "sqlite"
        ? { prisma: this.prisma, table: "job_queue" }
        : undefined,
    );
    return { byStatus, oldestPendingCreatedAt };
  }

  /**
   * Get all job rows for a workflow run (any status).
   */
  async getJobsForPurge(
    workflowRunId: string,
  ): Promise<{ id: string; stageId: string }[]> {
    return this.prisma.jobQueue.findMany({
      where: { workflowRunId },
      select: { id: true, stageId: true },
    });
  }

  async deleteForRun(workflowRunId: string): Promise<number> {
    return (await this.prisma.jobQueue.deleteMany({ where: { workflowRunId } }))
      .count;
  }

  async getJobsByWorkflowRun(
    workflowRunId: string,
    options?: JobReadOptions,
  ): Promise<JobRecord[]> {
    const jobs = await this.prisma.jobQueue.findMany({
      where: {
        workflowRunId,
        ...(options?.jobId !== undefined && { id: options.jobId }),
        ...(options?.stageId !== undefined && { stageId: options.stageId }),
        ...(options?.statuses && {
          status: {
            in: options.statuses.map((status) => this.enums.status(status)),
          },
        }),
      },
      select: {
        id: true,
        createdAt: true,
        updatedAt: true,
        workflowRunId: true,
        workflowId: true,
        stageId: true,
        status: true,
        priority: true,
        workerId: true,
        lockedAt: true,
        leaseTimeoutMs: true,
        leaseExpiresAt: true,
        absoluteTimeoutMs: true,
        absoluteExpiresAt: true,
        startedAt: true,
        completedAt: true,
        attempt: true,
        maxAttempts: true,
        retryPolicy: true,
        lastError: true,
        nextPollAt: true,
        ...(options?.includePayload !== false && { payload: true }),
      },
    });

    // Before the workflowId column was introduced, the identifier lived
    // only in the payload. Resolve only these rows, in bounded sets, and
    // extract the scalar in SQL so large job bodies stay in the database.
    const legacy = new Map<string, string>();
    if (options?.includePayload === false) {
      const ids: string[] = jobs
        .filter((job: any) => job.workflowId === null)
        .map((job: any) => job.id);
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        if (!this.prisma.$queryRaw && !this.prisma.$queryRawUnsafe) {
          const rows = await this.prisma.jobQueue.findMany({
            where: { workflowRunId, id: { in: chunk } },
            select: { id: true, payload: true },
          });
          for (const row of rows)
            legacy.set(row.id, row.payload?._workflowId ?? "");
          continue;
        }
        const key =
          this.databaseType === "sqlite"
            ? "json_extract(payload, '$._workflowId')"
            : "payload ->> '_workflowId'";
        const rows = await readPrismaSql<{ id: string; wf: string }>(
          this.prisma,
          this.databaseType,
          { id: "text", wf: "text" },
          `SELECT id, ${key} AS wf FROM "job_queue"
             WHERE "workflowRunId" = $1 AND id IN (${chunk.map((_, j) => `$${j + 2}`).join(", ")})`,
          [workflowRunId, ...chunk],
        );
        for (const row of rows) legacy.set(row.id, row.wf);
      }
    }

    return jobs.map((job: any) => {
      const payload = (job.payload ?? {}) as Record<string, unknown>;
      const { _workflowId, _groupKey, _definitionVersion, ...rest } = payload;
      return {
        id: job.id,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        workflowRunId: job.workflowRunId,
        workflowId:
          (_workflowId as string) ?? job.workflowId ?? legacy.get(job.id) ?? "",
        stageId: job.stageId,
        status: job.status,
        priority: job.priority,
        workerId: job.workerId,
        lockedAt: job.lockedAt,
        ...(job.leaseTimeoutMs != null
          ? { leaseTimeoutMs: job.leaseTimeoutMs }
          : {}),
        ...(job.leaseExpiresAt != null
          ? { leaseExpiresAt: job.leaseExpiresAt }
          : {}),
        ...(job.absoluteTimeoutMs != null
          ? { absoluteTimeoutMs: job.absoluteTimeoutMs }
          : {}),
        ...(job.absoluteExpiresAt != null
          ? { absoluteExpiresAt: job.absoluteExpiresAt }
          : {}),
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        ...(job.retryPolicy ? { retryPolicy: job.retryPolicy } : {}),
        lastError: job.lastError,
        nextPollAt: job.nextPollAt,
        payload: rest,
      } satisfies JobRecord;
    });
  }

  transactionReads(persistence: Persistence): Partial<JobQueue> | undefined {
    if (this.databaseType !== "sqlite") return undefined;
    return sqliteTransactionReads(persistence, this.prisma, (tx) => {
      if (
        !hasBaseReads(this, PrismaJobQueue.prototype, ["getJobsByWorkflowRun"])
      )
        return undefined;
      const reader = new PrismaJobQueue(tx, {
        databaseType: this.databaseType,
        workerId: this.workerId,
        now: this.now,
      });
      shareSqliteGuard(reader, this);
      return { getJobsByWorkflowRun: reader.getJobsByWorkflowRun.bind(reader) };
    });
  }

  /**
   * Refresh a running job's lease without changing status.
   */
  async touchJob(
    jobId: string,
    leaseMs?: number,
    fence?: JobAckFence,
  ): Promise<void> {
    if (this.databaseType !== "sqlite" && this.prisma.$queryRaw) {
      // Renew the lease from the database clock: a heartbeat written from
      // the application clock while the sweeper reads the database clock
      // would reintroduce exactly the drift this change removes.
      await rawFor(this.prisma, {}).$queryRaw!`
        UPDATE "job_queue"
        SET "lockedAt" = (now() AT TIME ZONE 'UTC'),
            "leaseExpiresAt" = CASE WHEN ${leaseMs ?? null}::integer IS NULL
              THEN "leaseExpiresAt"
              ELSE (now() AT TIME ZONE 'UTC') + ${leaseMs ?? null}::integer * interval '1 millisecond'
            END,
            "updatedAt" = (now() AT TIME ZONE 'UTC')
        WHERE id = ${jobId} AND status = 'RUNNING'
          AND ((${fence?.startedAt.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC') IS NULL
            OR ("startedAt" = (${fence?.startedAt.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC') AND attempt = ${fence?.attempt ?? null}::integer))
      `;
      return;
    }
    const now = new Date();
    await this.prisma.jobQueue.updateMany({
      where: fence
        ? this.fenceWhere(jobId, fence)
        : { id: jobId, status: this.enums.status("RUNNING") },
      data: {
        lockedAt: now,
        ...(leaseMs !== undefined
          ? { leaseExpiresAt: new Date(now.getTime() + leaseMs) }
          : {}),
      },
    });
  }

  /**
   * Release stale locks (for crashed workers). Stamps `lastError` with
   * the `LEASE_HEARTBEAT_LOST` prefix so an operator can tell a reclaimed
   * lease from a stage-level failure. The fine-grained tier of a two-tier
   * expiry whose coarse tier is `expireRunawayJobs`.
   *
   * On PostgreSQL, the deadline is derived in-database from the same `now()`
   * the claim stamped, so the sweep does not depend on the sweeping host's
   * system clock. `"updatedAt"` is set explicitly because a raw `UPDATE`
   * does not trigger Prisma's `@updatedAt`.
   *
   * SQLite has no `now() AT TIME ZONE`, so it keeps the application-clock
   * comparison (single-process by nature, where the two clocks are the
   * same clock anyway).
   */
  async releaseStaleJobs(staleThresholdMs: number = 300000): Promise<number> {
    const reason = `${LEASE_HEARTBEAT_LOST}: lease expired without a heartbeat; released for another worker`;

    if (this.databaseType !== "sqlite" && this.prisma.$queryRaw) {
      // NOTE: deliberately calling `this.prisma.$queryRaw` directly rather
      // than destructuring it into a local first -- Prisma's runtime reads
      // internal state off `this` inside its own method bodies.
      const [result] = await rawFor(this.prisma, { n: "bigint" }).$queryRaw!<
        Array<{ n: bigint | number }>
      >`
        WITH swept AS (UPDATE "job_queue"
        SET
          status = 'PENDING',
          "workerId" = NULL,
          "lockedAt" = NULL,
          "leaseExpiresAt" = NULL,
          "absoluteExpiresAt" = NULL,
          "updatedAt" = (now() AT TIME ZONE 'UTC'),
          "lastError" = ${reason}
        WHERE status = 'RUNNING'
          AND ("leaseExpiresAt" < (now() AT TIME ZONE 'UTC')
            OR ("leaseExpiresAt" IS NULL AND "lockedAt" <
              (now() AT TIME ZONE 'UTC')
              - ${staleThresholdMs}::double precision * interval '1 millisecond'))
        RETURNING 1) SELECT COUNT(*) AS n FROM swept
      `;
      const released = Number(result?.n ?? 0);
      if (released > 0) {
        logger.debug(
          `Released ${released} stale job(s) (lease older than ${staleThresholdMs}ms by the database clock)`,
        );
      }
      return released;
    }

    const now = new Date();
    const thresholdDate = new Date(now.getTime() - staleThresholdMs);

    const result = await this.prisma.jobQueue.updateMany({
      where: {
        status: this.enums.status("RUNNING"),
        OR: [
          { leaseExpiresAt: { lt: now } },
          { leaseExpiresAt: null, lockedAt: { lt: thresholdDate } },
        ],
      },
      data: {
        status: this.enums.status("PENDING"),
        workerId: null,
        lockedAt: null,
        leaseExpiresAt: null,
        absoluteExpiresAt: null,
        lastError: reason,
      },
    });

    if (result.count > 0) {
      logger.debug(
        `Released ${result.count} stale jobs (locked before ${thresholdDate.toISOString()})`,
      );
    }

    return result.count;
  }

  /**
   * Fail every RUNNING job whose claim has exceeded the coarse absolute cap.
   *
   * The coarse tier of a two-tier expiry: `releaseStaleJobs` handles the
   * fine-grained heartbeat signal and requeues for another worker when a
   * worker dies, but is defeated by a worker that is alive but wedged
   * (e.g. infinite loop or hung network call) because it keeps heartbeating.
   *
   * `startedAt` is the per-claim stamp that the heartbeat never touches
   * (a suspended job that resumes is re-claimed and gets a fresh `startedAt`,
   * so this measures one attempt's wall time, not the run's). A job past
   * this cap is failed terminally with `LEASE_ABSOLUTE_CAP` rather than
   * requeued, as a job that hung for the full cap will hang again.
   *
   * On PostgreSQL, the deadline is derived in-database for the same single-clock
   * reason the heartbeat sweep is. The run itself is resolved afterwards by
   * `run.reapStuck` on its next pass.
   */
  async expireRunawayJobs(absoluteTimeoutMs: number): Promise<number> {
    if (this.databaseType !== "sqlite" && this.prisma.$queryRaw) {
      // NOTE: deliberately calling `this.prisma.$queryRaw` directly rather
      // than destructuring it into a local first -- Prisma's runtime reads
      // internal state off `this` inside its own method bodies.
      const [result] = await rawFor(this.prisma, { n: "bigint" }).$queryRaw!<
        Array<{ n: bigint | number }>
      >`
        WITH swept AS (UPDATE "job_queue"
        SET
          status = 'FAILED',
          "completedAt" = (now() AT TIME ZONE 'UTC'),
          "updatedAt" = (now() AT TIME ZONE 'UTC'),
          "lastError" = ${absoluteCapReason}
        WHERE status = 'RUNNING'
          AND ("absoluteExpiresAt" < (now() AT TIME ZONE 'UTC')
            OR ("absoluteExpiresAt" IS NULL AND "startedAt" <
              (now() AT TIME ZONE 'UTC')
              - ${absoluteTimeoutMs}::double precision * interval '1 millisecond'))
        RETURNING 1) SELECT COUNT(*) AS n FROM swept
      `;
      const expired = Number(result?.n ?? 0);
      if (expired > 0) {
        logger.warn(
          `Expired ${expired} runaway job(s) past their absolute lease deadlines`,
          {
            expiredCount: expired,
            absoluteTimeoutMs,
            workerId: this.workerId,
          },
        );
      }
      return expired;
    }

    const now = this.now();
    const cutoff = new Date(now.getTime() - absoluteTimeoutMs);
    return this.expireJobsByFilter({
      OR: [
        { absoluteExpiresAt: { lt: now } },
        { absoluteExpiresAt: null, startedAt: { lt: cutoff } },
      ],
    });
  }

  async expireExplicitDeadlines(): Promise<number> {
    if (this.databaseType !== "sqlite" && this.prisma.$queryRaw) {
      const [result] = await rawFor(this.prisma, { n: "bigint" }).$queryRaw!<
        Array<{ n: bigint | number }>
      >`
        WITH swept AS (UPDATE "job_queue"
        SET status = 'FAILED',
            "completedAt" = (now() AT TIME ZONE 'UTC'),
            "updatedAt" = (now() AT TIME ZONE 'UTC'),
            "lastError" = ${absoluteCapReason}
        WHERE status = 'RUNNING'
          AND "absoluteExpiresAt" < (now() AT TIME ZONE 'UTC')
        RETURNING 1) SELECT COUNT(*) AS n FROM swept
      `;
      return Number(result?.n ?? 0);
    }
    return this.expireJobsByFilter({ absoluteExpiresAt: { lt: this.now() } });
  }

  private async expireJobsByFilter(
    filter: Record<string, unknown>,
  ): Promise<number> {
    const result = await this.prisma.jobQueue.updateMany({
      where: { status: this.enums.status("RUNNING"), ...filter },
      data: {
        status: this.enums.status("FAILED"),
        completedAt: this.now(),
        lastError: absoluteCapReason,
      },
    });
    return result.count;
  }
}

// Every method but these synchronous ones checks a SQLite file's date storage
// first (see the module); an instance that is not SQLite runs them as before.
// A new synchronous helper must be added here, a new method needs nothing.
guardSqliteAdapter(PrismaJobQueue.prototype, [
  "ackOutcome",
  "adoptWorkerId",
  "enqueueData",
  "enqueueDeleteFilter",
  "fenceWhere",
  "getWorkerId",
  "servesParams",
  "sqliteClaimResult",
  "sqliteClaimTimestamps",
  "transactionReads",
]);

/**
 * Factory function to create PrismaJobQueue with prisma client
 *
 * @param prisma - Prisma client instance
 * @param optionsOrWorkerId - Options object or workerId string (for backwards compatibility)
 */
export function createPrismaJobQueue(
  prisma: PrismaClient,
  optionsOrWorkerId?: PrismaJobQueueOptions | string,
): PrismaJobQueue {
  // Handle backwards compatibility: if string is passed, treat as workerId
  const options: PrismaJobQueueOptions =
    typeof optionsOrWorkerId === "string"
      ? { workerId: optionsOrWorkerId }
      : (optionsOrWorkerId ?? {});

  return new PrismaJobQueue(prisma, options);
}
