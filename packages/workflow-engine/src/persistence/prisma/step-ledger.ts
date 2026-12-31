import type {
  Persistence,
  StepLedger,
  StepRecord,
  StepRecordExpectation,
  StepRecordPatch,
} from "../../kernel/ports.js";
import { PrismaWorkflowPersistence } from "./persistence.js";
import {
  type EnginePrismaClient,
  validateDatabaseType,
} from "./prisma-client-type.js";
import { isUniqueViolation } from "./sql-errors.js";
import {
  armSqliteAdapter,
  guardSqliteAdapter,
  shareSqliteGuard,
} from "./sqlite-date-guard.js";
import { hasBaseReads, sqliteTransactionReads } from "./transaction-reads.js";
import { withTransactionWriteGuard } from "./transaction-writes.js";

type PrismaClient = EnginePrismaClient;

function mapStep(record: any): StepRecord {
  return {
    stageRecordId: record.stageRecordId,
    stepId: record.stepId,
    seq: record.seq,
    kind: record.kind,
    status: record.status,
    attempt: record.attempt,
    leaseExpiresAt: record.leaseExpiresAt,
    deadlineAt: record.deadlineAt,
    externalKey: record.externalKey ?? null,
    result: record.result === null ? null : record.result,
    error: record.error ?? null,
    waitState: record.waitState ?? undefined,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Translate a `StepRecordPatch` into Prisma `data`.
 *
 * One rule for every field, matching the contract documented on
 * `StepRecordPatch` and implemented identically by `InMemoryStepLedger`:
 * a key that is absent -- or present holding `undefined` -- leaves the
 * column alone; any other value, `null` included, is written.
 *
 * `result` and `waitState` are `Json?` columns, and Prisma maps a plain
 * `null` on one of those to a JSON `null` that reads back as `null`
 * through `mapStep` -- the same value the in-memory ledger stores. SQL
 * NULL would need `Prisma.DbNull`, a sentinel that only exists on the
 * consumer's generated client (its identity is checked against that
 * client's own runtime), and this package deliberately does not import
 * one -- see `prisma-client-type.ts`. The distinction is invisible
 * through the port: both come back as `null`.
 */
function mapPatch(patch: StepRecordPatch): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.attempt !== undefined) data.attempt = patch.attempt;
  if (patch.leaseExpiresAt !== undefined)
    data.leaseExpiresAt = patch.leaseExpiresAt;
  if (patch.deadlineAt !== undefined) data.deadlineAt = patch.deadlineAt;
  // Was `Object.hasOwn(patch, "result") && patch.result != null`, which
  // dropped the write for a step that completed with no value: on an
  // UPDATE that leaves the *previous* attempt's result in the row, and a
  // re-run that preserved the row then replays it forever.
  if (patch.result !== undefined) data.result = patch.result;
  if (patch.error !== undefined) data.error = patch.error;
  if (patch.waitState !== undefined) data.waitState = patch.waitState;
  return data;
}

export interface PrismaStepLedgerOptions {
  /**
   * Defaults to PostgreSQL. There and on Prisma 8 SQLite, a conflict
   * returns no row instead of raising a unique violation (which aborts a
   * PostgreSQL transaction). Native SQLite uses create-and-catch because
   * its client does not support skipDuplicates.
   */
  databaseType?: "postgresql" | "sqlite";
}

