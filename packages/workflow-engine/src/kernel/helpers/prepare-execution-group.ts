/**
 * Creates (or upserts) the stage records for one execution group and
 * returns a closure that enqueues jobs for the stages that ended up
 * PENDING. The enqueue itself is NOT performed here — every caller must
 * invoke the returned closure from `_postCommit`, after the transaction
 * that created these stage records has committed. Enqueueing
 * mid-transaction risks an orphan job if the transaction later rolls back
 * (jobTransport isn't part of the DB transaction, so its writes can't be
 * undone), and — worse — publishes a job whose run/stage rows are not yet
 * visible to any other connection, so a fast job loop dequeues it before
 * the claim commits and `job.execute` sees a still-PENDING run.
 *
 * Shared by three callers whose `attempt`/create semantics are each
 * intentionally different:
 *  - `run.claimPending` (`attemptMode: "none"`, `createMode: "upsert"`):
 *    first execution group of a fresh run; upsert tolerates orphaned
 *    stage rows from a previously-interrupted claim.
 *  - `run.transition` (`attemptMode: "none"`, `createMode: "upsert"`):
 *    a downstream stage that has never executed starts at attempt 0.
 *    `WorkflowStage.attempt` counts the executions of that stage's own
 *    row (job retries and `run.rerunFrom` reruns), so an upstream stage's
 *    retries must not be copied onto it. Upsert tolerates a re-dispatched
 *    transition.
 *  - `run.rerunFrom` (`attemptMode: "max+1"`, `createMode: "create"`,
 *    `filterPending: false`): the target group's prior stage records were
 *    just deleted, so every record here is guaranteed fresh — `create`
 *    avoids a needless upsert lookup and every stage is enqueued
 *    unconditionally (no PENDING filter needed). The new attempt is one
 *    past the max among the caller-supplied `attemptSourceStages`
 *    (typically the just-deleted records) so annotations from the new
 *    execution are distinguishable from those the rerun left behind.
 */

import type { JobRuntimeOptions } from "../../core/job-runtime.js";
import type { Workflow } from "../../core/workflow.js";
import type { EnqueueJobInput } from "../../persistence/interface.js";
import type { KernelDeps } from "../kernel.js";
import type { WorkflowRunRecord } from "../ports.js";
import { writeForRun } from "./run-writes.js";

export interface PrepareExecutionGroupOptions {
  /** Execution group to create/upsert stage records for. */
  groupIndex: number;
  /**
   * How to compute the `attempt` stamped on each new stage record:
   *  - `"none"` — omit `attempt` entirely (persistence defaults to 0).
   *  - `"max+1"` — one past the max `attempt` among `attemptSourceStages`.
   */
  attemptMode: "none" | "max+1";
  /**
   * `"upsert"` — idempotent create-or-update, safe to call repeatedly
   * (e.g. from a re-dispatched command or an orphaned stage row left by a
   * previously-interrupted claim).
   * `"create"` — unconditional insert. Only safe when the caller has
   * already guaranteed no conflicting record exists.
   */
  createMode: "upsert" | "create";
  /**
   * When true (default), only stages that end up PENDING are enqueued —
   * skips stages already RUNNING/COMPLETED/SUSPENDED from a prior partial
   * attempt. Set false when `createMode: "create"` already guarantees
   * every record is fresh, so every stage should be enqueued
   * unconditionally.
   */
  filterPending?: boolean;
  /** Attempt source for `attemptMode: "max+1"`; ignored otherwise. */
  attemptSourceStages?: ReadonlyArray<{ attempt: number }>;
}

export function stageJobOptions(
  workflow?: JobRuntimeOptions,
  stage?: JobRuntimeOptions,
): Pick<
  EnqueueJobInput,
  "maxAttempts" | "retryPolicy" | "leaseTimeoutMs" | "absoluteTimeoutMs"
> {
  const retry = stage?.jobRetry ?? workflow?.jobRetry;
  return {
    ...(retry
      ? { maxAttempts: retry.maxAttempts, retryPolicy: retry.backoff }
      : {}),
    leaseTimeoutMs: stage?.leaseTimeoutMs ?? workflow?.leaseTimeoutMs,
    absoluteTimeoutMs: stage?.absoluteTimeoutMs ?? workflow?.absoluteTimeoutMs,
  };
}

export async function prepareExecutionGroup(
  run: WorkflowRunRecord,
  workflow: Workflow<any, any>,
  deps: KernelDeps,
  options: PrepareExecutionGroupOptions,
): Promise<(postDeps: KernelDeps) => Promise<string[]>> {
  const { groupIndex, attemptMode, createMode, filterPending = true } = options;
  const stages = workflow.getStagesInExecutionGroup(groupIndex);

  let attempt: number | undefined;
  if (attemptMode === "max+1") {
    const source = options.attemptSourceStages ?? [];
    attempt =
      source.reduce((max, s) => (s.attempt > max ? s.attempt : max), 0) + 1;
  }

  const creates = stages.map((stage) => ({
    workflowRunId: run.id,
    stageId: stage.id,
    stageName: stage.name,
    stageNumber: workflow.getStageIndex(stage.id) + 1,
    executionGroup: groupIndex,
    status: "PENDING" as const,
    config: (run.config as any)?.[stage.id] || {},
    ...(attempt !== undefined ? { attempt } : {}),
  }));
  const inserted =
    stages.length > 1 &&
    (await deps.persistence.insertPendingStages?.(creates, createMode));
  const stagesToEnqueue: typeof stages = [];
  for (const [index, stage] of stages.entries()) {
    if (inserted && inserted.has(stage.id)) {
      stagesToEnqueue.push(stage);
      continue;
    }
    const create = creates[index]!;
    const record =
      createMode === "create"
        ? await deps.persistence.createStage(create)
        : await deps.persistence.upsertStage({
            workflowRunId: run.id,
            stageId: stage.id,
            create,
            update: {},
          });

    if (!filterPending || record.status === "PENDING") {
      stagesToEnqueue.push(stage);
    }
  }

  return (postDeps: KernelDeps) => {
    if (stagesToEnqueue.length === 0) return Promise.resolve([]);
    return enqueueForLiveRun(
      postDeps,
      run.id,
      stagesToEnqueue.map((stage) => ({
        workflowRunId: run.id,
        workflowId: run.workflowId,
        stageId: stage.id,
        priority: run.priority,
        payload: { config: run.config || {} },
        // Carried on the payload so the dequeue can decline a job whose
        // run this build cannot serve, without joining to workflow_runs.
        definitionVersion: run.definitionVersion,
        ...stageJobOptions(workflow, stage),
      })),
    );
  };
}

/**
 * Enqueues post-commit jobs for one run, then removes them again if the run
 * was deleted meanwhile. `run.purge` repeats its job cleanup after deleting
 * the run, so between the two a job enqueued late never outlives its run.
 */
export async function enqueueForLiveRun(
  deps: KernelDeps,
  workflowRunId: string,
  jobs: EnqueueJobInput[],
): Promise<string[]> {
  return (
    (await writeForRun(deps.persistence, workflowRunId, async () => {
      const ids = await deps.jobTransport.enqueueParallel(jobs);
      if (await deps.persistence.getRunStatus(workflowRunId)) return ids;
      await deps.jobTransport.deleteByRunAndStages(
        workflowRunId,
        jobs.map((job) => job.stageId),
      );
      return [];
    })) ?? []
  );
}
