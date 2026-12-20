/**
 * Kernel Tests: run.cancel command
 *
 * Tests for cancelling workflow runs via the kernel dispatch interface.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineStage } from "../../core/stage-factory.js";
import { WorkflowBuilder } from "../../core/workflow.js";
import { createTestKernel } from "../utils/index.js";

// Helper: create a simple passthrough stage
function createPassthroughStage(id: string, schema: z.ZodTypeAny) {
  return defineStage({
    id,
    name: `Stage ${id}`,
    schemas: { input: schema, output: schema, config: z.object({}) },
    async execute(ctx) {
      return { output: ctx.input };
    },
  });
}

// Helper: create a simple workflow with one stage
function createSimpleWorkflow(id: string = "test-workflow") {
  const schema = z.object({ data: z.string() });
  const stage = createPassthroughStage("stage-1", schema);
  return new WorkflowBuilder(id, "Test Workflow", "Test", schema, schema)
    .pipe(stage)
    .build();
}

// Helper: create a two-stage workflow
function createTwoStageWorkflow(id: string = "test-workflow") {
  const schema = z.object({ data: z.string() });
  const stage1 = createPassthroughStage("stage-1", schema);
  const stage2 = createPassthroughStage("stage-2", schema);
  return new WorkflowBuilder(id, "Test Workflow", "Test", schema, schema)
    .pipe(stage1)
    .pipe(stage2)
    .build();
}

describe("kernel: run.cancel", () => {
  it("cancels a running workflow", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, flush, persistence, eventSink } = createTestKernel([
      workflow,
    ]);

    // Create a run
    const createResult = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-1",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });
    await flush();
    eventSink.clear();

    // Update to RUNNING
    await persistence.updateRun(createResult.workflowRunId, {
      status: "RUNNING",
    });

    // Cancel
    const result = await kernel.dispatch({
      type: "run.cancel",
      workflowRunId: createResult.workflowRunId,
      reason: "user requested",
    });

    expect(result.cancelled).toBe(true);

    // Verify persistence
    const run = await persistence.getRun(createResult.workflowRunId);
    expect(run!.status).toBe("CANCELLED");

    // Verify event
    await flush();
    expect(eventSink.events).toHaveLength(1);
    expect(eventSink.events[0]!.type).toBe("workflow:cancelled");
  });

  it("returns cancelled=false for already completed workflow", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence } = createTestKernel([workflow]);

    const createResult = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-1",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });

    await persistence.updateRun(createResult.workflowRunId, {
      status: "COMPLETED",
    });

    const result = await kernel.dispatch({
      type: "run.cancel",
      workflowRunId: createResult.workflowRunId,
    });

    expect(result.cancelled).toBe(false);
  });

  it("returns cancelled=false for non-existent run", async () => {
    const { kernel } = createTestKernel([]);

    const result = await kernel.dispatch({
      type: "run.cancel",
      workflowRunId: "nonexistent",
    });

    expect(result.cancelled).toBe(false);
  });

  it("cancels the jobs of a run only after the transaction commits", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence, jobTransport } = createTestKernel([workflow]);
    const created = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-1",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });
    const other = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-2",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });
    const job = (workflowRunId: string, stageId: string) =>
      jobTransport.enqueue({
        workflowRunId,
        workflowId: "test-workflow",
        stageId,
      });
    await job(created.workflowRunId, "stage-1");
    const suspended = await job(created.workflowRunId, "stage-2");
    await job(other.workflowRunId, "stage-1");
    const taken = await jobTransport.dequeue();
    expect(taken?.jobId).toBeDefined();
    await jobTransport.suspend(suspended, new Date(Date.now() + 60_000));

    // The in-memory persistence has no transaction to roll back, so record
    // whether one is open at the moment the job transport is called.
    let inTransaction = false;
    const openAtCancel: boolean[] = [];
    const withTransaction = persistence.withTransaction.bind(persistence);
    persistence.withTransaction = async (fn) => {
      inTransaction = true;
      try {
        return await withTransaction(fn);
      } finally {
        inTransaction = false;
      }
    };
    const cancelByRun = jobTransport.cancelByRun.bind(jobTransport);
    jobTransport.cancelByRun = (id) => {
      openAtCancel.push(inTransaction);
      return cancelByRun(id);
    };

    await kernel.dispatch({
      type: "run.cancel",
      workflowRunId: created.workflowRunId,
    });

    expect(openAtCancel).toEqual([false]);
    const statuses = (runId: string) =>
      jobTransport
        .getAllJobs()
        .filter((j) => j.workflowRunId === runId)
        .map((j) => j.status)
        .sort();
    // The job a worker already holds is left to that worker.
    expect(statuses(created.workflowRunId)).toEqual(["CANCELLED", "RUNNING"]);
    expect(statuses(other.workflowRunId)).toEqual(["PENDING"]);
  });

  it.each([
    "snapshot",
    "write",
  ])("protects a redrive when cancellation pauses before the %s", async (pause) => {
    const workflow = createSimpleWorkflow();
    const { kernel, jobTransport } = createTestKernel([workflow]);
    const { workflowRunId } = await kernel.dispatch({
      type: "run.create",
      workflowId: workflow.id,
      input: { data: "hello" },
      idempotencyKey: "redrive",
    });
    await kernel.dispatch({ type: "run.claimPending", workerId: "worker" });
    const original = jobTransport.getAllJobs()[0]!.id;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    if (pause === "snapshot") {
      const read = jobTransport.getJobsByWorkflowRun.bind(jobTransport);
      jobTransport.getJobsByWorkflowRun = async (...args) => {
        jobTransport.getJobsByWorkflowRun = read;
        entered.resolve();
        await resume.promise;
        return read(...args);
      };
    } else {
      const cancel = jobTransport.cancelByRun.bind(jobTransport);
      jobTransport.cancelByRun = async (...args) => {
        entered.resolve();
        await resume.promise;
        return cancel(...args);
      };
    }

    const pending = kernel.dispatch({ type: "run.cancel", workflowRunId });
    await entered.promise;
    await kernel.dispatch({
      type: "run.redrive",
      workflowRunId,
      from: { kind: "start" },
    });
    resume.resolve();
    await pending;
    const jobs = jobTransport.getAllJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.id).not.toBe(original);
    expect(jobs[0]!.status).toBe("PENDING");
  });

  it("leaves the jobs of a run alone when its transaction does not commit", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence, jobTransport } = createTestKernel([workflow]);
    const created = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-1",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });
    await jobTransport.enqueue({
      workflowRunId: created.workflowRunId,
      workflowId: "test-workflow",
      stageId: "stage-1",
    });
    persistence.appendOutboxEvents = async () => {
      throw new Error("commit failed");
    };

    await expect(
      kernel.dispatch({
        type: "run.cancel",
        workflowRunId: created.workflowRunId,
      }),
    ).rejects.toThrow("commit failed");

    expect(jobTransport.getAllJobs().map((j) => j.status)).toEqual(["PENDING"]);
  });

  it("can cancel a pending workflow", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence } = createTestKernel([workflow]);

    const createResult = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-1",
      workflowId: "test-workflow",
      input: { data: "hello" },
    });

    const result = await kernel.dispatch({
      type: "run.cancel",
      workflowRunId: createResult.workflowRunId,
    });

    expect(result.cancelled).toBe(true);
    const run = await persistence.getRun(createResult.workflowRunId);
    expect(run!.status).toBe("CANCELLED");
  });

  it("keeps the outcome of a stage another execution ended after the cancel read it", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence } = createTestKernel([workflow]);
    const { workflowRunId } = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-ended",
      workflowId: "test-workflow",
      input: { data: "x" },
    });
    await kernel.dispatch({ type: "run.claimPending", workerId: "w" });
    const stage = (await persistence.getStage(workflowRunId, "stage-1"))!;
    expect(stage.status).not.toBe("COMPLETED");

    // A job's Phase 3 (fenced on the version it read) commits the stage
    // right after the cancel read it.
    const getStagesByRun = persistence.getStagesByRun.bind(persistence);
    persistence.getStagesByRun = async (id) => {
      const rows = await getStagesByRun(id);
      persistence.getStagesByRun = getStagesByRun;
      await persistence.updateStage(stage.id, {
        status: "COMPLETED",
        expectedVersion: stage.version,
      });
      return rows;
    };
    await kernel.dispatch({ type: "run.cancel", workflowRunId });

    expect((await persistence.getRun(workflowRunId))?.status).toBe("CANCELLED");
    expect((await persistence.getStage(workflowRunId, "stage-1"))?.status).toBe(
      "COMPLETED",
    );
  });

  it("re-reads a stage whose version moved without ending it, and cancels it", async () => {
    const workflow = createSimpleWorkflow();
    const { kernel, persistence } = createTestKernel([workflow]);
    const { workflowRunId } = await kernel.dispatch({
      type: "run.create",
      idempotencyKey: "key-moved",
      workflowId: "test-workflow",
      input: { data: "x" },
    });
    await kernel.dispatch({ type: "run.claimPending", workerId: "w" });
    const stage = (await persistence.getStage(workflowRunId, "stage-1"))!;

    // A write that does not end the stage (a signal's wake) moves its version.
    const getStagesByRun = persistence.getStagesByRun.bind(persistence);
    persistence.getStagesByRun = async (id) => {
      const rows = await getStagesByRun(id);
      persistence.getStagesByRun = getStagesByRun;
      await persistence.updateStage(stage.id, { nextPollAt: new Date() });
      return rows;
    };
    await kernel.dispatch({ type: "run.cancel", workflowRunId });

    expect((await persistence.getStage(workflowRunId, "stage-1"))?.status).toBe(
      "CANCELLED",
    );
  });
});
