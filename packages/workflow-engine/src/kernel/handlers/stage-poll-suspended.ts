/**
 * Handler: stage.pollSuspended
 *
 * Polls suspended stages whose nextPollAt has passed, calls each stage's
 * checkCompletion() method or replays durable execute() methods, and either
 * resumes (completes) or re-schedules them for a future poll.
 *
 * Uses a multi-phase pattern per stage so that checkCompletion() — which
 * typically makes external HTTP calls to batch providers — runs outside
 * any database transaction:
 *
 *   Phase 0 (no transaction): Claim the stage — a version-guarded bump of
 *                             `nextPollAt` so a concurrent poller (another
 *                             process, or an overlapping tick in this one)
 *                             skips it instead of running the same work.
 *   Phase 1 (no transaction): Call checkCompletion() — external I/O
 *   Phase 2 (transaction):    Persist results + append outbox events
 *
 * This avoids Prisma P2028 interactive-transaction timeout errors when
 * batch provider APIs are slow to respond.
 */

import type { JobRetryBackoff } from "../../core/job-runtime.js";
import type { CheckCompletionContext, Stage } from "../../core/stage";
import {
  DURABLE_SUSPEND_MARKER,
  StepNotReplaySafeError,
  StepTimeoutError,
} from "../../core/steps.js";
import {
  type CompletionCheckResult,
  isSuspendedResult,
  type StageResult,
  type SuspendedResult,
} from "../../core/types.js";
import {
  type CreateAnnotationInput,
  StaleVersionError,
} from "../../persistence/interface.js";
import type {
  StagePollSuspendedCommand,
  StagePollSuspendedResult,
} from "../commands";
import { writeBatchWarn } from "../helpers/batch-warn.js";
import { cancelRunBatches } from "../helpers/cancel-run-batches.js";
import { servedDefinitions, servesRun } from "../helpers/definition-pinning.js";
import {
  buildAnnotationEvents,
  buildStageExecutionContext,
  type ClaimOutcome,
  createAnnotationBuffer,
  createStepApi,
  createStorageShim,
  defineLazyAIContext,
  discardUnreferencedBlobs,
  failStageAndRun,
  HOST_DEFAULTS,
  handleClaimOutcome,
  isRetryableStageError,
  loadWorkflowContext,
  markStageCancelled,
  normalizeAnnotateArgs,
  publishStageKeys,
  reopenFailedSteps,
  resolveStageInput,
  retryBackoffMs,
  saveStageArtifacts,
  saveStageOutput,
  toErrorMessage,
  toOutboxEvents,
  willRetryStage,
  withClaimedRun,
} from "../helpers/index.js";
import { fenceRunWrites } from "../helpers/run-writes.js";
import { pendingWaits, waitTimeoutPatch } from "../helpers/step-api.js";
import type { HandlerResult, KernelDeps } from "../kernel";
import type {
  ActivityRunInput,
  WorkflowRunRecord,
  WorkflowStageRecord,
} from "../ports.js";

async function settleSuspendedJobRow(
  stage: WorkflowStageRecord,
  deps: KernelDeps,
): Promise<void> {
  const jobs = await deps.jobTransport.getJobsByWorkflowRun(
    stage.workflowRunId,
    { includePayload: false, stageId: stage.stageId },
  );
  for (const job of jobs) {
    if (job.stageId !== stage.stageId || job.status !== "SUSPENDED") continue;
    if (stage.status === "COMPLETED") await deps.jobTransport.complete(job.id);
    else
      await deps.jobTransport.fail(
        job.id,
        stage.errorMessage ?? "Stage failed",
        false,
      );
  }
  // Clear the durable retry marker only after every job write succeeds.
  // The version guard prevents a delayed settlement from clearing a new poll.
  try {
    await deps.persistence.updateStage(stage.id, {
      expectedVersion: stage.version,
      nextPollAt: null,
    });
  } catch (error) {
    if (!(error instanceof StaleVersionError)) throw error;
  }
}

async function completeSuspendedJobRow(
  workflowRunId: string,
  stageId: string,
  deps: KernelDeps,
): Promise<void> {
  const stage = await deps.persistence.getStage(workflowRunId, stageId);
  if (stage?.status === "COMPLETED") await settleSuspendedJobRow(stage, deps);
}

async function failSuspendedJobRow(
  workflowRunId: string,
  stageId: string,
  _error: string,
  deps: KernelDeps,
): Promise<void> {
  const stage = await deps.persistence.getStage(workflowRunId, stageId);
  if (stage?.status === "FAILED") await settleSuspendedJobRow(stage, deps);
}

/**
 * Fails a suspended stage before its resume operation ever runs (workflow
 * missing from the registry, or the stage no longer supports its configured
 * resume strategy) — the run itself isn't touched, unlike
 * `failStageAndRun`, since these are pre-flight config problems rather
 * than a checkCompletion outcome.
 */
async function failStageOnly(
  stageRecord: WorkflowStageRecord,
  errorMessage: string,
  deps: KernelDeps,
  postCommits: Array<() => Promise<void>>,
): Promise<number> {
  try {
    await deps.persistence.withTransaction(async (tx) => {
      await tx.updateStage(stageRecord.id, {
        status: "FAILED",
        completedAt: deps.clock.now(),
        errorMessage,
        nextPollAt: deps.clock.now(),
        // A host that completed the stage since the claim keeps it.
        expectedVersion: stageRecord.version,
      });
      await tx.appendOutboxEvents(
        toOutboxEvents(stageRecord.workflowRunId, [
          {
            type: "stage:failed",
            timestamp: deps.clock.now(),
            workflowRunId: stageRecord.workflowRunId,
            stageId: stageRecord.stageId,
            stageName: stageRecord.stageName,
            error: errorMessage,
          },
        ]),
      );
    });
  } catch (error) {
    if (error instanceof StaleVersionError) return 0;
    throw error;
  }
  postCommits.push(() =>
    failSuspendedJobRow(
      stageRecord.workflowRunId,
      stageRecord.stageId,
      errorMessage,
      deps,
    ),
  );
  return 1;
}

type ReplayOutcome = "resumed" | "suspended" | "retrying" | "failed" | "skip";

