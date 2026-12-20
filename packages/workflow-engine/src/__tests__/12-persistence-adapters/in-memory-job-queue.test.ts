import { describe, expect, it } from "vitest";
import { InMemoryJobQueue } from "../../testing/in-memory-job-queue.js";

const job = { workflowId: "wf", workflowRunId: "run", stageId: "stage" };

describe("in-memory job acknowledgements", () => {
  it("treats a fenced defer after deletion as superseded", async () => {
    const queue = new InMemoryJobQueue("worker");
    const id = await queue.enqueue(job);
    const claim = (await queue.dequeue())!;
    const fence = { attempt: claim.attempt, startedAt: claim.startedAt! };

    await queue.deleteByRunAndStages(job.workflowRunId, [job.stageId]);

    await expect(queue.defer(id, new Date(), "late", fence)).resolves.toBe(
      "superseded",
    );
    await expect(queue.defer(id, new Date(), "missing")).rejects.toThrow(
      "Job not found",
    );
  });
});
