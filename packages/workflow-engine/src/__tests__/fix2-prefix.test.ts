import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type KernelDatabase,
  kernelDatabase,
  realDatabase,
  sqlite,
} from "./sqlite8-kernel-utils.js";

const prefixCases = [
  {
    prefix: "scope/!%_",
    match: "scope/!%_hit",
    confusable: "scope/!otherXhit",
  },
  {
    prefix: "scope/%_\\'quote/λ雪/",
    match: "scope/%_\\'quote/λ雪/hit",
    confusable: "scope/otherZ\\'quote/λ雪/miss",
  },
  {
    prefix: "scope/literal\\",
    match: "scope/literal\\hit",
    confusable: "scope/literalXhit",
  },
];

describe.skipIf(!realDatabase)(
  `literal prefix matching on real ${sqlite ? "SQLite" : "Postgres"}`,
  () => {
    let db: KernelDatabase;

    beforeAll(async () => {
      db = await kernelDatabase();
    }, 120_000);

    beforeEach(async () => {
      await db.reset();
    });

    afterAll(async () => {
      await db?.close();
    });

    it("treats LIKE metacharacters as literal data across public prefix readers", async () => {
      const { id: workflowRunId } = await db.seed();
      const entries = prefixCases.flatMap(({ match, confusable }) => [
        { key: match, matches: true },
        { key: confusable, matches: false },
      ]);

      for (const { key } of entries) {
        await db.blobStore.put(key, { key });
      }
      await db.persistence.appendAnnotations(
        entries.map(({ key }) => ({
          workflowRunId,
          scope: "run" as const,
          key,
          value: { key },
        })),
      );

      const requestIds = entries.map(
        (_entry, index) => `fix2-prefix-${index}-${crypto.randomUUID()}`,
      );
      entries.forEach(({ key, matches }, index) => {
        db.aiLogger.logCall({
          topic: key,
          callType: "text",
          modelKey: "prefix-regression",
          modelId: "prefix-regression",
          prompt: "",
          response: "",
          inputTokens: matches ? 2 : 7,
          outputTokens: matches ? 3 : 11,
          cost: matches ? 0.25 : 0.75,
          requestId: requestIds[index],
          metadata: matches ? 42 : { skipped: true },
        });
      });

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const count = await db.client.aICall.count({
          where: { requestId: { in: requestIds } },
        });
        if (count === entries.length) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        await db.client.aICall.count({
          where: { requestId: { in: requestIds } },
        }),
      ).toBe(entries.length);

      const actual = [];
      for (const { prefix } of prefixCases) {
        actual.push({
          blobs: await db.blobStore.list(prefix),
          annotations: (
            await db.persistence.listAnnotations(workflowRunId, {
              keyPrefix: prefix,
            })
          ).map(({ key }) => key),
          calls: (await db.aiLogger.listCalls!(prefix)).map(
            ({ topic }) => topic,
          ),
          stats: await db.aiLogger.getStats(prefix),
        });
      }

      for (const { prefix } of prefixCases) {
        expect((await db.aiLogger.listCalls!(prefix))[0]?.metadata).toBe(42);
      }
      expect(actual).toEqual(
        prefixCases.map(({ match }) => ({
          blobs: [match],
          annotations: [match],
          calls: [match],
          stats: {
            totalCalls: 1,
            totalInputTokens: 2,
            totalOutputTokens: 3,
            totalCost: 0.25,
            perModel: {
              "prefix-regression": {
                calls: 1,
                inputTokens: 2,
                outputTokens: 3,
                cost: 0.25,
              },
            },
          },
        })),
      );
    });
    it("aggregates repeated AI batches with literal labels, wide sums and opaque model keys", async () => {
      const groupBy = 'a."b[2]';
      const calls = Array.from({ length: 65 }, (_, i) => ({
        topic: "stats/%_",
        callType: "text",
        modelKey: i % 2 ? "__proto__" : "constructor",
        modelId: "model",
        prompt: "",
        response: "",
        tenantId: "scope",
        labels: i % 2 ? { [groupBy]: "quoted" } : undefined,
        inputTokens: 100_000_000,
        outputTokens: 2,
        cost: 0.25,
        requestId: `item-${i}`,
      }));
      await db.aiLogger.logBatchResults("stats", calls);
      await db.aiLogger.logBatchResults("stats", [...calls, calls[0]!]);
      expect(await db.aiLogger.isRecorded("stats")).toBe(true);
      expect(await db.aiLogger.isRecorded("unknown")).toBe(false);
      const stats = await db.aiLogger.getStats("stats/%_");
      expect(stats).toMatchObject({
        totalCalls: 65,
        totalInputTokens: 6_500_000_000,
        totalOutputTokens: 130,
        totalCost: 16.25,
      });
      expect(stats.perModel["__proto__"]).toMatchObject({
        calls: 32,
        inputTokens: 3_200_000_000,
      });
      expect(stats.perModel["constructor"]).toMatchObject({ calls: 33 });
      const period = {
        tenantId: "scope",
        from: new Date(0),
        to: new Date(Date.now() + 60_000),
      };
      expect(await db.aiLogger.costByTenant({ ...period, groupBy })).toEqual({
        totalCost: 16.25,
        groups: expect.arrayContaining([
          { label: "quoted", cost: 8 },
          { label: null, cost: 8.25 },
        ]),
      });
      expect(
        await db.aiLogger.costByTenant({ ...period, groupBy: "absent" }),
      ).toEqual({
        totalCost: 16.25,
        groups: [{ label: null, cost: 16.25 }],
      });
    });

    it("reads exact blob keys in bulk and deletes only requested keys", async () => {
      await db.blobStore.put("scope/%_", { payload: "kept" });
      await db.blobStore.put("scope/other", { payload: "gone" });
      const keys = ["scope/other", "scope/other", "scope/MISSING"];
      expect(await db.blobStore.getMany!(keys)).toEqual(
        new Map([["scope/other", { payload: "gone" }]]),
      );
      expect(await db.blobStore.deleteManyForPurge!(keys)).toBe(1);
      expect(await db.blobStore.get("scope/%_")).toEqual({ payload: "kept" });
    });

    it("applies annotation filters and limits after matching a literal prefix", async () => {
      const { id: workflowRunId } = await db.seed();
      const prefix = "scope/%_\\'quote/";
      const match = `${prefix}hit`;
      const common = {
        workflowRunId,
        scope: "run" as const,
        scopeId: "review",
        actor: { id: "operator", kind: "user" as const },
        attempt: 2,
      };
      await db.persistence.appendAnnotations([
        { ...common, key: "scope/otherZ\\'quote/miss", value: false },
        { ...common, key: match, value: true },
        {
          ...common,
          key: `${prefix}other`,
          actor: { id: "someone-else", kind: "user" as const },
          value: false,
        },
      ]);
      const filters = {
        keyPrefix: prefix,
        scope: "run" as const,
        scopeId: "review",
        actorId: "operator",
        actorKind: "user",
        attempt: 2,
        since: new Date(0),
        until: new Date(Date.now() + 86_400_000),
        limit: 1,
      };
      expect(
        (await db.persistence.listAnnotations(workflowRunId, filters)).map(
          (row) => row.key,
        ),
      ).toEqual([match]);
      expect(
        await db.persistence.listAnnotations(workflowRunId, {
          ...filters,
          since: new Date(Date.now() + 86_400_000),
        }),
      ).toEqual([]);
      expect(
        (
          await db.persistence.listAnnotations(workflowRunId, {
            ...filters,
            key: match,
            keyPrefix: "unrelated",
          })
        ).map((row) => row.key),
      ).toEqual([match]);
    });
  },
);