/**
 * `suspendedState.metadata` key counting the consecutive replays of this
 * suspension that threw and were retried. A replay that suspends again
 * writes a fresh state, which ends the streak.
 */
const REPLAY_FAILURES_KEY = "__replayFailures";

/**
 * Where the failed replay stands against the stage's attempt budget, read
 * the way `job.execute` is told it: the attempt is the one the SUSPENDED
 * job row carries (the execution that suspended; polls never advance it)
 * plus the retries this suspension has already spent, and the budget is the
 * row's `maxAttempts`. A stage with no job row (no host loop ever ran it)
 * is on its first attempt with the host default budget.
 */
interface ReplayAttemptBudget {
  attempt: number;
  maxAttempts: number;
  failures: number;
  retryPolicy?: JobRetryBackoff | null;
}

async function replayAttemptBudget(
  stageRecord: WorkflowStageRecord,
  deps: KernelDeps,
): Promise<ReplayAttemptBudget> {
  const jobs = await deps.jobTransport.getJobsByWorkflowRun(
    stageRecord.workflowRunId,
    { includePayload: false, stageId: stageRecord.stageId },
  );
  // The SUSPENDED row, or the RUNNING one whose suspension the host has
  // not acknowledged yet: either carries the delivery's real budget.
  const ofStage = jobs.filter((j) => j.stageId === stageRecord.stageId);
  const job =
    ofStage.find((j) => j.status === "SUSPENDED") ??
    ofStage.find((j) => j.status === "RUNNING");
  const failures = replayFailuresOf(stageRecord);
  return {
    attempt: (job?.attempt ?? 1) + failures,
    maxAttempts: job?.maxAttempts ?? HOST_DEFAULTS.maxAttempts,
    failures,
    retryPolicy: job?.retryPolicy,
  };
}

/** The retries this suspension has spent (see `REPLAY_FAILURES_KEY`). */
function replayFailuresOf(stageRecord: WorkflowStageRecord): number {
  const spent = (
    stageRecord.suspendedState as {
      metadata?: Record<string, unknown>;
    } | null
  )?.metadata?.[REPLAY_FAILURES_KEY];
  return typeof spent === "number" ? spent : 0;
}

/** The stage's suspended state without its retry streak. */
function withoutReplayFailures(stageRecord: WorkflowStageRecord): object {
  const state = stageRecord.suspendedState as {
    metadata?: Record<string, unknown>;
  };
  const { [REPLAY_FAILURES_KEY]: _spent, ...metadata } = state.metadata ?? {};
  return { ...state, metadata };
}

/**
 * Records one retry of a suspended stage, shared by the replay and the
 * legacy `checkCompletion` path: the stage stays SUSPENDED with its claim
 * written back as a short backoff (`attempt` + 1, the error on
 * `errorMessage`, the spent retries in `suspendedState.metadata`) and
 * `stage:retrying` is emitted. The next poll runs it again.
 */
async function recordStageRetry(
  stageRecord: WorkflowStageRecord,
  run: WorkflowRunRecord,
  message: string,
  budget: ReplayAttemptBudget,
  annotations: CreateAnnotationInput[],
  deps: KernelDeps,
): Promise<ClaimOutcome<void>> {
  const metadata = (
    stageRecord.suspendedState as {
      metadata?: Record<string, unknown>;
    } | null
  )?.metadata;
  const now = deps.clock.now().getTime();
  const deadlines = await optedInWaitDeadlines(stageRecord, deps).catch(
    () => undefined,
  );
  // Give an already-due wait the default retry delay so the next poll can
  // settle its timeout. A later pending wait can still shorten that delay.
  const retryAt =
    now +
    retryBackoffMs(
      budget.attempt,
      deadlines?.hasExpired ? undefined : budget.retryPolicy,
    );
  return withClaimedRun(
    stageRecord.workflowRunId,
    run.version,
    deps,
    async (tx) => {
      await tx.updateStage(stageRecord.id, {
        attempt: stageRecord.attempt + 1,
        errorMessage: message,
        // A job that finished the stage meanwhile keeps its outcome.
        expectedVersion: stageRecord.version,
        nextPollAt: new Date(Math.min(retryAt, deadlines?.next ?? retryAt)),
        suspendedState: {
          ...(stageRecord.suspendedState as object),
          metadata: {
            ...metadata,
            [REPLAY_FAILURES_KEY]: budget.failures + 1,
          },
        },
      });
      if (annotations.length > 0) {
        await tx.appendAnnotations(annotations);
      }
      await tx.appendOutboxEvents(
        toOutboxEvents(stageRecord.workflowRunId, [
          {
            type: "stage:retrying",
            timestamp: deps.clock.now(),
            workflowRunId: stageRecord.workflowRunId,
            stageId: stageRecord.stageId,
            stageName: stageRecord.stageName,
            attempt: budget.attempt,
            maxAttempts: budget.maxAttempts,
            error: message,
          },
          ...buildAnnotationEvents(annotations, deps.clock.now()),
        ]),
      );
    },
  );
}

/**
 * Shortest lease a poller takes on a suspended stage when it claims it
 * (Phase 0). A stage's own `pollInterval` wins when longer.
 */
const MIN_CLAIM_LEASE_MS = 60_000;

