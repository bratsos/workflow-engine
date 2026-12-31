import { describe, expect, it, vi } from "vitest";
import { PrismaJobQueue } from "../../persistence/prisma/job-queue.js";
import type { EnginePrismaClient } from "../../persistence/prisma/prisma-client-type.js";

const job = { workflowRunId: "run", workflowId: "workflow", stageId: "one" };

describe("Prisma queue statement budgets", () => {
  it("uses a single insert for a group and maps unordered IDs back to inputs", async () => {
    const inputs = [
      job,
      { ...job, workflowRunId: "other" },
      { ...job, stageId: "two" },
    ];
    const jobQueue = {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createManyAndReturn: vi.fn(async () =>
        inputs.map((row, i) => ({ ...row, id: String(i) })).reverse(),
      ),
    };
    const transaction = vi.fn((operations: Promise<unknown>[]) =>
      Promise.all(operations),
    );
    const queue = new PrismaJobQueue({
      jobQueue,
      $transaction: transaction,
    } as unknown as EnginePrismaClient);
    expect(await queue.enqueueParallel(inputs)).toEqual(["0", "1", "2"]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(jobQueue.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { workflowRunId: "run", stageId: { in: ["one", "two"] } },
          { workflowRunId: "other", stageId: { in: ["one"] } },
        ],
      },
    });
    expect(jobQueue.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(jobQueue.createManyAndReturn).toHaveBeenCalledWith({
      data: expect.any(Array),
      select: { id: true, workflowRunId: true, stageId: true },
    });
  });

  it("reads just the SQLite candidate and the claimed row after the guard", async () => {
    const queryRaw = vi
      .fn(async (_sql: TemplateStringsArray): Promise<unknown[]> => [])
      .mockResolvedValueOnce(
        ["job_queue.createdAt", "bound"].map((col) => ({
          col,
          lo: "integer",
          hi: "integer",
        })),
      )
      .mockResolvedValueOnce([
        {
          id: "job",
          startedAt: null,
          leaseTimeoutMs: null,
          absoluteTimeoutMs: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          ...job,
          id: "job",
          payload: { _workflowId: job.workflowId },
          startedAt: new Date(),
          attempt: 1,
        },
      ]);
    const queue = new PrismaJobQueue(
      { $queryRaw: queryRaw } as unknown as EnginePrismaClient,
      { databaseType: "sqlite" },
    );
    await queue.verifyStorage();
    queryRaw.mockClear();
    expect(
      await queue.dequeue({
        serves: [{ workflowId: job.workflowId, version: "v1" }],
      }),
    ).toMatchObject({ jobId: "job", attempt: 1 });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    const [candidate, claim] = queryRaw.mock.calls.map(([sql]) =>
      sql.join("?"),
    );
    expect(candidate).toMatch(/json_each[\s\S]*LIMIT 1/);
    expect(candidate!.split("FROM")[0]).not.toContain("payload");
    expect(claim).toMatch(/RETURNING id,[\s\S]*payload/);
  });

  it("reduces PostgreSQL sweep results to a single count", async () => {
    const queryRaw = vi.fn(async (_sql: TemplateStringsArray) => [
      { n: 3000n },
    ]);
    const queue = new PrismaJobQueue({
      $queryRaw: queryRaw,
    } as unknown as EnginePrismaClient);
    expect(await queue.releaseStaleJobs(100)).toBe(3000);
    expect(await queue.expireRunawayJobs(100)).toBe(3000);
    expect(await queue.expireExplicitDeadlines()).toBe(3000);
    expect(queryRaw).toHaveBeenCalledTimes(3);
    for (const [sql] of queryRaw.mock.calls)
      expect(sql.join("?")).toContain("COUNT(*)");
  });

  it("does not fetch retry policy for a terminal failure", async () => {
    const jobQueue = {
      findUnique: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const queue = new PrismaJobQueue({
      jobQueue,
    } as unknown as EnginePrismaClient);
    const fence = { attempt: 1, startedAt: new Date() };
    expect(await queue.fail("job", "failed", false, fence)).toBe(
      "acknowledged",
    );
    expect(jobQueue.findUnique).not.toHaveBeenCalled();
    expect(jobQueue.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "job", status: "RUNNING", ...fence },
      data: expect.objectContaining({ status: "FAILED" }),
    });
  });

  it("scopes a heartbeat lookup to one job and omits the body", async () => {
    const findMany = vi.fn(async (_args: any) => [{ ...job, id: "job" }]);
    const queue = new PrismaJobQueue({
      jobQueue: { findMany },
    } as unknown as EnginePrismaClient);
    const [row] = await queue.getJobsByWorkflowRun("run", {
      includePayload: false,
      jobId: "job",
    });
    expect(findMany.mock.calls[0]![0].where).toEqual({
      workflowRunId: "run",
      id: "job",
    });
    const select = findMany.mock.calls[0]![0].select;
    expect(select).toMatchObject({
      status: true,
      startedAt: true,
      attempt: true,
    });
    expect(select.payload).toBeUndefined();
    expect(row).toMatchObject({ workflowId: "workflow", payload: {} });
  });
});
