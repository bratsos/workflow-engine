/**
 * Claim-check spilling for durable step results.
 *
 * A result above the soft threshold lives in the blob store and the ledger
 * row keeps only a reference — transparently, so the stage that stored it
 * reads the whole value back on replay.
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineWorkflow } from "../../core/workflow.js";
import { SpilledPayloadUnavailableError } from "../../kernel/errors.js";
import { runBlobPrefixes } from "../../kernel/handlers/run-purge.js";
import {
  createPayloadSpill,
  isSpillRef,
  listStepRows,
  stepSpillPrefix,
  stepWriteSpillPrefix,
  withStepResultSpill,
} from "../../kernel/spill.js";
import { FakeClock } from "../../kernel/testing/fake-clock.js";
import { InMemoryBlobStore } from "../../kernel/testing/in-memory-blob-store.js";
import { InMemoryStepLedger } from "../../testing/in-memory-step-ledger.js";
import { createTestHarness } from "../../testing/index.js";

function ledgerSetup() {
  const clock = new FakeClock();
  const blobStore = new InMemoryBlobStore();
  const ledger = new InMemoryStepLedger({ now: () => clock.now() });
  const spill = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
  return { blobStore, ledger, spilled: withStepResultSpill(ledger, spill) };
}

const RUNNING_RUN_STEP = {
  stageRecordId: "stage-1",
  stepId: "big",
  seq: 1,
  kind: "run",
  status: "running",
  attempt: 1,
  leaseExpiresAt: null,
  deadlineAt: null,
} as const;

describe("payload spill: codec", () => {
  it("preserves custom decoders when a transaction reader is available", async () => {
    const { persistence } = createTestHarness();
    const blobStore = Object.assign(new InMemoryBlobStore(), {
      transactionReads: () => ({ get: async () => "raw" }),
    });
    const spill = createPayloadSpill({ blobStore, thresholdBytes: 0 });
    const ref = await spill.pack("k", "stored");
    const reader = () => spill.transactionReads?.(persistence) ?? spill;
    expect(await reader().unpack!(ref)).toBe("raw");
    spill.unpack = async () => "decoded";
    expect(await reader().unpack!(ref)).toBe("decoded");
  });

  it("keeps a case-different prefix returned by an overbroad blob listing", async () => {
    const blobStore = new InMemoryBlobStore();
    await blobStore.put("stage/A/key", {});
    await blobStore.put("stage/a/key", {});
    blobStore.list = async () => ["stage/A/key", "stage/a/key"];
    await createPayloadSpill({ blobStore }).deleteUnder("stage/A/");
    expect(await blobStore.has("stage/A/key")).toBe(false);
    expect(await blobStore.has("stage/a/key")).toBe(true);
  });

  it("keeps a value at or below the threshold inline", async () => {
    const blobStore = new InMemoryBlobStore();
    const spill = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
    const value = { a: "x".repeat(10) };

    const packed = await spill.pack("k", value);

    expect(packed).toEqual(value);
    expect(isSpillRef(packed)).toBe(false);
    expect(await blobStore.list("")).toEqual([]);
  });

  it("spills a value above the threshold and returns a claim check", async () => {
    const blobStore = new InMemoryBlobStore();
    const spill = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
    const original = { a: "x".repeat(5000) };

    const ref = await spill.pack("k", original);

    expect(isSpillRef(ref)).toBe(true);
    if (isSpillRef(ref)) {
      expect(ref.key).toBe("k");
      expect(ref.bytes).toBeGreaterThan(5000);
    }
    expect(await blobStore.get("k")).toEqual(original);
    expect(await spill.unpack(ref)).toEqual(original);
  });

  it("passes null, undefined and a non-ref value through unpack unchanged", async () => {
    const blobStore = new InMemoryBlobStore();
    const spill = createPayloadSpill({ blobStore, thresholdBytes: 1000 });

    expect(await spill.unpack(null)).toBeNull();
    expect(await spill.unpack(undefined)).toBeUndefined();
    const nonRef = { hello: "world", count: 42 };
    expect(await spill.unpack(nonRef)).toEqual(nonRef);
  });

  it("an infinite threshold stops spilling but still resolves existing refs", async () => {
    const blobStore = new InMemoryBlobStore();
    const bounded = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
    const big = { text: "x".repeat(5000) };
    const ref = await bounded.pack("k", big);
    expect(isSpillRef(ref)).toBe(true);

    const unbounded = createPayloadSpill({
      blobStore,
      thresholdBytes: Number.POSITIVE_INFINITY,
    });

    const notSpilled = await unbounded.pack("k2", big);
    expect(notSpilled).toEqual(big);
    expect(isSpillRef(notSpilled)).toBe(false);
    expect(await unbounded.unpack(ref)).toEqual(big);
  });

  it("throws SpilledPayloadUnavailableError naming the key when the blob is gone", async () => {
    const wrote = createPayloadSpill({
      blobStore: new InMemoryBlobStore(),
      thresholdBytes: 1000,
    });
    const ref = await wrote.pack("missing-blob-key", {
      text: "x".repeat(5000),
    });

    // Another process, pointed at a different store.
    const reads = createPayloadSpill({
      blobStore: new InMemoryBlobStore(),
      thresholdBytes: 1000,
    });

    await expect(reads.unpack(ref)).rejects.toBeInstanceOf(
      SpilledPayloadUnavailableError,
    );
    await expect(reads.unpack(ref)).rejects.toThrow(/share one BlobStore/);
    await expect(reads.unpack(ref)).rejects.toThrow("missing-blob-key");
  });
});

describe("payload spill: step ledger", () => {
  it("batches selected results and still reports individual missing keys", async () => {
    const getMany = vi.fn(async (keys: readonly string[]) => {
      const values = new Map<string, unknown>();
      for (const key of keys)
        if (await store.has(key)) values.set(key, await store.get(key));
      return values;
    });
    const store = new InMemoryBlobStore();
    const spill = createPayloadSpill({
      blobStore: Object.assign(store, { getMany }),
      thresholdBytes: 0,
    });
    const ledger = withStepResultSpill(new InMemoryStepLedger(), spill);
    for (const stepId of ["a", "b", "c"]) {
      await ledger.claim({ ...RUNNING_RUN_STEP, stepId, result: { stepId } });
    }
    const selected = (row: { stepId: string }) => row.stepId !== "c";
    const read = await listStepRows(ledger, "stage-1", selected);
    expect(read.rows.map((row) => row.result)).toEqual([
      { stepId: "a" },
      { stepId: "b" },
    ]);
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany.mock.calls[0]![0]).toHaveLength(2);
    expect(await ledger.list("stage-1")).toHaveLength(3);
    expect(getMany).toHaveBeenCalledTimes(2);
    const missing = getMany.mock.calls[0]![0][0]!;
    await store.delete(missing);
    const partial = await listStepRows(ledger, "stage-1", selected);
    expect(partial.rows.map((row) => row.stepId)).toEqual(["b"]);
    expect(partial.unreadable).toMatchObject([{ stepId: "a", key: missing }]);
    await expect(ledger.list("stage-1")).rejects.toBeInstanceOf(
      SpilledPayloadUnavailableError,
    );

    // A decorator's reader takes precedence over the underlying batch.
    getMany.mockClear();
    spill.unpack = async () => "decoded";
    expect((await ledger.list("stage-1")).map((row) => row.result)).toEqual([
      "decoded",
      "decoded",
      "decoded",
    ]);
    expect(getMany).not.toHaveBeenCalled();
  });

  it("a large result is a reference in the row and the value to the reader", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    await spilled.claim({ ...RUNNING_RUN_STEP });

    const big = { text: "y".repeat(5000) };
    const updated = await spilled.update("stage-1", "big", {
      status: "completed",
      result: big,
      leaseExpiresAt: null,
    });

    expect(updated.result).toEqual(big);
    // The row itself holds only the claim check.
    const raw = await ledger.get("stage-1", "big");
    expect(isSpillRef(raw?.result)).toBe(true);
    expect(await blobStore.list(stepWriteSpillPrefix("stage-1"))).toHaveLength(
      1,
    );
    // Every read path resolves it.
    expect((await spilled.get("stage-1", "big"))?.result).toEqual(big);
    expect((await spilled.list("stage-1"))[0]?.result).toEqual(big);
  });

  it("a small result is untouched in the row", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    await spilled.claim({ ...RUNNING_RUN_STEP, stepId: "small" });

    const small = { text: "short" };
    await spilled.update("stage-1", "small", {
      status: "completed",
      result: small,
      leaseExpiresAt: null,
    });

    const raw = await ledger.get("stage-1", "small");
    expect(raw?.result).toEqual(small);
    expect(isSpillRef(raw?.result)).toBe(false);
    expect(await blobStore.list("")).toEqual([]);
  });

  it("clear removes the spilled blobs as well as the rows", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    await spilled.claim({ ...RUNNING_RUN_STEP });
    await spilled.update("stage-1", "big", {
      status: "completed",
      result: { text: "y".repeat(5000) },
      leaseExpiresAt: null,
    });
    expect(await blobStore.list(stepWriteSpillPrefix("stage-1"))).toHaveLength(
      1,
    );

    await spilled.clear("stage-1");

    expect(await ledger.list("stage-1")).toEqual([]);
    expect(await blobStore.list(stepWriteSpillPrefix("stage-1"))).toEqual([]);
  });

  it("clearExcept keeps the spilled blob of a preserved row and drops the rest", async () => {
    // Re-running a terminally failed stage preserves the rows naming an
    // external effect and re-opens them, so a preserved row's last result
    // must stay readable — including when it was spilled.
    const { blobStore, ledger, spilled } = ledgerSetup();
    expect(spilled.clearExcept).toBeTypeOf("function");
    for (const stepId of ["keep", "drop"]) {
      await spilled.claim({ ...RUNNING_RUN_STEP, stepId });
      await spilled.update("stage-1", stepId, {
        status: "completed",
        result: { text: `${stepId}-${"y".repeat(5000)}` },
        leaseExpiresAt: null,
      });
    }
    expect(await blobStore.list(stepWriteSpillPrefix("stage-1"))).toHaveLength(
      2,
    );

    await spilled.clearExcept?.("stage-1", ["keep"]);

    expect((await ledger.list("stage-1")).map((r) => r.stepId)).toEqual([
      "keep",
    ]);
    expect(await blobStore.list(stepWriteSpillPrefix("stage-1"))).toHaveLength(
      1,
    );
    expect(await spilled.get("stage-1", "keep")).toMatchObject({
      result: { text: `keep-${"y".repeat(5000)}` },
    });
  });
});

describe("payload spill: per-write keys", () => {
  it("survive the clearExcept of a release before 1.0.0-alpha.21", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    await spilled.claim({ ...RUNNING_RUN_STEP, stepId: "keep" });
    await spilled.update("stage-1", "keep", {
      status: "completed",
      result: { text: "y".repeat(5000) },
      leaseExpiresAt: null,
    });

    // What an older host's redrive runs (main's `withStepResultSpill`): it
    // deletes every key under the stage prefix but the flat `<step>.json` of
    // each retained row.
    const older = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
    const keepStepIds = ["keep"];
    await ledger.clearExcept("stage-1", keepStepIds);
    await older.deleteUnder(
      stepSpillPrefix("stage-1"),
      keepStepIds.map(
        (stepId) =>
          `${stepSpillPrefix("stage-1")}${encodeURIComponent(stepId)}.json`,
      ),
    );
    // And its whole-ledger clear lists the same prefix.
    await older.deleteUnder(stepSpillPrefix("other-stage"));

    expect(await spilled.get("stage-1", "keep")).toMatchObject({
      result: { text: "y".repeat(5000) },
    });
    // This release's purge lists both prefixes.
    expect(
      runBlobPrefixes({
        id: "run-1",
        workflowType: "wf",
        stageRecordIds: ["stage-1"],
      }),
    ).toEqual(
      expect.arrayContaining([
        stepSpillPrefix("stage-1"),
        stepWriteSpillPrefix("stage-1"),
      ]),
    );
  });

  it("a superseding write retires the blob the previous version named", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    await spilled.claim({ ...RUNNING_RUN_STEP });
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const row = await ledger.get("stage-1", "big");
      const outcome = await spilled.compareAndSet(
        "stage-1",
        "big",
        { status: row!.status, attempt: row!.attempt },
        { result: { text: `${i}-${"y".repeat(5000)}` } },
      );
      expect(outcome.applied).toBe(true);
      counts.push(
        (await blobStore.list(stepWriteSpillPrefix("stage-1"))).length,
      );
    }

    expect(counts).toEqual([1, 1, 1, 1]);
    expect((await spilled.get("stage-1", "big"))?.result).toEqual({
      text: `3-${"y".repeat(5000)}`,
    });
  });
});

describe("payload spill: rows an older release spilled to flat keys", () => {
  it("a write over one deletes neither its own flat key nor a sibling's that extends it", async () => {
    const { blobStore, ledger, spilled } = ledgerSetup();
    // Before 1.0.0-alpha.21 a row's blob was `<prefix><stepId>.json`, so
    // step "x.json" has a key that starts with step "x"'s.
    const older = createPayloadSpill({ blobStore, thresholdBytes: 1000 });
    const flat = (stepId: string) =>
      `${stepSpillPrefix("stage-1")}${encodeURIComponent(stepId)}.json`;
    for (const stepId of ["extract:0", "extract:0.json"]) {
      await ledger.claim({ ...RUNNING_RUN_STEP, stepId });
      await ledger.update("stage-1", stepId, {
        status: "completed",
        result: await older.pack(flat(stepId), { text: stepId.repeat(500) }),
        leaseExpiresAt: null,
      });
    }
    const deleted: string[] = [];
    const remove = blobStore.delete.bind(blobStore);
    blobStore.delete = async (key) => {
      deleted.push(key);
      return remove(key);
    };

    const outcome = await spilled.compareAndSet(
      "stage-1",
      "extract:0",
      { status: "completed" },
      { result: { text: "z".repeat(5000) } },
    );
    // An older writer that runs later reuses the flat key.
    await older.pack(flat("extract:0"), {
      text: "older writer again".repeat(100),
    });

    expect(outcome.applied).toBe(true);
    expect(deleted).toEqual([]);
    expect(await spilled.get("stage-1", "extract:0.json")).toMatchObject({
      result: { text: "extract:0.json".repeat(500) },
    });
    expect(await blobStore.get(flat("extract:0"))).toEqual({
      text: "older writer again".repeat(100),
    });
  });
});

describe("payload spill: end to end through the kernel", () => {
  it("a step result over the default threshold lives in the blob store and the stage still reads all of it", async () => {
    const In = z.object({});
    const workflow = defineWorkflow("step-spill-e2e", { input: In })
      .stage("stage-1", {
        schemas: {
          input: In,
          output: z.object({ length: z.number() }),
          config: z.object({}),
        },
        async execute(ctx) {
          const big = await ctx.step.run("big", async () => ({
            text: "z".repeat(70_000),
          }));
          return { output: { length: big.text.length } };
        },
      })
      .build();

    const harness = createTestHarness({ workflows: [workflow] });
    const result = await harness.run<{ length: number }>("step-spill-e2e", {});

    expect(result.status).toBe("COMPLETED");
    expect(result.output?.length).toBe(70_000);

    const stages = await harness.persistence.getStagesByRun(
      result.workflowRunId,
    );
    expect(stages).toHaveLength(1);

    // The row the kernel wrote carries a reference, not 70 KB of text.
    const raw = await harness.stepLedger.get(stages[0]!.id, "big");
    expect(isSpillRef(raw?.result)).toBe(true);
    expect(
      await harness.blobStore.list("workflow-v2/spill/step-writes/"),
    ).toHaveLength(1);
  });

  it("a replay reads a spilled run result and a spilled waitFor result back from the ledger", async () => {
    const In = z.object({});
    let bodyRuns = 0;
    let polls = 0;
    const workflow = defineWorkflow("step-spill-replay", { input: In })
      .stage("stage-1", {
        schemas: {
          input: In,
          output: z.object({ runLength: z.number(), waitLength: z.number() }),
          config: z.object({}),
        },
        async execute(ctx) {
          const big = await ctx.step.run("big", async () => {
            bodyRuns++;
            return { text: "r".repeat(2_000) };
          });
          // Not ready on the first poll, so the stage suspends and the
          // replay must answer `big` from the ledger — through the
          // reference, not the body.
          const status = await ctx.step.waitFor("poll", {
            poll: async () => ({ ready: ++polls > 1, text: "w".repeat(2_000) }),
            ready: (value) => value.ready,
            every: "1s",
            timeout: "1m",
          });
          return {
            output: {
              runLength: big.text.length,
              waitLength: status.text.length,
            },
          };
        },
      })
      .build();

    const harness = createTestHarness({
      workflows: [workflow],
      spillThresholdBytes: 1_000,
    });
    const result = await harness.run<{ runLength: number; waitLength: number }>(
      "step-spill-replay",
      {},
    );

    expect(result.status).toBe("COMPLETED");
    expect(bodyRuns).toBe(1);
    expect(polls).toBe(2);
    expect(result.output).toEqual({ runLength: 2_000, waitLength: 2_000 });
    const [stage] = await harness.persistence.getStagesByRun(
      result.workflowRunId,
    );
    expect(
      isSpillRef((await harness.stepLedger.get(stage!.id, "big"))?.result),
    ).toBe(true);
    expect(
      isSpillRef((await harness.stepLedger.get(stage!.id, "poll"))?.result),
    ).toBe(true);
    // Two rows, two blobs, under one prefix per stage record.
    expect(
      await harness.blobStore.list(stepWriteSpillPrefix(stage!.id)),
    ).toHaveLength(2);
  });

  it("a redrive that clears the ledger removes the spilled blobs of the dropped rows", async () => {
    const In = z.object({});
    let failing = true;
    const workflow = defineWorkflow("step-spill-redrive", { input: In })
      .stage("stage-1", {
        schemas: {
          input: In,
          output: z.object({ length: z.number() }),
          config: z.object({}),
        },
        async execute(ctx) {
          const big = await ctx.step.run("big", async () => ({
            text: "z".repeat(2_000),
          }));
          if (failing) throw new Error("not yet");
          return { output: { length: big.text.length } };
        },
      })
      .build();

    const harness = createTestHarness({
      workflows: [workflow],
      spillThresholdBytes: 1_000,
    });
    // Every job attempt replays `big` from the spilled blob; the run fails
    // once the transport's attempt budget is spent.
    const failed = await harness.run("step-spill-redrive", {});
    expect(failed.status).toBe("FAILED");
    const [before] = await harness.persistence.getStagesByRun(
      failed.workflowRunId,
    );
    expect(
      await harness.blobStore.list(stepWriteSpillPrefix(before!.id)),
    ).toHaveLength(1);

    failing = false;
    await harness.kernel.dispatch({
      type: "run.redrive",
      workflowRunId: failed.workflowRunId,
      from: { kind: "start" },
    });
    // The superseded stage record's rows are cleared, and its blobs with them.
    expect(
      await harness.blobStore.list(stepWriteSpillPrefix(before!.id)),
    ).toHaveLength(0);

    await harness.tickUntil(async () => {
      const run = await harness.persistence.getRun(failed.workflowRunId);
      return run?.status === "COMPLETED";
    });
    const [second] = await harness.persistence.getStagesByRun(
      failed.workflowRunId,
    );
    expect(second!.id).not.toBe(before!.id);
    expect(
      await harness.blobStore.list(stepWriteSpillPrefix(second!.id)),
    ).toHaveLength(1);
  });
});