/**
 * Phase 0: claims a suspended stage for this poller before any work is
 * done on it. The claim is a compare-and-set on the stage row — bump
 * `nextPollAt` to `now + lease`, guarded by the row's `version` — issued
 * outside the per-stage transaction so a second poller reading the same
 * stage sees the bump (or, on Postgres, blocks on the row and then sees
 * its own guarded update touch zero rows).
 *
 * Returns the claimed record with `version` advanced by one (any later
 * version-guarded write on the stage still matches), or `null` when another
 * poller already holds the stage (`StaleVersionError`): the caller skips it.
 *
 * The lease is `max(pollInterval, MIN_CLAIM_LEASE_MS)` but never later than
 * `maxWaitUntil` when that deadline is still ahead, so a wait that times out
 * during the lease is noticed at the deadline rather than after the lease.
 * A deadline that has already passed is about to be handled by this very
 * pass (it fails the stage), so it does not shorten the lease.
 *
 * Every outcome branch of the handler ends by writing `nextPollAt`
 * explicitly (a re-suspend writes `pollConfig.nextPollAt`, not-ready writes
 * `now + pollInterval`, completed/failed keep a job-settlement retry marker until acknowledged,
 * cancelled writes `null`, a skipped
 * claim outcome hands the stage back through `releaseStageClaim`). The
 * lease value therefore only survives when the process dies mid-replay —
 * in which case the stage is picked up again by whichever poller runs
 * after the lease elapses.
 *
 * Why not a Postgres advisory lock (evaluated, rejected)
 * ------------------------------------------------------
 * A session-level advisory lock releases the instant the connection dies,
 * which would close the stale-lock window this lease leaves behind. It is
 * the wrong tool here, for four independent reasons — any one of them
 * fatal:
 *
 *  1. An advisory lock belongs to the *connection*, not to the task. The
 *     lock has to span `checkCompletion()`'s HTTP call and the per-stage
 *     transaction that follows it, so it cannot be `pg_advisory_xact_lock`
 *     (released at COMMIT, mid-replay) and must be a session lock. Session
 *     locks are re-entrant within a session: two pollers handed the same
 *     pooled connection both win `pg_try_advisory_lock` on the same key, so
 *     single flight fails exactly where concurrency is highest.
 *  2. PgBouncer in transaction mode does not support session-level advisory
 *     locks — statements land on different server connections and the lock
 *     leaks with nothing to release it.
 *  3. The serverless host has no long-lived connection to own a session
 *     lock, so it would need this lease as a fallback regardless.
 *  4. It cannot coexist with a consumer running the kernel inside their own
 *     transaction under row-level security — the property nothing may
 *     compromise. A session lock taken inside their transaction is *not*
 *     released at their COMMIT: it leaks into their pooled connection.
 *     Worse, the advisory namespace is one 64-bit integer space, global to
 *     the database and invisible to RLS: a tenant blocked on another
 *     tenant's key sees that key in `pg_locks` and waits on it, with no
 *     policy able to intervene. Row-level security cannot scope a lock it
 *     cannot see.
 *
 * On top of that, `Persistence` has no raw-SQL escape hatch and SQLite has
 * no advisory locks, so the port would grow a Postgres-only optional method
 * whose fallback is this lease anyway. The `nextPollAt` claim stays.
 */
async function claimSuspendedStage(
  stageRecord: WorkflowStageRecord,
  deps: KernelDeps,
): Promise<WorkflowStageRecord | null> {
  const now = deps.clock.now().getTime();
  let leaseUntil =
    now + Math.max(stageRecord.pollInterval ?? 0, MIN_CLAIM_LEASE_MS);
  const deadline = stageRecord.maxWaitUntil?.getTime();
  if (deadline !== undefined && deadline > now && deadline < leaseUntil) {
    leaseUntil = deadline;
  }
  if (isDurableStage(stageRecord)) {
    // If this poller dies mid-replay, a wait the replay opened is not in the
    // stored schedule: the lease bounds how long it goes unseen.
    leaseUntil = Math.min(leaseUntil, now + MIN_CLAIM_LEASE_MS);
    // `maxWaitUntil` may name the deadline this pass settles; a later one
    // must still bound the lease.
    const deadlines = await optedInWaitDeadlines(stageRecord, deps).catch(
      () => undefined,
    );
    const waitDeadline = deadlines?.next;
    if (waitDeadline !== undefined && waitDeadline < leaseUntil) {
      leaseUntil = waitDeadline;
    }
  }
  const nextPollAt = new Date(leaseUntil);
  try {
    await deps.persistence.updateStage(stageRecord.id, {
      nextPollAt,
      expectedVersion: stageRecord.version,
    });
  } catch (error) {
    if (error instanceof StaleVersionError) return null;
    throw error;
  }
  return { ...stageRecord, nextPollAt, version: stageRecord.version + 1 };
}

/**
 * Hands a claimed stage back so it is polled again instead of waiting out
 * the claim lease. Version-guarded: when the row was written since the
 * claim (the cancel cascade, a later claimant after the lease elapsed),
 * that writer's `nextPollAt` stands.
 *
 * `nextPollAt` defaults to now, which is right for a *transient* skip (the
 * run was claimed by another writer, or is no longer RUNNING): the
 * condition clears next tick, so making the stage immediately eligible
 * again costs one extra visit. It is wrong for a condition that persists,
 * and callers whose reason lasts for a whole deploy — a run this build
 * cannot serve — must pass the deadline the row already carried instead.
 * Released to now, such a stage is re-claimed and re-released every tick
 * forever, two version-bumping writes each time, and because it never
 * leaves the ready set it permanently occupies one of the tick's candidate
 * slots and pushes servable stages out of the window.
 */
/**
 * Whether the stage row moved on while this poller ran user code: a job
 * completed it, a cancel or redrive replaced it, another poller took it
 * over. Checked before the poller's first write, and every Phase-2 stage
 * write is fenced on the claimed version too, so a superseded poll commits
 * nothing. Output and artifacts go to the stage's own keys before the
 * fenced write, as on main: a poll superseded between this check and that
 * write has overwritten the winner's bytes. What user code itself wrote meanwhile (`ctx.storage`,
 * `ctx.log`, step rows) is not covered. A failed read proceeds: the fenced
 * write is the guard, and a read error is not a failure of the user code.
 */
async function superseded(
  stageRecord: WorkflowStageRecord,
  deps: KernelDeps,
): Promise<false | { status: string | undefined }> {
  const current = await deps.persistence
    .getStage(stageRecord.workflowRunId, stageRecord.stageId)
    .catch(() => stageRecord);
  return current?.id !== stageRecord.id ||
    current.version !== stageRecord.version
    ? { status: current?.id === stageRecord.id ? current.status : undefined }
    : false;
}

async function releaseStageClaim(
  stageRecord: WorkflowStageRecord,
  deps: KernelDeps,
  nextPollAt?: Date,
): Promise<void> {
  try {
    await deps.persistence.updateStage(stageRecord.id, {
      nextPollAt: nextPollAt ?? deps.clock.now(),
      expectedVersion: stageRecord.version,
    });
  } catch (error) {
    if (error instanceof StaleVersionError) return;
    throw error;
  }
}

