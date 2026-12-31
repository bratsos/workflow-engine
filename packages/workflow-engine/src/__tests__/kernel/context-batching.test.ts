import { describe, expect, it, vi } from "vitest";
import { loadStageOutputs } from "../../kernel/helpers/load-workflow-context.js";
import { withTransactionReads } from "../../kernel/helpers/transaction-reads.js";
import type { BlobStore, Persistence } from "../../kernel/ports.js";

const stages = ["a", "b", "a"].map((key, i) => ({
  stageId: String(i),
  outputData: { _artifactKey: key },
}));

describe("workflow context reads", () => {
  it("maps an unordered batch back to stage order, skips inline data and reports missing keys", async () => {
    const getMany = vi.fn(
      async () =>
        new Map<string, unknown>([
          ["b", 42],
          ["a", false],
        ]),
    );
    const blobStore = { getMany, get: vi.fn() } as unknown as BlobStore;
    expect(
      await loadStageOutputs("run", { blobStore }, [
        ...stages,
        { stageId: "inline", outputData: { answer: 1 } },
      ]),
    ).toEqual({ "0": false, "1": 42, "2": false, inline: { answer: 1 } });
    expect(getMany).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
    expect(blobStore.get).not.toHaveBeenCalled();
    getMany.mockResolvedValueOnce(new Map());
    await expect(
      loadStageOutputs("run", { blobStore }, stages),
    ).rejects.toThrow(/Blob "a".*stage 0, run run/);
  });
  it("identifies the failing stage when a store rejects a whole batch", async () => {
    const blobStore = {
      getMany: async () => {
        throw new Error("batch read failed");
      },
      get: async (key: string) => {
        if (key === "b") throw new Error("read failed");
        return "present";
      },
    } as unknown as BlobStore;
    await expect(
      loadStageOutputs("run", { blobStore }, stages),
    ).rejects.toThrow(/Blob "b".*stage 1, run run.*read failed/);
  });
  it("keeps a custom scoped reader even if only the root supports batch reads", async () => {
    const port = {
      getMany: vi.fn(),
      get: vi.fn(),
      transactionReads: () => ({ get: async (key: string) => key }),
    } as unknown as BlobStore;
    const blobStore = withTransactionReads(port, {} as Persistence, [
      "get",
      "getMany",
    ]);
    expect(await loadStageOutputs("run", { blobStore }, stages)).toEqual({
      "0": "a",
      "1": "b",
      "2": "a",
    });
    expect(port.getMany).not.toHaveBeenCalled();
    expect(port.get).not.toHaveBeenCalled();
  });
});