/** Prisma-backed durable step ledger. */
export class PrismaStepLedger implements StepLedger {
  private readonly databaseType: "postgresql" | "sqlite";

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaStepLedgerOptions = {},
  ) {
    this.prisma = withTransactionWriteGuard(
      prisma,
      options.databaseType ?? "postgresql",
    );
    this.databaseType = options.databaseType ?? "postgresql";
    validateDatabaseType(prisma, this.databaseType);
    if (this.databaseType === "sqlite") armSqliteAdapter(this, prisma);
  }

  async claim(
    record: Omit<StepRecord, "createdAt" | "updatedAt">,
  ): Promise<{ created: boolean; record: StepRecord }> {
    const data = {
      stageRecordId: record.stageRecordId,
      stepId: record.stepId,
      seq: record.seq,
      kind: record.kind,
      status: record.status,
      attempt: record.attempt,
      leaseExpiresAt: record.leaseExpiresAt,
      deadlineAt: record.deadlineAt,
      ...(record.externalKey != null
        ? { externalKey: record.externalKey }
        : {}),
      ...(record.result !== undefined ? { result: record.result } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.waitState !== undefined
        ? { waitState: record.waitState }
        : {}),
    };

    if (
      this.databaseType === "postgresql" ||
      this.prisma.$databaseType === "sqlite"
    ) {
      const steps = this.prisma.workflowStep;
      const args = { data: [data], skipDuplicates: true };
      let created = false;
      if (steps.createManyAndReturn) {
        const [inserted] = await steps.createManyAndReturn(args);
        if (inserted) return { created: true, record: mapStep(inserted) };
      } else {
        created = (await steps.createMany(args)).count > 0;
      }
      // A conflicting insert may only become visible in the next statement.
      const row = await this.get(record.stageRecordId, record.stepId);
      if (!row) {
        throw new Error(
          `Durable step "${record.stepId}" could not be read back after claim`,
        );
      }
      return { created, record: row };
    }

    try {
      const created = await this.prisma.workflowStep.create({ data });
      return { created: true, record: mapStep(created) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await this.get(record.stageRecordId, record.stepId);
      if (!existing) {
        throw new Error(
          `Step ${record.stageRecordId}/${record.stepId} conflicted but could not be read back`,
        );
      }
      return { created: false, record: existing };
    }
  }

  async get(stageRecordId: string, stepId: string): Promise<StepRecord | null> {
    const record = await this.prisma.workflowStep.findUnique({
      where: { stageRecordId_stepId: { stageRecordId, stepId } },
    });
    return record ? mapStep(record) : null;
  }

  async update(
    stageRecordId: string,
    stepId: string,
    patch: StepRecordPatch,
  ): Promise<StepRecord> {
    const updated = await this.prisma.workflowStep.update({
      where: { stageRecordId_stepId: { stageRecordId, stepId } },
      data: mapPatch(patch),
    });
    return mapStep(updated);
  }

  async compareAndSet(
    stageRecordId: string,
    stepId: string,
    expected: StepRecordExpectation,
    patch: StepRecordPatch,
  ): Promise<{ applied: boolean; record: StepRecord | null }> {
    const args = {
      where: {
        stageRecordId,
        stepId,
        status: expected.status,
        // Omitted, not `undefined`-as-any: an absent attempt means "any
        // attempt", so the WHERE must not constrain the column at all.
        ...(expected.attempt !== undefined
          ? { attempt: expected.attempt }
          : {}),
      },
      data: mapPatch(patch),
    };
    const steps = this.prisma.workflowStep;
    let applied = false;
    if (steps.updateManyAndReturn) {
      const [updated] = await steps.updateManyAndReturn(args);
      if (updated) return { applied: true, record: mapStep(updated) };
    } else {
      applied = (await steps.updateMany(args)).count > 0;
    }
    const record = await this.get(stageRecordId, stepId);
    return { applied: applied && record !== null, record };
  }

  async list(stageRecordId: string): Promise<StepRecord[]> {
    const records = await this.prisma.workflowStep.findMany({
      where: { stageRecordId },
      orderBy: { seq: "asc" },
    });
    return records.map(mapStep);
  }

  async listPendingWaits(stageRecordId: string): Promise<StepRecord[]> {
    const records = await this.prisma.workflowStep.findMany({
      where: {
        stageRecordId,
        status: "pending",
        kind: { in: ["wait", "signal"] },
        deadlineAt: { not: null },
      },
      orderBy: { seq: "asc" },
    });
    return records.map(mapStep);
  }

  transactionReads(persistence: Persistence): Partial<StepLedger> | undefined {
    if (this.databaseType !== "sqlite") return undefined;
    return sqliteTransactionReads(persistence, this.prisma, (tx) => {
      if (!hasBaseReads(this, PrismaStepLedger.prototype, ["get", "list"]))
        return undefined;
      const reader = new PrismaStepLedger(tx, {
        databaseType: this.databaseType,
      });
      shareSqliteGuard(reader, this);
      return { get: reader.get.bind(reader), list: reader.list.bind(reader) };
    });
  }

  async deleteForPurge(
    stageRecordId: string,
    persistence: Persistence,
  ): Promise<number> {
    if (
      persistence instanceof PrismaWorkflowPersistence &&
      persistence.ownsStepLedger(this.prisma)
    ) {
      return 0;
    }
    return (
      await this.prisma.workflowStep.deleteMany({ where: { stageRecordId } })
    ).count;
  }

  async clear(stageRecordId: string): Promise<void> {
    await this.prisma.workflowStep.deleteMany({ where: { stageRecordId } });
  }

  async clearForAgePurge(
    stageRecordIds: readonly string[],
    releaseSignals: (
      signals: readonly Pick<StepRecord, "stageRecordId" | "stepId">[],
    ) => Promise<void>,
  ): Promise<boolean> {
    if (!hasBaseReads(this, PrismaStepLedger.prototype, ["list", "clear"]))
      return false;
    for (let i = 0; i < stageRecordIds.length; i += 400) {
      const stageRecordId = { in: stageRecordIds.slice(i, i + 400) };
      const signals = await this.prisma.workflowStep.findMany({
        where: { stageRecordId, kind: "signal" },
        select: { stageRecordId: true, stepId: true },
      });
      if (signals.length) await releaseSignals(signals);
      await this.prisma.workflowStep.deleteMany({ where: { stageRecordId } });
    }
    return true;
  }

  async clearExcept(
    stageRecordId: string,
    keepStepIds: string[],
  ): Promise<void> {
    if (keepStepIds.length === 0) return this.clear(stageRecordId);
    const keep = [...new Set(keepStepIds)];
    if (this.databaseType === "sqlite") {
      if (typeof this.prisma.$executeRaw !== "function") {
        throw new Error(
          "Prisma client does not support $executeRaw (required for the SQLite clearExcept path)",
        );
      }
      await this.prisma.$executeRaw`
        DELETE FROM "workflow_steps"
        WHERE "stageRecordId" = ${stageRecordId}
          AND "stepId" NOT IN (SELECT value FROM json_each(${JSON.stringify(keep)}))
      `;
      return;
    }
    // A NOT IN cannot be split across independent deletes: each would
    // remove the rows the other one should preserve. Use a single bound
    // document on native Postgres for large lists. Prisma 8 binds one array.
    if (
      keep.length > 400 &&
      !this.prisma.$databaseType &&
      this.prisma.$executeRaw
    ) {
      await this.prisma.$executeRaw`
        DELETE FROM "workflow_steps"
        WHERE "stageRecordId" = ${stageRecordId}
          AND "stepId" NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(keep)}::jsonb))
      `;
      return;
    }
    await this.prisma.workflowStep.deleteMany({
      where: { stageRecordId, stepId: { notIn: keep } },
    });
  }
}

// Every method awaits the SQLite date check first (see sqlite-date-guard.ts).
guardSqliteAdapter(PrismaStepLedger.prototype, ["transactionReads"]);

export function createPrismaStepLedger(
  prisma: PrismaClient,
  options?: PrismaStepLedgerOptions,
): StepLedger {
  return new PrismaStepLedger(prisma, options);
}