function isDurableStage(stageRecord: WorkflowStageRecord): boolean {
  const metadata = (
    stageRecord.suspendedState as { metadata?: Record<string, unknown> } | null
  )?.metadata;
  return metadata?.[DURABLE_SUSPEND_MARKER] === true;
}

/** Deadlines among a durable stage's pending waits with an explicit `onTimeout`. */
async function optedInWaitDeadlines(
  stageRecord: WorkflowStageRecord,
  deps: KernelDeps,
): Promise<{ next: number | undefined; hasExpired: boolean } | undefined> {
  if (!deps.stepLedger || !isDurableStage(stageRecord)) return;
  const now = deps.clock.now().getTime();
  let next: number | undefined;
  let hasExpired = false;
  for (const record of await pendingWaits(deps.stepLedger, stageRecord.id)) {
    if (record.waitState?.onTimeout === undefined) continue;
    const deadline = record.deadlineAt!.getTime();
    if (deadline <= now) {
      hasExpired = true;
    } else if (next === undefined || deadline < next) {
      next = deadline;
    }
  }
  return { next, hasExpired };
}

async function settleExpiredDurableWait(
  stageRecordId: string,
  deps: KernelDeps,
): Promise<void> {
  if (!deps.stepLedger) return;
  const now = deps.clock.now().getTime();
  let failedDefault = false;
  // Waits with an explicit `onTimeout` can expire together: settle each
  // before another wait in the replay suspends the stage again. Of the
  // others, only the first expired wait is failed, as before.
  for (const record of await pendingWaits(deps.stepLedger, stageRecordId)) {
    if (record.deadlineAt!.getTime() > now) continue;
    if (record.waitState?.onTimeout === undefined) {
      if (failedDefault) continue;
      failedDefault = true;
    }
    const error = new StepTimeoutError(record.stepId);
    const patch = waitTimeoutPatch(record, error);
    const settled = await deps.stepLedger.compareAndSet(
      stageRecordId,
      record.stepId,
      { status: "pending", attempt: record.attempt },
      patch,
    );
    if (settled.applied && patch.status === "failed") throw error;
  }
}

