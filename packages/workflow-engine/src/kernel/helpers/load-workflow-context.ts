/**
 * Load workflow context from completed stages.
 *
 * For each completed stage, loads the output from BlobStore using
 * the _artifactKey stored in stage.outputData.
 */

import type { KernelDeps } from "../kernel.js";
import type { WorkflowStageRecord } from "../ports.js";

export async function loadWorkflowContext(
  workflowRunId: string,
  deps: KernelDeps,
): Promise<Record<string, unknown>> {
  const completedStages = await (deps.persistence.getCompletedStageOutputs?.(
    workflowRunId,
  ) ??
    deps.persistence.getStagesByRun(workflowRunId, {
      status: "COMPLETED",
      orderBy: "asc",
    }));
  return loadStageOutputs(workflowRunId, deps, completedStages);
}

export async function loadStageOutputs(
  workflowRunId: string,
  deps: Pick<KernelDeps, "blobStore">,
  completedStages: readonly Pick<
    WorkflowStageRecord,
    "stageId" | "outputData"
  >[],
): Promise<Record<string, unknown>> {
  const keys = new Set<string>();
  for (const stage of completedStages) {
    const key = (stage.outputData as { _artifactKey?: string } | null)
      ?._artifactKey;
    if (key) keys.add(key);
  }
  let blobs: Map<string, unknown> | undefined;
  if (keys.size > 1 && deps.blobStore.getMany) {
    // A custom store may reject the whole batch on one missing key. Retry
    // through its ordinary reader to retain the stage-specific diagnosis.
    try {
      blobs = await deps.blobStore.getMany([...keys]);
    } catch {
      // The per-key reader below reports the failing key.
    }
  }
  const context: Record<string, unknown> = {};

  for (const stage of completedStages) {
    const outputData = stage.outputData as any;
    if (outputData?._artifactKey) {
      const key = outputData._artifactKey as string;
      let blob: unknown;
      try {
        blob = blobs ? blobs.get(key) : await deps.blobStore.get(key);
      } catch (error) {
        throw new Error(
          `Blob "${key}" (output of stage ${stage.stageId}, run ${workflowRunId}) is not in the blob store: ${
            error instanceof Error ? error.message : String(error)
          }. Every process that executes or polls a run must share one BlobStore (see createPrismaBlobStore).`,
        );
      }
      if (blob === undefined || blob === null) {
        throw new Error(
          `Blob "${key}" (output of stage ${stage.stageId}, run ${workflowRunId}) is not in the blob store. Every process that executes or polls a run must share one BlobStore (see createPrismaBlobStore).`,
        );
      }
      context[stage.stageId] = blob;
    } else if (outputData && typeof outputData === "object") {
      context[stage.stageId] = outputData;
    }
  }

  return context;
}
