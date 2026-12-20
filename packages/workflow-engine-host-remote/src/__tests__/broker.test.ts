import { describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { InMemoryBrokerStore } from "../broker/store.js";
import { InMemoryObjectStore } from "../object-store.js";

function build() {
  let t = 0;
  const clock = { now: () => new Date(t) };
  const store = new InMemoryBrokerStore();
  const os = new InMemoryObjectStore(clock);
  let n = 0;
  const broker = new Broker({
    store,
    presigner: os,
    clock,
    staleLeaseMs: 1_000,
    stageCodeVersion: "v1",
    generateId: () => `id${n++}`,
  });
  return {
    broker,
    store,
    os,
    set: (ms: number) => {
      t = ms;
    },
  };
}

const submitReq = {
  workflowRunId: "r1",
  stageId: "download",
  stageName: "D",
  stageNumber: 1,
  input: { url: "x" },
  config: {},
  workflowContext: {},
  pollInterval: 100,
  maxWaitTime: 10_000,
};

// Allow another operation to commit between the broker read and its write.
function pauseNextWrite(store: InMemoryBrokerStore) {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const write = store.compareAndSet.bind(store);
  vi.spyOn(store, "compareAndSet").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return write(...args);
  });
  return { entered: entered.promise, resume: resume.resolve };
}

async function assignedTask() {
  const fixture = build();
  const { broker } = fixture;
  const { taskId } = await broker.submit(submitReq);
  const lease = (workerId: string) =>
    broker.lease({ workerId, stageIds: ["download"], stageCodeVersion: "v1" });
  const { leaseToken } = (await lease("first"))!;
  const report = (output: string) =>
    broker.report({
      taskId,
      leaseToken,
      outcome: { kind: "completed", output },
      logs: [],
      annotations: [],
      progress: [],
    });
  return { ...fixture, taskId, leaseToken, lease, report };
}

