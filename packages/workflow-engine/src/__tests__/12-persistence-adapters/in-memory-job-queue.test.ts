import { describe, expect, it } from "vitest";
import { InMemoryJobQueue } from "../../testing/in-memory-job-queue.js";

const job = { workflowId: "wf", workflowRunId: "run", stageId: "stage" };

describe("in-memory job acknowledgements", () => {
  it("fences repeated same-millisecond claims after immediate deferral", async () => {
    const queue = new InMemoryJobQueue({ now: () => new Date(0) });
    const id = await queue.enqueue(job);
    const first = (await queue.dequeue())!;
    await queue.defer(id, new Date(0), "shutdown", first);
    const second = (await queue.dequeue())!;
    await queue.defer(id, new Date(0), "shutdown", second);
    const third = (await queue.dequeue())!;

    expect(third.attempt).toBe(1);
    expect(await queue.complete(id, first)).toBe("superseded");
    expect(await queue.complete(id, second)).toBe("superseded");
    expect(await queue.complete(id, third)).toBe("acknowledged");
  });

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
