import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type KernelDatabase,
  kernelDatabase,
  kernelWorkflow,
  override,
  realDatabase,
  sqlite,
} from "./sqlite8-kernel-utils.js";
import { wrapStepLedger } from "./utils/step-ledger-double.js";

describe.skipIf(!realDatabase)(
  "kernel side effects against a real database",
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

    async function seedPurge() {
      const row = await db.seed("COMPLETED", "COMPLETED");
      await db.stepLedger.claim({
        stageRecordId: row.stage.id,
        stepId: "work",
        seq: 1,
        kind: "run",
        status: "completed",
        attempt: 1,
        result: "kept on rollback",
        leaseExpiresAt: null,
        deadlineAt: null,
      });
      const key = `workflow-v2/kernel/${row.id}/first/output`;
      await db.blobStore.put(key, { value: "kept on rollback" });
      return { ...row, key };
    }

    const ledgerPaths = ["batch", "individual"] as const;
    type LedgerPath = (typeof ledgerPaths)[number];

    function observeLedgerCleanup(
      path: LedgerPath,
      beforeClear: () => Promise<void>,
    ) {
      if (path === "batch") {
        return wrapStepLedger(db.stepLedger, {
          async clearForAgePurge(recordIds, releaseSignals) {
            await beforeClear();
            const cleared = await db.stepLedger.clearForAgePurge!(
              recordIds,
              releaseSignals,
            );
            expect(cleared).toBe(true);
            return cleared;
          },
        });
      }
      return wrapStepLedger(db.stepLedger, {
        // Model a ledger that only supports clearing one stage at a time.
        clearForAgePurge: undefined,
        async clear(recordId) {
          await beforeClear();
          await db.stepLedger.clear(recordId);
        },
      });
    }

    it.each(
      ledgerPaths,
    )("cleans external data after selection commits and deletes the run last (%s ledger)", async (path) => {
      const { id, stage, key } = await seedPurge();
      const observed: string[] = [];
      const beforeDelete = async (name: string) => {
        expect((await db.persistence.getRun(id))?.status).toBe("COMPLETED");
        observed.push(name);
      };
      const kernel = db.makeKernel({
        stepLedger: observeLedgerCleanup(path, async () => {
          // A best-effort second sweep runs after the parent has gone.
          if (!observed.includes("ledger")) await beforeDelete("ledger");
        }),
        jobTransport: override(db.jobTransport, {
          deleteByRunAndStages: async (runId, stages) => {
            await beforeDelete("jobs");
            return db.jobTransport.deleteByRunAndStages(runId, stages);
          },
        }),
        blobStore: override(db.blobStore, {
          delete: async (blobKey) => {
            await beforeDelete("blob");
            await db.blobStore.delete(blobKey);
          },
        }),
      });
      await expect(
        kernel.dispatch({ type: "run.purge", olderThan: new Date() }),
      ).resolves.toEqual({ purged: 1, workflowRunIds: [id] });
      expect(observed).toEqual(["ledger", "jobs", "blob"]);
      expect(await db.stepLedger.list(stage.id)).toEqual([]);
      expect(await db.jobTransport.getJobsByWorkflowRun(id)).toEqual([]);
      expect(await db.blobStore.has(key)).toBe(false);
      expect(await db.persistence.getRun(id)).toBeNull();
    });

    it("rolls back a purge without removing jobs, ledger results or blobs", async () => {
      const { id, stage, key } = await seedPurge();
      const kernel = db.makeKernel({
        persistence: override(db.persistence, {
          withTransaction: (fn) =>
            db.persistence.withTransaction(async (tx) => {
              await fn(tx);
              throw new Error("abort purge commit");
            }),
        }),
      });
      await expect(
        kernel.dispatch({ type: "run.purge", olderThan: new Date() }),
      ).rejects.toThrow("abort purge commit");
      expect((await db.persistence.getRun(id))?.status).toBe("COMPLETED");
      expect(
        (await db.stepLedger.list(stage.id)).map((row) => row.result),
      ).toEqual(["kept on rollback"]);
      expect(await db.jobTransport.getJobsByWorkflowRun(id)).toHaveLength(1);
      expect(await db.blobStore.has(key)).toBe(true);
    });

    function pauseOnce() {
      let arrive!: () => void;
      let open!: () => void;
      const reached = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return {
        async waitForPause(purge: Promise<unknown>) {
          await Promise.race([
            reached,
            purge.then(() => {
              throw new Error(
                "Purge finished without reaching the cleanup hook",
              );
            }),
          ]);
        },
        open,
        pause: () => {
          arrive();
          return gate;
        },
      };
    }

    const pausing = (where: LedgerPath | "blob", pause: () => Promise<void>) =>
      db.makeKernel({
        stepLedger:
          where === "blob" ? db.stepLedger : observeLedgerCleanup(where, pause),
        blobStore:
          where === "blob"
            ? override(db.blobStore, {
                delete: async (blobKey) => {
                  await pause();
                  await db.blobStore.delete(blobKey);
                },
              })
            : db.blobStore,
      });

    const redrive = (id: string) =>
      db.kernel.dispatch({
        type: "run.redrive",
        workflowRunId: id,
        from: { kind: "lastFailure" },
        idempotencyKey: crypto.randomUUID(),
      });

    it.each([
      ...ledgerPaths,
      "blob",
    ] as const)("keeps a run and its job when it is redriven during its %s cleanup", async (where) => {
      const { id } = await seedPurge();
      const { waitForPause, open, pause } = pauseOnce();
      const purge = pausing(where, pause).dispatch({
        type: "run.purge",
        olderThan: new Date(),
      });
      await waitForPause(purge);
      await redrive(id);
      open();
      await expect(purge).resolves.toEqual({ purged: 0, workflowRunIds: [] });
      expect((await db.persistence.getRun(id))?.status).toBe("RUNNING");
      expect(
        (await db.jobTransport.getJobsByWorkflowRun(id)).map(
          (job) => job.status,
        ),
      ).toEqual(["PENDING"]);
      await expect(
        db.kernel.dispatch({ type: "run.purge", olderThan: new Date() }),
      ).resolves.toEqual({ purged: 0, workflowRunIds: [] });
    });

    it("recovers through run.reapStuck a job the sweep removed after its last check", async () => {
      const { id } = await seedPurge();
      const { waitForPause, open, pause } = pauseOnce();
      const purge = db
        .makeKernel({
          jobTransport: override(db.jobTransport, {
            deleteByRunAndStages: async (runId, stageIds) => {
              await pause();
              return db.jobTransport.deleteByRunAndStages(runId, stageIds);
            },
          }),
        })
        .dispatch({ type: "run.purge", olderThan: new Date() });
      await waitForPause(purge);
      await redrive(id);
      open();
      await expect(purge).resolves.toEqual({ purged: 0, workflowRunIds: [] });
      expect(await db.jobTransport.getJobsByWorkflowRun(id)).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await db.kernel.dispatch({ type: "run.reapStuck", stuckThresholdMs: 0 });
      expect(
        (await db.jobTransport.getJobsByWorkflowRun(id)).map(
          (job) => job.status,
        ),
      ).toEqual(["PENDING"]);
    });

    it.each(
      ledgerPaths,
    )("leaves a selected run untouched when it is redriven before the sweep reaches it (%s ledger)", async (path) => {
      const first = await seedPurge();
      const second = await seedPurge();
      // The fixture uses one fixed completedAt for all runs. Give the first
      // run a distinct earlier completion so random IDs cannot break the tie.
      await db.persistence.updateRun(first.id, {
        completedAt: new Date("2019-12-31T00:00:00Z"),
      });
      const { waitForPause, open, pause } = pauseOnce();
      const purge = pausing(path, pause).dispatch({
        type: "run.purge",
        olderThan: new Date(),
      });
      await waitForPause(purge);
      await redrive(second.id);
      open();
      await expect(purge).resolves.toEqual({
        purged: 1,
        workflowRunIds: [first.id],
      });
      expect(await db.persistence.getRun(first.id)).toBeNull();
      expect((await db.persistence.getRun(second.id))?.status).toBe("RUNNING");
      expect(await db.blobStore.has(second.key)).toBe(true);
      expect(await db.stepLedger.list(second.stage.id)).toHaveLength(1);
      expect(
        await db.jobTransport.getJobsByWorkflowRun(second.id),
      ).toHaveLength(1);
    });

    it("keeps a run that was redriven and finished again during the sweep", async () => {
      const { id } = await seedPurge();
      const { waitForPause, open, pause } = pauseOnce();
      const purge = pausing("blob", pause).dispatch({
        type: "run.purge",
        olderThan: new Date("2021-01-01T00:00:00Z"),
      });
      await waitForPause(purge);
      await redrive(id);
      await db.persistence.updateRun(id, {
        status: "COMPLETED",
        completedAt: new Date(),
      });
      open();
      await expect(purge).resolves.toEqual({ purged: 0, workflowRunIds: [] });
      expect((await db.persistence.getRun(id))?.status).toBe("COMPLETED");
    });

    it.each([
      "workflow_steps",
      "job_queue",
      "workflow_blobs",
      "workflow_runs",
    ])("retries purge after a real %s delete failure without losing cleanup keys", async (table) => {
      const rows = [await seedPurge(), await seedPurge()];
      const command = { type: "run.purge" as const, olderThan: new Date() };
      if (sqlite) {
        await db.client.$executeRawUnsafe(
          `CREATE TRIGGER purge_cleanup_blocked BEFORE DELETE ON "${table}" BEGIN SELECT RAISE(ABORT, 'purge cleanup blocked'); END`,
        );
      } else {
        await db.client.$executeRawUnsafe(
          "CREATE FUNCTION purge_cleanup_blocked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'purge cleanup blocked'; END $$",
        );
        await db.client.$executeRawUnsafe(
          `CREATE TRIGGER purge_cleanup_blocked BEFORE DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION purge_cleanup_blocked()`,
        );
      }
      try {
        await expect(db.kernel.dispatch(command)).rejects.toThrow();
        // Both the interrupted run and the unattempted run remain discoverable.
        for (const { id } of rows) {
          expect((await db.persistence.getRun(id))?.status).toBe("COMPLETED");
        }
        if (table === "job_queue") {
          for (const { id } of rows) {
            expect(await db.jobTransport.getJobsByWorkflowRun(id)).toHaveLength(
              1,
            );
          }
        }
      } finally {
        await db.client.$executeRawUnsafe(
          sqlite
            ? "DROP TRIGGER purge_cleanup_blocked"
            : `DROP TRIGGER purge_cleanup_blocked ON "${table}"`,
        );
        if (!sqlite) {
          await db.client.$executeRawUnsafe(
            "DROP FUNCTION purge_cleanup_blocked()",
          );
        }
      }
      await expect(db.kernel.dispatch(command)).resolves.toEqual({
        purged: 2,
        workflowRunIds: expect.arrayContaining(rows.map(({ id }) => id)),
      });
      for (const { id, stage, key } of rows) {
        expect(await db.persistence.getRun(id)).toBeNull();
        expect(await db.stepLedger.list(stage.id)).toEqual([]);
        expect(await db.jobTransport.getJobsByWorkflowRun(id)).toEqual([]);
        expect(await db.blobStore.has(key)).toBe(false);
      }
      await expect(db.kernel.dispatch(command)).resolves.toEqual({
        purged: 0,
        workflowRunIds: [],
      });
    });

    it.each([
      undefined,
      "provider failed",
    ])("settles a polled job after its stage commits (%s)", async (error) => {
      const { id } = await db.seed("RUNNING", "SUSPENDED");
      const workflow = kernelWorkflow(error);
      const observed: string[] = [];
      const verify = async () => {
        observed.push((await db.persistence.getStage(id, "first"))!.status);
      };
      const kernel = db.makeKernel({
        registry: { getWorkflow: () => workflow },
        jobTransport: override(db.jobTransport, {
          complete: async (jobId) => {
            await verify();
            return db.jobTransport.complete(jobId);
          },
          fail: async (jobId, message, retryable) => {
            await verify();
            return db.jobTransport.fail(jobId, message, retryable);
          },
        }),
      });
      await expect(
        kernel.dispatch({ type: "stage.pollSuspended" }),
      ).resolves.toMatchObject({
        checked: 1,
        resumed: error ? 0 : 1,
        failed: error ? 1 : 0,
      });
      expect(observed).toEqual([error ? "FAILED" : "COMPLETED"]);
      expect((await db.jobTransport.getJobsByWorkflowRun(id))[0]!.status).toBe(
        error ? "FAILED" : "COMPLETED",
      );
    });

    it("retries a suspended stage when the poll outcome transaction rolls back, and completes it on the next poll", async () => {
      const { id, stage } = await db.seed("RUNNING", "SUSPENDED");
      let aborts = 1;
      const kernel = db.makeKernel({
        persistence: override(db.persistence, {
          withTransaction: (fn) =>
            db.persistence.withTransaction(async (tx) => {
              const result = await fn(tx);
              if (aborts-- > 0) throw new Error("abort poll commit");
              return result;
            }),
        }),
      });
      // The engine's own commit failed, not checkCompletion: the stage is
      // retried, as a replay that throws is, and nothing fails.
      await expect(
        kernel.dispatch({ type: "stage.pollSuspended" }),
      ).resolves.toMatchObject({ checked: 1, resumed: 0, failed: 0 });
      expect(await db.persistence.getStage(id, "first")).toMatchObject({
        status: "SUSPENDED",
        attempt: 1,
        errorMessage: "abort poll commit",
      });
      expect((await db.persistence.getRun(id))?.status).toBe("RUNNING");
      expect((await db.jobTransport.getJobsByWorkflowRun(id))[0]!.status).toBe(
        "SUSPENDED",
      );
      expect(
        (await db.persistence.getUnpublishedOutboxEvents(100)).map(
          (event) => event.eventType,
        ),
      ).toEqual(["stage:retrying"]);

      // Backed off, then polled again: the answer persists this time.
      await db.client.workflowStage.update({
        where: { id: stage.id },
        data: { nextPollAt: new Date("2020-01-01T00:00:00Z") },
      });
      await expect(
        db.kernel.dispatch({ type: "stage.pollSuspended" }),
      ).resolves.toMatchObject({ checked: 1, resumed: 1, failed: 0 });
      expect((await db.persistence.getStage(id, "first"))?.status).toBe(
        "COMPLETED",
      );
    });

    it("fails the stage and the run with the store's error once a poll's persistence has failed through the attempt budget", async () => {
      const { id, stage } = await db.seed("RUNNING", "SUSPENDED");
      const kernel = db.makeKernel({
        blobStore: override(db.blobStore, {
          put: async () => {
            throw new Error("blob store down");
          },
        }),
      });
      let polls = 0;
      while (
        (await db.persistence.getStage(id, "first"))?.status === "SUSPENDED" &&
        polls++ < 6
      ) {
        await db.client.workflowStage.update({
          where: { id: stage.id },
          data: { nextPollAt: new Date("2020-01-01T00:00:00Z") },
        });
        await kernel.dispatch({ type: "stage.pollSuspended" });
      }
      expect(polls).toBeLessThanOrEqual(4);
      expect(await db.persistence.getStage(id, "first")).toMatchObject({
        status: "FAILED",
        errorMessage: "blob store down",
      });
      expect((await db.persistence.getRun(id))?.status).toBe("FAILED");
    });

    it("keeps the committed poll outcome when best-effort job cleanup fails", async () => {
      const { id } = await db.seed("RUNNING", "SUSPENDED");
      const kernel = db.makeKernel({
        jobTransport: override(db.jobTransport, {
          complete: async () => {
            throw new Error("queue unavailable");
          },
        }),
      });
      await expect(
        kernel.dispatch({ type: "stage.pollSuspended" }),
      ).resolves.toMatchObject({ resumed: 1, failed: 0 });
      expect((await db.persistence.getStage(id, "first"))?.status).toBe(
        "COMPLETED",
      );
      expect((await db.jobTransport.getJobsByWorkflowRun(id))[0]!.status).toBe(
        "SUSPENDED",
      );
    });

    it("reaps job leases without holding a persistence transaction", async () => {
      const { jobId } = await db.seed();
      await db.client.jobQueue.update({
        where: { id: jobId },
        data: {
          status: "RUNNING",
          workerId: "dead",
          lockedAt: new Date("2020-01-01T00:00:00Z"),
        },
      });
      let transactions = 0;
      const kernel = db.makeKernel({
        persistence: override(db.persistence, {
          withTransaction: async (fn) => {
            transactions++;
            return db.persistence.withTransaction(fn);
          },
        }),
      });
      await expect(
        kernel.dispatch({
          type: "lease.reapStale",
          staleThresholdMs: 1000,
          absoluteTimeoutMs: 60_000,
        }),
      ).resolves.toEqual({ released: 1, expired: 0 });
      expect(transactions).toBe(0);
      expect(
        (await db.client.jobQueue.findUnique({ where: { id: jobId } })).status,
      ).toBe("PENDING");
    });

    it("writes durable signal payloads outside the stage/outbox transaction, including spills", async () => {
      const { id } = await db.seed("RUNNING", "SUSPENDED");
      let active = false;
      const writes: string[] = [];
      const outside = (port: string) => {
        expect(active).toBe(false);
        writes.push(port);
      };
      const kernel = db.makeKernel({
        spillThresholdBytes: 1,
        persistence: override(db.persistence, {
          withTransaction: (fn) =>
            db.persistence.withTransaction(async (tx) => {
              active = true;
              try {
                return await fn(tx);
              } finally {
                active = false;
              }
            }),
        }),
        stepLedger: wrapStepLedger(db.stepLedger, {
          claim: async (row) => {
            outside("ledger");
            return db.stepLedger.claim(row);
          },
        }),
        blobStore: override(db.blobStore, {
          put: async (key, data) => {
            outside("blob");
            await db.blobStore.put(key, data);
          },
        }),
      });
      await expect(
        kernel.dispatch({
          type: "step.signal",
          workflowRunId: id,
          stageId: "first",
          stepId: "approval",
          payload: { approved: true },
        }),
      ).resolves.toEqual({
        signalled: true,
        ok: true,
        alreadyCompleted: false,
      });
      expect(writes).toEqual(["blob", "ledger"]);
      expect(
        (await db.persistence.getUnpublishedOutboxEvents(100)).map(
          (event) => event.eventType,
        ),
      ).toEqual(["step:signalled"]);
    });
  },
);
