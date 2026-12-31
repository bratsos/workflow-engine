// packages/workflow-engine-host-node/src/run-and-wait.ts
import {
  assertTimerMs,
  type Kernel,
  type RunCreateCommand,
} from "@bratsos/workflow-engine/kernel";
import type { NodeHost } from "./host.js";

export interface RunAndWaitPersistence {
  /** Optional narrow polling read. Full results are fetched at completion. */
  getRunStatus?(id: string): Promise<string | null>;
  getRun(id: string): Promise<{
    id: string;
    status: string;
    totalCost: number;
    totalTokens: number;
    startedAt: Date | null;
    completedAt: Date | null;
    duration: number | null;
    output: unknown | null;
  } | null>;
  getStagesByRun(
    runId: string,
    options?: { orderBy?: "asc" | "desc" },
  ): Promise<
    Array<{
      stageId: string;
      stageName: string;
      status: string;
      duration: number | null;
    }>
  >;
}

export interface StageStatus {
  stageId: string;
  stageName: string;
  status: string;
  duration: number | null;
}

export interface RunAndWaitResult {
  runId: string;
  status: "COMPLETED" | "FAILED" | "CANCELLED";
  stages: StageStatus[];
  totalCost: number;
  totalTokens: number;
  duration: number | null;
  output: unknown | null;
}

export interface RunAndWaitOptions {
  kernel: Kernel;
  persistence: RunAndWaitPersistence;
  host: NodeHost;
  command: RunCreateCommand;
  pollIntervalMs?: number;
  onStageChange?: (stages: StageStatus[]) => void;
  signal?: AbortSignal;
}

const TERMINAL_STATUSES = new Set<RunAndWaitResult["status"]>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

function isTerminalStatus(
  status: string,
): status is RunAndWaitResult["status"] {
  return TERMINAL_STATUSES.has(status as RunAndWaitResult["status"]);
}

export async function runAndWait(
  options: RunAndWaitOptions,
): Promise<RunAndWaitResult> {
  const {
    kernel,
    persistence,
    host,
    command,
    pollIntervalMs = 3_000,
    onStageChange,
    signal,
  } = options;
  // Before the run is created: a bad option must not leave one behind.
  assertTimerMs("pollIntervalMs", pollIntervalMs);

  const createResult = await kernel.dispatch(command);
  const runId = createResult.workflowRunId;

  const wasAlreadyRunning = host.getStats().isRunning;
  if (!wasAlreadyRunning) {
    await host.start();
  }

  try {
    return await pollUntilDone({
      runId,
      persistence,
      pollIntervalMs,
      onStageChange,
      signal,
    });
  } finally {
    if (!wasAlreadyRunning) {
      await host.stop();
    }
  }
}

async function pollUntilDone(opts: {
  runId: string;
  persistence: RunAndWaitPersistence;
  pollIntervalMs: number;
  onStageChange?: (stages: StageStatus[]) => void;
  signal?: AbortSignal;
}): Promise<RunAndWaitResult> {
  const { runId, persistence, pollIntervalMs, onStageChange, signal } = opts;
  let previousStageSnapshot = "";

  while (true) {
    if (signal?.aborted) {
      throw new Error("runAndWait aborted");
    }

    // An active poll needs neither large run documents nor the stage
    // history unless the caller asked for progress. Recheck the terminal
    // status on the full read because a redrive can race with the poll.
    const status = await persistence.getRunStatus?.(runId);
    if (status === null) throw new Error(`Run ${runId} not found`);
    const run =
      status !== undefined && !isTerminalStatus(status)
        ? undefined
        : await persistence.getRun(runId);
    if (run === null) throw new Error(`Run ${runId} not found`);
    if (!onStageChange && (!run || !isTerminalStatus(run.status))) {
      await sleep(pollIntervalMs, signal);
      continue;
    }

    const stages = await persistence.getStagesByRun(runId, { orderBy: "asc" });
    const stageStatuses: StageStatus[] = stages.map((s) => ({
      stageId: s.stageId,
      stageName: s.stageName,
      status: s.status,
      duration: s.duration,
    }));

    if (onStageChange) {
      const stageSnapshot = JSON.stringify(stageStatuses);
      if (stageSnapshot !== previousStageSnapshot) {
        previousStageSnapshot = stageSnapshot;
        onStageChange(stageStatuses);
      }
    }

    if (run && isTerminalStatus(run.status)) {
      return {
        runId,
        status: run.status,
        stages: stageStatuses,
        totalCost: run.totalCost,
        totalTokens: run.totalTokens,
        duration: run.duration,
        output: run.output,
      };
    }

    await sleep(pollIntervalMs, signal);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("runAndWait aborted"));
      return;
    }
    const id = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(id);
        reject(new Error("runAndWait aborted"));
      },
      { once: true },
    );
  });
}