describe("Broker", () => {
  it("submit → lease hands out a task with a fencing token and a scoped grant", async () => {
    const { broker } = build();
    const { taskId } = await broker.submit(submitReq);
    const task = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    expect(task?.taskId).toBe(taskId);
    expect(task?.leaseToken).toBeTruthy();
    expect(task?.grant.prefix).toContain(`/${taskId}/`);
  });

  it("rejects a worker on stage-code-version mismatch", async () => {
    const { broker } = build();
    await broker.submit(submitReq);
    await expect(
      broker.lease({
        workerId: "w1",
        stageIds: ["download"],
        stageCodeVersion: "OLD",
      }),
    ).rejects.toThrow(/version/i);
  });

  it("re-leases a task whose heartbeat went stale (crash recovery)", async () => {
    const { broker, set } = build();
    await broker.submit(submitReq);
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(2_000); // exceeds staleLeaseMs (1_000) with no heartbeat
    const poll = await broker.poll(a!.taskId);
    expect(poll.state).toBe("pending");
    const b = await broker.lease({
      workerId: "w2",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    expect(b?.taskId).toBe(a!.taskId);
    expect(b?.leaseToken).not.toBe(a!.leaseToken);
  });

  it("fences a stale report after re-lease", async () => {
    const { broker, set } = build();
    await broker.submit(submitReq);
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(2_000);
    await broker.poll(a!.taskId); // re-leases
    await broker.lease({
      workerId: "w2",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    await expect(
      broker.report({
        taskId: a!.taskId,
        leaseToken: a!.leaseToken,
        outcome: { kind: "completed", output: {} },
        logs: [],
        annotations: [],
        progress: [],
      }),
    ).rejects.toThrow(/fenc|lease/i);
  });

  it("marks the task failed once the deadline passes", async () => {
    const { broker, set } = build();
    const { taskId } = await broker.submit({ ...submitReq, maxWaitTime: 500 });
    await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(1_000);
    const poll = await broker.poll(taskId);
    expect(poll.state).toBe("failed");
  });

  it("stores a completed report and returns it on poll", async () => {
    const { broker } = build();
    const { taskId } = await broker.submit(submitReq);
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    await broker.report({
      taskId,
      leaseToken: a!.leaseToken,
      outcome: { kind: "completed", output: { ok: 1 } },
      logs: [{ level: "INFO", message: "hi" }],
      annotations: [["k", "v"]],
      progress: [],
    });
    const poll = await broker.poll(taskId);
    expect(poll.state).toBe("reported");
    expect(poll.outcome).toEqual({ kind: "completed", output: { ok: 1 } });
    expect(poll.logs).toHaveLength(1);
    expect(poll.annotations).toEqual([["k", "v"]]);
  });

  it("rejects a duplicate report from the same worker (double-report guard)", async () => {
    const { broker } = build();
    const { taskId } = await broker.submit(submitReq);
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    const reportReq = {
      taskId,
      leaseToken: a!.leaseToken,
      outcome: { kind: "completed" as const, output: {} },
      logs: [],
      annotations: [],
      progress: [],
    };
    await broker.report(reportReq); // first report succeeds
    await expect(broker.report(reportReq)).rejects.toThrow(/ASSIGNED/i); // second report with same token rejected
  });

  it("accepts exactly one concurrent report for a lease", async () => {
    const { broker, taskId, report } = await assignedTask();
    const results = await Promise.allSettled([report("left"), report("right")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = results[0].status === "fulfilled" ? "left" : "right";
    expect(await broker.poll(taskId)).toMatchObject({
      state: "reported",
      outcome: { output: winner },
    });
  });

  it("fences a report if the task is reassigned before its write", async () => {
    const { broker, store, taskId, lease, report, set } = await assignedTask();
    set(2_000);
    const gate = pauseNextWrite(store);
    const late = report("stale");
    await gate.entered;
    await broker.poll(taskId);
    const next = await lease("second");
    gate.resume();
    await expect(late).rejects.toThrow(/fenced/);
    expect(await store.get(taskId)).toMatchObject({
      status: "ASSIGNED",
      leaseToken: next!.leaseToken,
      report: null,
    });
  });

  it("keeps a report committed while a stale poll was releasing the task", async () => {
    const { broker, store, taskId, set, report, lease } = await assignedTask();
    set(2_000);
    const gate = pauseNextWrite(store);
    const poll = broker.poll(taskId);
    await gate.entered;
    await report("finished");
    gate.resume();

    expect(await poll).toMatchObject({
      state: "reported",
      outcome: { output: "finished" },
    });
    expect(await lease("second")).toBeNull();
  });

  it("does not release a replacement lease on a second stale poll", async () => {
    const { broker, store, taskId, set, lease } = await assignedTask();
    set(2_000);
    const gate = pauseNextWrite(store);
    const delayed = broker.poll(taskId);
    await gate.entered;
    expect((await broker.poll(taskId)).state).toBe("pending");
    const next = await lease("second");
    gate.resume();

    expect((await delayed).state).toBe("assigned");
    expect(await store.get(taskId)).toMatchObject({
      status: "ASSIGNED",
      leaseToken: next!.leaseToken,
    });
  });

  it("keeps a lease refreshed between the stale check and release", async () => {
    const { broker, store, taskId, leaseToken, set } = await assignedTask();
    set(2_000);
    const gate = pauseNextWrite(store);
    const poll = broker.poll(taskId);
    await gate.entered;
    expect(await broker.heartbeat({ taskId, leaseToken })).toEqual({
      ok: true,
      cancel: false,
    });
    gate.resume();
    expect((await poll).state).toBe("assigned");
    expect(await store.get(taskId)).toMatchObject({
      leaseToken,
      leasedAt: 2_000,
    });
  });

  it("rejects a heartbeat if the poll released the lease first", async () => {
    const { broker, store, taskId, leaseToken, set } = await assignedTask();
    set(2_000);
    const gate = pauseNextWrite(store);
    const heartbeat = broker.heartbeat({ taskId, leaseToken });
    await gate.entered;
    expect((await broker.poll(taskId)).state).toBe("pending");
    gate.resume();
    expect(await heartbeat).toEqual({ ok: false, cancel: true });
    expect(await store.get(taskId)).toMatchObject({
      leaseToken: null,
      leasedAt: null,
    });
  });

  it("returns the winning deadline to concurrent submissions of one task", async () => {
    const { broker, store } = build();
    const taskId = "retry";
    const responses = await Promise.all(
      [1000, 2000].map((deadlineAt) =>
        broker.submit({ ...submitReq, taskId, deadlineAt }),
      ),
    );
    const saved = await store.get(taskId);
    expect(responses.map((r) => r.deadlineAt)).toEqual([
      saved!.deadline,
      saved!.deadline,
    ]);
    expect(saved!.status).toBe("PENDING");
  });

  it("propagates creation failures when no other submission succeeded", async () => {
    const { broker, store } = build();
    vi.spyOn(store, "create").mockRejectedValueOnce(
      new Error("store unavailable"),
    );
    await expect(broker.submit(submitReq)).rejects.toThrow("store unavailable");
  });

  it("presigns only within the task prefix", async () => {
    const { broker } = build();
    const { taskId } = await broker.submit(submitReq);
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    const ok = await broker.presign({
      taskId,
      leaseToken: a!.leaseToken,
      relKey: `${a!.grant.prefix}audio.bin`,
      op: "put",
    });
    expect(ok.url).toMatch(/^mem:\/\/put\//);
    await expect(
      broker.presign({
        taskId,
        leaseToken: a!.leaseToken,
        relKey: "someone-elses-key",
        op: "put",
      }),
    ).rejects.toThrow(/prefix|scope/i);
  });

  it("report throws after deadline (B2)", async () => {
    const { broker, set } = build();
    const { taskId } = await broker.submit({ ...submitReq, maxWaitTime: 500 });
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(1_000); // advance past deadline
    await expect(
      broker.report({
        taskId,
        leaseToken: a!.leaseToken,
        outcome: { kind: "completed", output: {} },
        logs: [],
        annotations: [],
        progress: [],
      }),
    ).rejects.toThrow(/deadline/i);
  });

  it("presign throws after deadline (B2)", async () => {
    const { broker, set } = build();
    const { taskId } = await broker.submit({ ...submitReq, maxWaitTime: 500 });
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(1_000); // advance past deadline
    await expect(
      broker.presign({
        taskId,
        leaseToken: a!.leaseToken,
        relKey: `${a!.grant.prefix}audio.bin`,
        op: "put",
      }),
    ).rejects.toThrow(/deadline/i);
  });

  it("should-fix 1: lease returns null and marks task FAILED when task is already past its deadline", async () => {
    const { broker, store, set } = build();
    // Submit a task with a short maxWaitTime
    const { taskId } = await broker.submit({ ...submitReq, maxWaitTime: 500 });
    // Advance clock past the deadline BEFORE leasing
    set(1_000);
    // lease() must NOT hand out the expired task — returns null
    const task = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    expect(task).toBeNull();
    // The task must now be FAILED in the store
    const record = await store.get(taskId);
    expect(record?.status).toBe("FAILED");
    expect(record?.failureError).toMatch(/deadline/i);
  });

  it("heartbeat returns cancel:true after deadline (B2)", async () => {
    const { broker, set } = build();
    const { taskId } = await broker.submit({ ...submitReq, maxWaitTime: 500 });
    const a = await broker.lease({
      workerId: "w1",
      stageIds: ["download"],
      stageCodeVersion: "v1",
    });
    set(1_000); // advance past deadline
    const hb = await broker.heartbeat({
      taskId,
      leaseToken: a!.leaseToken,
    });
    expect(hb.ok).toBe(false);
    expect(hb.cancel).toBe(true);
  });
});
