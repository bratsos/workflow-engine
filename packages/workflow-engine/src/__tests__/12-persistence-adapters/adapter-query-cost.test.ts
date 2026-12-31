import { describe, expect, it, vi } from "vitest";
import { PrismaAICallLogger } from "../../persistence/prisma/ai-logger.js";
import { PrismaBlobStore } from "../../persistence/prisma/blob-store.js";
import type {
  EnginePrismaClient,
  PrismaDelegate,
} from "../../persistence/prisma/prisma-client-type.js";
import { PrismaStepLedger } from "../../persistence/prisma/step-ledger.js";

describe("Prisma adapter statement budgets", () => {
  it("uses bounded exact-key pages for blob reads and purge, and drops duplicate keys", async () => {
    const keys = Array.from({ length: 801 }, (_, i) => String(i));
    const findMany = vi.fn(async ({ where }: any) =>
      where.key.in
        .filter((key: string) => key !== "0")
        .map((key: string) => ({ key, data: { key } }))
        .reverse(),
    );
    const deleteMany = vi.fn(async ({ where }: any) => ({
      count: where.key.in.filter((key: string) => key !== "0").length,
    }));
    const store = new PrismaBlobStore({
      workflowBlob: { findMany, deleteMany } as unknown as PrismaDelegate,
    });
    expect(await store.getMany([])).toEqual(new Map());
    expect(await store.deleteManyForPurge([])).toBe(0);
    const results = await store.getMany([...keys, ...keys]);
    expect(results.has("0")).toBe(false);
    expect(results.get("800")).toEqual({ key: "800" });
    expect(results.size).toBe(800);
    expect(await store.deleteManyForPurge([...keys, ...keys])).toBe(800);
    for (const method of [findMany, deleteMany]) {
      expect(
        method.mock.calls.map(([args]) => args.where.key.in.length),
      ).toEqual([400, 400, 1]);
    }
  });

  it("honors customized single-key read and deletion policies", async () => {
    const store = new (class extends PrismaBlobStore {
      override async get(key: string) {
        return key.toUpperCase();
      }
      override async deleteForPurge(key: string) {
        return key === "a";
      }
    })({ workflowBlob: {} as PrismaDelegate });
    expect(await store.getMany(["a"])).toEqual(new Map([["a", "A"]]));
    expect(await store.deleteManyForPurge(["a", "a", "b"])).toBe(1);
  });

  it("reads back the winning step only on a conflict or a missed compare-and-set", async () => {
    const row = {
      stageRecordId: "stage",
      stepId: "key",
      seq: 1,
      attempt: 1,
      kind: "run",
      status: "pending",
      leaseExpiresAt: null,
      deadlineAt: null,
      result: null,
    } as const;
    const updated = { ...row, status: "completed" };
    const steps = {
      createManyAndReturn: vi
        .fn()
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([]),
      updateManyAndReturn: vi
        .fn()
        .mockResolvedValueOnce([updated])
        .mockResolvedValueOnce([]),
      findUnique: vi.fn().mockResolvedValue(updated),
    };
    const ledger = new PrismaStepLedger({
      workflowStep: steps,
    } as unknown as EnginePrismaClient);
    expect((await ledger.claim(row)).created).toBe(true);
    const compare = () =>
      ledger.compareAndSet(
        "stage",
        "key",
        { status: "pending", attempt: 1 },
        { status: "completed" },
      );
    expect(await compare()).toMatchObject({ applied: true, record: updated });
    expect(steps.findUnique).not.toHaveBeenCalled();
    expect(await ledger.claim(row)).toMatchObject({
      created: false,
      record: updated,
    });
    expect(await compare()).toMatchObject({ applied: false, record: updated });
    expect(steps.findUnique).toHaveBeenCalledTimes(2);
  });

  it("cleans age-expired ledgers in pages without reading results or clearing before key release", async () => {
    const signal = { stageRecordId: "stage", stepId: "signal" };
    const findMany = vi.fn().mockResolvedValue([signal]);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const ledger = new PrismaStepLedger({
      workflowStep: { findMany, deleteMany },
    } as unknown as EnginePrismaClient);
    const ids = Array.from({ length: 401 }, (_, i) => String(i));
    const release = vi.fn().mockRejectedValueOnce(new Error("offline"));
    await expect(ledger.clearForAgePurge(ids, release)).rejects.toThrow(
      "offline",
    );
    expect(deleteMany).not.toHaveBeenCalled();
    findMany.mockClear();
    await ledger.clearForAgePurge(ids, release);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0]![0]).toEqual({
      where: { stageRecordId: { in: ids.slice(0, 400) }, kind: "signal" },
      select: { stageRecordId: true, stepId: true },
    });
    expect(deleteMany).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith([signal]);
  });

  it("erases direct and legacy AI rows in two writes per 32 distinct run IDs", async () => {
    const write = vi.fn().mockResolvedValue(1);
    const logger = new PrismaAICallLogger({
      $executeRawUnsafe: write,
    } as unknown as EnginePrismaClient);
    const ids = Array.from({ length: 65 }, (_, i) => `run%_${i}`);
    expect(await logger.deleteForRuns([...ids, ...ids])).toBe(6);
    expect(write).toHaveBeenCalledTimes(6);
    expect(write.mock.calls[0]!.slice(1)).toEqual(ids.slice(0, 32));
    expect(write.mock.calls[1]!.slice(1, 3)).toEqual([
      "workflow.run%_0.",
      "workflow.run%_0/",
    ]);
  });
});