/** Replays a durable stage's full execute context outside a transaction. */
async function replayStage(
  stageRecord: WorkflowStageRecord,
  run: WorkflowRunRecord,
  stageDef: Stage<any, any, any, any, any>,
  deps: KernelDeps,
  postCommits: Array<() => Promise<void>>,
): Promise<ReplayOutcome> {
  let built: ReturnType<typeof buildStageExecutionContext> | undefined;
  // What the body and its output write for the run is skipped once the run
  // has ended.
  const writes = fenceRunWrites(deps, run.id);

  try {
    const workflow = deps.registry.getWorkflow(run.workflowId);
    if (!workflow) {
      throw new Error(`Workflow ${run.workflowId} not found in registry`);
    }
    // The deadline's own write is a run write like the body's.
    await settleExpiredDurableWait(stageRecord.id, writes);
    const workflowContext = await loadWorkflowContext(run.id, deps);
    const rawInput = resolveStageInput(
      workflow,
      stageRecord.stageId,
      run,
      workflowContext,
    );
    const input: ActivityRunInput = {
      stageDef,
      workflowId: run.workflowId,
      tenantId: run.tenantId ?? undefined,
      labels: run.labels ?? undefined,
      workflowRunId: run.id,
      workflowType: run.workflowType,
      stageId: stageRecord.stageId,
      stageName: stageDef.name,
      stageNumber: stageRecord.stageNumber,
      stageRecordId: stageRecord.id,
      attempt: stageRecord.attempt,
      rawInput,
      config: {
        [stageRecord.stageId]: stageRecord.config ?? {},
      } as Record<string, unknown>,
      resumeState: stageRecord.suspendedState,
      workflowContext,
    };
    built = buildStageExecutionContext(input, writes);
    const result = await stageDef.execute(built.context);
    const moved = await superseded(stageRecord, deps);
    if (moved) {
      // A cancel moved the stage: the body that just ran may have created a
      // batch after `run.cancel` read the ledger; see `cancel-run-batches.ts`.
      if (moved.status === "CANCELLED") {
        await cancelRunBatches(stageRecord.workflowRunId, deps);
      }
      return "skip";
    }

    if (isSuspendedResult(result)) {
      const suspended = result as SuspendedResult;
      const nextPollAt = suspended.pollConfig.nextPollAt;
      const bufferedAnnotations = built.annotationBuffer.flush();
      const maxWaitUntil =
        suspended.pollConfig.maxWaitUntil ??
        new Date(deps.clock.now().getTime() + suspended.pollConfig.maxWaitTime);
      // A replay that is still waiting on the same durable step re-suspends
      // silently: the run already announced this suspension, and a poll
      // every few seconds must not re-emit `stage:suspended` /
      // `workflow:suspended` each time. The step id is the identity of the
      // wait (`batchId` is `step:<id>` for a durable wait, a retry and an
      // in-flight lease alike); the deadline is not part of it, so a stage
      // waiting on a leased step after a crash (whose 5s in-flight polls
      // each carry a fresh deadline) announces once too.
      const previous = stageRecord.suspendedState as
        | { batchId?: unknown }
        | null
        | undefined;
      const sameWait =
        previous?.batchId !== undefined &&
        previous.batchId === suspended.state.batchId;
      const claimResult = await withClaimedRun(
        stageRecord.workflowRunId,
        run.version,
        deps,
        async (tx) => {
          await tx.updateStage(stageRecord.id, {
            status: "SUSPENDED",
            suspendedState: suspended.state as any,
            nextPollAt,
            pollInterval: suspended.pollConfig.pollInterval,
            maxWaitUntil,
            metrics: suspended.metrics as any,
            expectedVersion: stageRecord.version,
          });
          if (bufferedAnnotations.length > 0) {
            await tx.appendAnnotations(bufferedAnnotations);
          }
          const suspensionEvents = sameWait
            ? []
            : [
                {
                  type: "stage:suspended" as const,
                  timestamp: deps.clock.now(),
                  workflowRunId: stageRecord.workflowRunId,
                  stageId: stageRecord.stageId,
                  stageName: stageRecord.stageName,
                  nextPollAt,
                },
                {
                  type: "workflow:suspended" as const,
                  timestamp: deps.clock.now(),
                  workflowRunId: stageRecord.workflowRunId,
                  stageId: stageRecord.stageId,
                },
              ];
          const events = [
            ...built!.progressEvents,
            ...suspensionEvents,
            ...buildAnnotationEvents(bufferedAnnotations, deps.clock.now()),
          ];
          if (events.length > 0) {
            await tx.appendOutboxEvents(
              toOutboxEvents(stageRecord.workflowRunId, events),
            );
          }
        },
      );
      if (await handleClaimOutcome(claimResult, stageRecord, deps))
        return "skip";
      return "suspended";
    }

    const stageResult = result as StageResult<unknown>;
    let validatedOutput = stageResult.output;
    if (stageResult.output !== undefined) {
      try {
        validatedOutput = stageDef.outputSchema.parse(stageResult.output);
      } catch (validationError) {
        await deps.persistence
          .createLog({
            workflowRunId: stageRecord.workflowRunId,
            workflowStageId: stageRecord.id,
            level: "WARN",
            message: `Stage ${stageRecord.stageId} execute output failed schema validation; persisting raw output`,
            metadata: { error: toErrorMessage(validationError) },
          })
          .catch(() => {});
      }
    }

    // Under this poll's own keys: only its fenced write below makes them
    // the stage's, and a poll that loses removes them again.
    const attemptKey = crypto.randomUUID();
    const outputKey = await saveStageOutput(
      stageRecord.workflowRunId,
      run.workflowType,
      stageRecord.stageId,
      validatedOutput,
      writes,
      attemptKey,
    );
    const artifactKeys =
      stageResult.artifacts && Object.keys(stageResult.artifacts).length > 0
        ? await saveStageArtifacts(
            stageRecord.workflowRunId,
            run.workflowType,
            stageRecord.stageId,
            stageResult.artifacts,
            writes,
            attemptKey,
          )
        : undefined;
    const duration =
      deps.clock.now().getTime() -
      (stageRecord.startedAt?.getTime() ?? deps.clock.now().getTime());
    const bufferedAnnotations = built.annotationBuffer.flush();
    const claimResult = await withClaimedRun(
      stageRecord.workflowRunId,
      run.version,
      deps,
      async (tx) => {
        await tx.updateStage(stageRecord.id, {
          status: "COMPLETED",
          completedAt: deps.clock.now(),
          duration,
          outputData: {
            _artifactKey: outputKey,
            ...(artifactKeys ? { _artifactKeys: artifactKeys } : {}),
          },
          nextPollAt: deps.clock.now(),
          metrics: stageResult.metrics as any,
          embeddingInfo: stageResult.embeddings as any,
          // A retried attempt that finished through a suspension: the
          // earlier attempt's error is stale, exactly as on direct completion.
          errorMessage: null,
          expectedVersion: stageRecord.version,
        });
        if (bufferedAnnotations.length > 0) {
          await tx.appendAnnotations(bufferedAnnotations);
        }
        const events = [
          ...built!.progressEvents,
          {
            type: "stage:completed" as const,
            timestamp: deps.clock.now(),
            workflowRunId: stageRecord.workflowRunId,
            stageId: stageRecord.stageId,
            stageName: stageRecord.stageName,
            duration,
          },
          ...buildAnnotationEvents(bufferedAnnotations, deps.clock.now()),
        ];
        await tx.appendOutboxEvents(
          toOutboxEvents(stageRecord.workflowRunId, events),
        );
      },
    );
    if (await handleClaimOutcome(claimResult, stageRecord, deps)) {
      await discardUnreferencedBlobs(
        stageRecord.workflowRunId,
        [outputKey, ...Object.values(artifactKeys ?? {})],
        deps,
      );
      return "skip";
    }
    await publishStageKeys(
      stageRecord.workflowRunId,
      run.workflowType,
      stageRecord.stageId,
      validatedOutput,
      stageResult.artifacts,
      writes,
      stageRecord.id,
      outputKey,
    );
    postCommits.push(() =>
      completeSuspendedJobRow(
        stageRecord.workflowRunId,
        stageRecord.stageId,
        deps,
      ),
    );
    return "resumed";
  } catch (error) {
    const message = toErrorMessage(error);
    // An expired wait and a step that refuses to be replayed are final
    // verdicts on this suspension; any other throw is retried exactly as
    // `job.execute` retries it (same classifier, same attempt budget).
    const retryable =
      isRetryableStageError(error) &&
      !(
        error instanceof StepTimeoutError ||
        error instanceof StepNotReplaySafeError
      );
    const budget = retryable
      ? await replayAttemptBudget(stageRecord, deps)
      : null;
    if (
      budget &&
      willRetryStage({
        attempt: budget.attempt,
        maxAttempts: budget.maxAttempts,
        retryable,
      })
    ) {
      // The stage stays SUSPENDED with its claim written back as a short
      // backoff: the next poll replays it, ledger kept, as attempt + 1.
      const claimResult = await recordStageRetry(
        stageRecord,
        run,
        message,
        budget,
        built?.annotationBuffer.flush() ?? [],
        deps,
      );
      if (await handleClaimOutcome(claimResult, stageRecord, deps))
        return "skip";
      await deps.persistence
        .createLog({
          workflowRunId: stageRecord.workflowRunId,
          workflowStageId: stageRecord.id,
          level: "WARN",
          message: `${message} (attempt ${budget.attempt} of ${budget.maxAttempts}; retry pending)`,
        })
        .catch(() => {});
      // After the commit: the retry is on record before a step is re-opened,
      // so a crash in between costs one attempt, never an uncounted rerun.
      await reopenFailedSteps(stageRecord.id, deps);
      return "retrying";
    }
    const claimResult = await failStageAndRun(
      stageRecord,
      run,
      message,
      built?.annotationBuffer.flush() ?? [],
      deps,
      { nextPollAt: deps.clock.now() },
    );
    if (await handleClaimOutcome(claimResult, stageRecord, deps)) return "skip";
    postCommits.push(() =>
      failSuspendedJobRow(
        stageRecord.workflowRunId,
        stageRecord.stageId,
        message,
        deps,
      ),
    );
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleStagePollSuspended(
  command: StagePollSuspendedCommand,
  deps: KernelDeps,
): Promise<HandlerResult<StagePollSuspendedResult>> {
  const maxChecks = command.maxChecks ?? 50;
  // The same answer `run.claimPending` derives, for the same reason: a
  // host must poll the suspended stages of the runs it would adopt, and
  // must not touch the ones it would not.
  const serves =
    command.serves === "all"
      ? undefined
      : (command.serves ?? servedDefinitions(deps.registry));
  await deps.persistence.ensureDefinitionVersioningDetected?.();

  // 1. Get the ready stages this build can serve, oldest deadline first
  //    and already capped (no transaction). Both narrowings are in the
  //    query: slicing an unfiltered, unordered result in JS let a stage
  //    this host cannot serve hold a candidate slot forever.
  const stagesToCheck = await deps.persistence.getSuspendedStages(
    deps.clock.now(),
    {
      limit: maxChecks,
      includeSettlements: true,
      ...(serves !== undefined ? { serves } : {}),
    },
  );

  let checked = 0;
  let resumed = 0;
  let failed = 0;
  const resumedWorkflowRunIds = new Set<string>();
  // INVARIANT: job writes run in _postCommit after stage transactions have
  // committed, never while holding their connection (see run-cancel.ts).
  // A terminal stage keeps nextPollAt until settlement succeeds. Polling a
  // fresh kernel retries that marker without replaying the stage body.
  const postCommits: Array<() => Promise<void>> = [];

  // 3. Process each suspended stage
  for (const candidate of stagesToCheck) {
    checked++;

    if (candidate.status === "COMPLETED" || candidate.status === "FAILED") {
      postCommits.push(() => settleSuspendedJobRow(candidate, deps));
      continue;
    }

    // ── Phase 0: claim the stage (no transaction) ──────────────────────
    // Another poller holds it → skip; nothing below runs for this stage.
    const stageRecord = await claimSuspendedStage(candidate, deps);
    if (!stageRecord) continue;

    // Resolves a Phase-2 claim outcome and, when the stage is to be
    // skipped, hands the claim back so the next tick retries it.
    const skipAfterClaim = async (
      claimResult: ClaimOutcome<unknown>,
    ): Promise<boolean> => {
      if (!(await handleClaimOutcome(claimResult, stageRecord, deps))) {
        return false;
      }
      await releaseStageClaim(stageRecord, deps);
      return true;
    };

    // 3a. Get workflow run (no transaction — read-only lookup)
    const run = await deps.persistence.getRun(stageRecord.workflowRunId);
    // A run that no longer exists leaves the lease in place: there is
    // nothing to resume, and the stage is revisited after the lease.
    if (!run) continue;

    // 3a.1 Skip cancelled runs — mark the suspended stage as cancelled
    if (run.status === "CANCELLED") {
      await markStageCancelled(stageRecord.id, deps, stageRecord.version);
      continue;
    }

    // 3b. Get workflow from registry
    const workflow = deps.registry.getWorkflow(run.workflowId);
    if (!workflow) {
      failed += await failStageOnly(
        stageRecord,
        `Workflow ${run.workflowId} not found in registry`,
        deps,
        postCommits,
      );
      continue;
    }

    // 3b.1 Definition pinning: a suspended stage belonging to a run this
    //      build does not serve is left for a build that does, rather
    //      than polled against a different pipeline shape. It is skipped,
    //      not failed — the run is intact and another process (or
    //      `run.redrive`) can carry it forward.
    //
    //      The claim is handed back rather than simply skipped. Phase 0
    //      has already pushed `nextPollAt` out by the claim lease
    //      (`MIN_CLAIM_LEASE_MS`, 60s), and holding it here would mean a
    //      host that *cannot* serve the run locks out the host that can:
    //      during a rolling deploy the old and new builds poll the same
    //      table, so an unserving host re-claiming every tick can starve
    //      the serving one indefinitely.
    //
    //      It is handed back to the deadline the row *already had*, not to
    //      now. This condition lasts for the whole deploy, so releasing to
    //      now would make the stage permanently ready and permanently
    //      re-claimed — see `releaseStageClaim`. Restoring the original
    //      deadline leaves the row exactly as it was found, which is what
    //      "this is not my work" should cost.
    //
    //      This is a backstop, not the mechanism: `getSuspendedStages`
    //      already filters on `serves`, so an unserving host normally
    //      never sees the row. It still fires for an adapter that cannot
    //      apply the filter, and for a run whose version changed between
    //      the query and the claim.
    if (!servesRun(run, workflow)) {
      await releaseStageClaim(
        stageRecord,
        deps,
        candidate.nextPollAt ?? undefined,
      );
      continue;
    }

    // 3c. Get stage definition
    const stageDef = workflow.getStage(stageRecord.stageId);
    const suspendedMetadata = (
      stageRecord.suspendedState as
        | { metadata?: Record<string, unknown> }
        | null
        | undefined
    )?.metadata;
    const isDurableReplay =
      suspendedMetadata?.[DURABLE_SUSPEND_MARKER] === true;
    if (!stageDef || (!isDurableReplay && !stageDef.checkCompletion)) {
      const errorMsg = !stageDef
        ? `Stage ${stageRecord.stageId} not found in workflow ${run.workflowId}`
        : `Stage ${stageRecord.stageId} does not support checkCompletion`;

      failed += await failStageOnly(stageRecord, errorMsg, deps, postCommits);
      continue;
    }

    if (isDurableReplay) {
      const outcome = await replayStage(
        stageRecord,
        run,
        stageDef,
        deps,
        postCommits,
      );
      if (outcome === "resumed") {
        resumed++;
        resumedWorkflowRunIds.add(stageRecord.workflowRunId);
      } else if (outcome === "failed") {
        failed++;
      } else if (outcome === "skip") {
        await releaseStageClaim(stageRecord, deps);
      }
      continue;
    }

    // 3d. Create storage shim and log function (uses non-transactional deps).
    // What checkCompletion writes for the run is skipped once it has ended.
    const writes = fenceRunWrites(deps, run.id);
    const storage = createStorageShim(
      stageRecord.workflowRunId,
      run.workflowType,
      writes,
    );

    const logFn = (
      level: "DEBUG" | "INFO" | "WARN" | "ERROR",
      message: string,
      meta?: Record<string, unknown>,
    ): void => {
      void deps.persistence
        .createLog({
          workflowRunId: stageRecord.workflowRunId,
          workflowStageId: stageRecord.id,
          level,
          message,
          metadata: meta,
        })
        .catch(() => {});
    };

    // Buffer annotations made during checkCompletion. Flushed inside
    // the Phase-2 transaction (via withClaimedRun) so they persist
    // atomically with the stage outcome — or are dropped if the
    // transaction rolls back on StaleVersionError, preventing the
    // phantom-annotation race the adversarial review surfaced.
    const annotationBuffer = createAnnotationBuffer();
    const annotateFn = ((...args: unknown[]) => {
      const stageScopeFields = {
        workflowRunId: stageRecord.workflowRunId,
        workflowStageRecordId: stageRecord.id,
        attempt: stageRecord.attempt,
        scope: "stage" as const,
        scopeId: stageRecord.stageId,
      };
      for (const { key, value, opts } of normalizeAnnotateArgs(args)) {
        if (value === undefined || value === null) continue;
        annotationBuffer.push({
          ...stageScopeFields,
          actor: opts?.actor,
          key,
          value,
          payload: opts?.payload,
          idempotencyKey: opts?.idempotencyKey,
          emitEvent: opts?.emitEvent,
        } satisfies CreateAnnotationInput);
      }
    }) as CheckCompletionContext<unknown>["annotate"];

    // 3e. Build check context
    const checkContextBase = defineLazyAIContext(
      {
        workflowRunId: run.id,
        stageId: stageRecord.stageId,
        stageRecordId: stageRecord.id,
        config: stageRecord.config || {},
        log: logFn,
        onLog: logFn,
        annotate: annotateFn,
        storage,
      },
      {
        workflowRunId: run.id,
        stageId: stageRecord.stageId,
        stageRecordId: stageRecord.id,
        tenantId: run.tenantId ?? undefined,
        labels: run.labels ?? undefined,
      },
      writes,
    );
    const checkContext = Object.assign(checkContextBase, {
      step: createStepApi({
        stageRecordId: stageRecord.id,
        stepLedger: writes.stepLedger,
        clock: deps.clock,
        onLog: (level, message) => void logFn(level, message),
        // A WARN naming a provider batch goes on the run: a redrive from
        // start deletes the stage record, and its logs with it.
        onBatchWarn: (message) =>
          void writeBatchWarn(
            deps.persistence,
            stageRecord.workflowRunId,
            message,
          ),
        onAnnotate: (key, value, opts) => annotateFn(key, value, opts),
        ai: () => checkContextBase.ai,
      }),
    });

    // Fails the stage and the run with `message`, as every terminal poll
    // outcome does.
    const failPolledStage = async (message: string): Promise<void> => {
      const claimResult = await failStageAndRun(
        stageRecord,
        run,
        message,
        annotationBuffer.flush(),
        deps,
        { nextPollAt: deps.clock.now() },
      );

      if (await skipAfterClaim(claimResult)) return;
      postCommits.push(() =>
        failSuspendedJobRow(
          stageRecord.workflowRunId,
          stageRecord.stageId,
          message,
          deps,
        ),
      );

      failed++;
    };

    // ── Phase 1: checkCompletion (no transaction) ────────────────────
    // External HTTP calls happen here — no DB connection held open. A throw
    // is checkCompletion's own verdict and fails the stage and the run on
    // this poll. Only this call is covered: what persists its answer is the
    // engine's, and is handled below.
    let checkResult: CompletionCheckResult<unknown>;
    try {
      checkResult = await stageDef.checkCompletion!(
        stageRecord.suspendedState as any,
        checkContext,
      );
      // Its fault, not a store's: a missing answer must not read as one.
      if (checkResult == null) {
        throw new TypeError(`checkCompletion returned ${checkResult}`);
      }
    } catch (error) {
      // Annotations recorded before the throw persist alongside the FAILED
      // outcome.
      await failPolledStage(toErrorMessage(error));
      continue;
    }

    try {
      const moved = await superseded(stageRecord, deps);
      if (moved) {
        // As after a durable replay: the callback may have created a batch
        // after `run.cancel` read the ledger.
        if (moved.status === "CANCELLED") {
          await cancelRunBatches(stageRecord.workflowRunId, deps);
        }
        continue;
      }

      // ── Phase 2: persist results (transaction) ─────────────────────
      if (checkResult.error) {
        const error = checkResult.error;
        const claimResult = await failStageAndRun(
          stageRecord,
          run,
          checkResult.error,
          annotationBuffer.flush(),
          deps,
          { nextPollAt: deps.clock.now() },
        );

        if (await skipAfterClaim(claimResult)) continue;
        postCommits.push(() =>
          failSuspendedJobRow(
            stageRecord.workflowRunId,
            stageRecord.stageId,
            error,
            deps,
          ),
        );

        failed++;
      } else if (checkResult.ready) {
        // Save output to blob store (not a DB operation)
        let outputRef: { _artifactKey: string } | undefined;
        let committedOutput: unknown;
        if (checkResult.output !== undefined) {
          let validatedOutput = checkResult.output;
          try {
            validatedOutput = stageDef.outputSchema.parse(checkResult.output);
          } catch (validationError) {
            // Fall back to raw output on validation failure
            logFn(
              "WARN",
              `Stage ${stageRecord.stageId} checkCompletion output failed schema validation; persisting raw output`,
              { error: toErrorMessage(validationError) },
            );
          }

          const outputKey = await saveStageOutput(
            stageRecord.workflowRunId,
            run.workflowType,
            stageRecord.stageId,
            validatedOutput,
            writes,
          );
          outputRef = { _artifactKey: outputKey };
          committedOutput = validatedOutput;
        }

        const duration =
          deps.clock.now().getTime() -
          (stageRecord.startedAt?.getTime() ?? deps.clock.now().getTime());

        const bufferedAnnotations = annotationBuffer.flush();
        const claimResult = await withClaimedRun(
          stageRecord.workflowRunId,
          run.version,
          deps,
          async (tx) => {
            await tx.updateStage(stageRecord.id, {
              status: "COMPLETED",
              completedAt: deps.clock.now(),
              duration,
              outputData: outputRef as any,
              nextPollAt: deps.clock.now(),
              metrics: checkResult.metrics as any,
              embeddingInfo: checkResult.embeddings as any,
              errorMessage: null,
              expectedVersion: stageRecord.version,
            });

            if (bufferedAnnotations.length > 0) {
              await tx.appendAnnotations(bufferedAnnotations);
            }

            await tx.appendOutboxEvents(
              toOutboxEvents(stageRecord.workflowRunId, [
                {
                  type: "stage:completed",
                  timestamp: deps.clock.now(),
                  workflowRunId: stageRecord.workflowRunId,
                  stageId: stageRecord.stageId,
                  stageName: stageRecord.stageName,
                  duration,
                },
                ...buildAnnotationEvents(bufferedAnnotations, deps.clock.now()),
              ]),
            );
          },
        );

        if (await skipAfterClaim(claimResult)) {
          // Saved under this poll's own key (saveStageOutput): a poll that
          // lost removes it again.
          await discardUnreferencedBlobs(
            stageRecord.workflowRunId,
            outputRef ? [outputRef._artifactKey] : [],
            deps,
          );
          continue;
        }
        if (outputRef) {
          await publishStageKeys(
            stageRecord.workflowRunId,
            run.workflowType,
            stageRecord.stageId,
            committedOutput,
            undefined,
            writes,
            stageRecord.id,
            outputRef._artifactKey,
          );
        }

        resumed++;
        resumedWorkflowRunIds.add(stageRecord.workflowRunId);
        // Resuming here bypasses the normal job.execute → jobTransport
        // .complete() path entirely (this poll loop resumes stages
        // purely via persistence), so the SUSPENDED job row for this
        // stage is never marked complete. Without this, job_queue
        // accumulates a permanently-SUSPENDED row per suspended stage.
        postCommits.push(() =>
          completeSuspendedJobRow(
            stageRecord.workflowRunId,
            stageRecord.stageId,
            deps,
          ),
        );
      } else if (
        stageRecord.maxWaitUntil &&
        stageRecord.maxWaitUntil.getTime() <= deps.clock.now().getTime()
      ) {
        // Not ready, and the stage's maxWaitUntil deadline has now
        // passed. checkCompletion() didn't report its own deadline
        // error (stages that track their own deadline, e.g. remote
        // activity workers, already fail via checkResult.error above),
        // so this is the generic backstop: without it, a suspended
        // stage whose provider never reports readiness or an error
        // would reschedule via nextCheckIn forever.
        const timeoutError = `Stage ${stageRecord.stageId} exceeded maxWaitUntil (${stageRecord.maxWaitUntil.toISOString()}) while suspended`;
        const claimResult = await failStageAndRun(
          stageRecord,
          run,
          timeoutError,
          annotationBuffer.flush(),
          deps,
          { nextPollAt: deps.clock.now() },
        );

        if (await skipAfterClaim(claimResult)) continue;
        postCommits.push(() =>
          failSuspendedJobRow(
            stageRecord.workflowRunId,
            stageRecord.stageId,
            timeoutError,
            deps,
          ),
        );

        failed++;
        continue;
      } else {
        // Not ready -- update nextPollAt for next check
        const pollInterval =
          checkResult.nextCheckIn ?? stageRecord.pollInterval ?? 60000;

        const nextPollAt = new Date(deps.clock.now().getTime() + pollInterval);

        const bufferedAnnotations = annotationBuffer.flush();
        const claimResult = await withClaimedRun(
          stageRecord.workflowRunId,
          run.version,
          deps,
          async (tx) => {
            await tx.updateStage(stageRecord.id, {
              expectedVersion: stageRecord.version,
              nextPollAt,
              // A poll that persisted ends the streak of failed ones.
              ...(replayFailuresOf(stageRecord) > 0
                ? { suspendedState: withoutReplayFailures(stageRecord) }
                : {}),
            });

            if (bufferedAnnotations.length > 0) {
              await tx.appendAnnotations(bufferedAnnotations);
            }
          },
        );

        if (await skipAfterClaim(claimResult)) continue;
      }
    } catch (error) {
      // checkCompletion answered; the engine's own write of that answer
      // failed (a commit, the output blob). Retried exactly as a replay
      // that throws is: with the attempts the stage's job has left, the
      // stage SUSPENDED, `stage:retrying` emitted, the backoff growing.
      // With none left (or a deterministic error) it fails the stage and
      // the run with the store's error, as it did before. A store that is
      // down for the retry write too rejects the dispatch, as for a replay.
      const message = toErrorMessage(error);
      const retryable = isRetryableStageError(error);
      const budget = retryable
        ? await replayAttemptBudget(stageRecord, deps)
        : null;
      if (
        budget &&
        willRetryStage({
          attempt: budget.attempt,
          maxAttempts: budget.maxAttempts,
          retryable,
        })
      ) {
        const claimResult = await recordStageRetry(
          stageRecord,
          run,
          message,
          budget,
          annotationBuffer.flush(),
          deps,
        );
        if (await skipAfterClaim(claimResult)) continue;
        logFn(
          "WARN",
          `${message} (attempt ${budget.attempt} of ${budget.maxAttempts}; retry pending)`,
        );
        continue;
      }
      await failPolledStage(message);
    }
  }

  // Events are written directly to outbox per-stage above, so _events is empty
  return {
    checked,
    resumed,
    failed,
    resumedWorkflowRunIds: [...resumedWorkflowRunIds],
    _events: [],
    _postCommit: async () => {
      for (const postCommit of postCommits) {
        try {
          await postCommit();
        } catch {
          // The committed terminal stage retains nextPollAt. A later poll
          // retries settlement, including after a process exit.
        }
      }
    },
  };
}
