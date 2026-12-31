import { literalPrefixQuery, prefixCandidates } from "./literal-prefix.js";
import {
  prefixRange,
  pruneRows,
  RetentionIndexes,
  writeRetentionSql,
} from "./retention-sql.js";
import { withTransactionWriteGuard } from "./transaction-writes.js";
/**
 * PrismaAICallLogger - Prisma implementation of AICallLogger
 *
 * Handles AI call logging to the database. Uses fire-and-forget pattern
 * for non-blocking logging during AI operations.
 */

import { AICallWriteTracker } from "../../ai/write-tracker.js";
import type { Persistence } from "../../kernel/ports";
import { createLogger, isTraceTextEnabled } from "../../utils/logger";
import type {
  AICallFlushOptions,
  AICallLogger,
  AICallRecord,
  AIHelperStats,
  CreateAICallInput,
} from "../interface";
import type { DatabaseType } from "./persistence";
import {
  type EnginePrismaClient,
  readPrismaSql,
  validateDatabaseType,
} from "./prisma-client-type";
import { isUniqueViolation } from "./sql-errors";
import {
  armSqliteAdapter,
  guardSqliteAdapter,
  shareSqliteGuard,
  sqliteCheckFor,
} from "./sqlite-date-guard";
import { hasBaseReads, sqliteTransactionReads } from "./transaction-reads";

import { utcTimestampParam } from "./utc-timestamps.js";

const logger = createLogger("AICallLogger");

// Structural client type -- see prisma-client-type.ts.
type PrismaClient = EnginePrismaClient;

type MetadataRecord = Record<string, unknown>;

function getMetadataRecord(metadata: unknown): MetadataRecord {
  if (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata)
  ) {
    return metadata as MetadataRecord;
  }
  return {};
}

function getMetadataString(metadata: unknown, key: string): string | undefined {
  const value = getMetadataRecord(metadata)[key];
  return typeof value === "string" ? value : undefined;
}

function getBatchMetadata(
  metadata: unknown,
  batchId: string,
  requestId: string | undefined,
): MetadataRecord {
  return {
    ...getMetadataRecord(metadata),
    batchId,
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

/**
 * The cost-accounting columns every write carries. All nullable in the
 * schema; an input that omits one writes NULL, never a guessed figure.
 */
function costColumns(call: CreateAICallInput): {
  estimatedCost: number | null;
  reportedCost: number | null;
  costSource: string | null;
  servedBy: string | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
} {
  return {
    estimatedCost: call.estimatedCost ?? null,
    reportedCost: call.reportedCost ?? null,
    costSource: call.costSource ?? null,
    servedBy: call.servedBy ?? null,
    cachedInputTokens: call.cachedInputTokens ?? null,
    reasoningTokens: call.reasoningTokens ?? null,
  };
}

function attributionColumns(call: CreateAICallInput) {
  return {
    ...(call.workflowRunId !== undefined
      ? { workflowRunId: call.workflowRunId }
      : {}),
    ...(call.tenantId !== undefined ? { tenantId: call.tenantId } : {}),
    ...(call.labels !== undefined ? { labels: call.labels } : {}),
    ...(call.textExpiresAt !== undefined
      ? { textExpiresAt: call.textExpiresAt }
      : {}),
  };
}

interface AICallRow {
  id: string;
  createdAt: Date;
  topic: string;
  callType: string;
  modelKey: string;
  modelId: string;
  prompt: string;
  response: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  estimatedCost: number | null;
  reportedCost: number | null;
  costSource: string | null;
  servedBy: string | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  batchId: string | null;
  requestId: string | null;
  metadata: unknown;
}

// listCalls exposes these fields only. Avoid reading attribution labels or
// additional columns a consumer may store alongside the engine's fields.
const callColumns = {
  id: "text",
  createdAt: "timestamp",
  topic: "text",
  callType: "text",
  modelKey: "text",
  modelId: "text",
  prompt: "text",
  response: "text",
  inputTokens: "int",
  outputTokens: "int",
  cost: "float",
  estimatedCost: "float",
  reportedCost: "float",
  costSource: "text",
  servedBy: "text",
  cachedInputTokens: "int",
  reasoningTokens: "int",
  batchId: "text",
  requestId: "text",
  metadata: "json",
} as const;

function toRecord(row: AICallRow): AICallRecord {
  return {
    id: row.id,
    createdAt: row.createdAt,
    topic: row.topic,
    callType: row.callType,
    modelKey: row.modelKey,
    modelId: row.modelId,
    prompt: row.prompt,
    response: row.response,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cost: row.cost,
    ...(row.batchId !== null ? { batchId: row.batchId } : {}),
    ...(row.requestId !== null ? { requestId: row.requestId } : {}),
    ...(row.estimatedCost !== null ? { estimatedCost: row.estimatedCost } : {}),
    ...(row.reportedCost !== null ? { reportedCost: row.reportedCost } : {}),
    ...(row.costSource !== null ? { costSource: row.costSource } : {}),
    ...(row.servedBy !== null ? { servedBy: row.servedBy } : {}),
    ...(row.cachedInputTokens !== null
      ? { cachedInputTokens: row.cachedInputTokens }
      : {}),
    ...(row.reasoningTokens !== null
      ? { reasoningTokens: row.reasoningTokens }
      : {}),
    metadata: row.metadata ?? null,
  };
}

export interface PrismaAICallLoggerOptions {
  /** Database type. Defaults to "postgresql". */
  databaseType?: DatabaseType;
}

export class PrismaAICallLogger implements AICallLogger {
  private readonly databaseType: DatabaseType;
  private readonly writes = new AICallWriteTracker();
  private readonly retentionIndexes: RetentionIndexes;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaAICallLoggerOptions = {},
  ) {
    this.prisma = withTransactionWriteGuard(
      prisma,
      options.databaseType ?? "postgresql",
    );
    this.databaseType = options.databaseType ?? "postgresql";
    validateDatabaseType(prisma, this.databaseType);
    if (this.databaseType === "sqlite") armSqliteAdapter(this, prisma);
    this.retentionIndexes = new RetentionIndexes(
      this.prisma,
      this.databaseType,
    );
  }

  #trackWrite(
    write: () => Promise<void>,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const done = this.writes.begin();
    const result = Promise.resolve().then(write);
    void result.then(done, (error: unknown) => {
      this.writes.fail();
      done();
      const message = "Failed to persist AI call";
      const includeError = isTraceTextEnabled();
      logger.warn(message, includeError ? { ...fields, error } : fields, () =>
        includeError ? [message, error] : [message],
      );
    });
    return result;
  }

  /**
   * Returns the insert promise, with a rejection handler for fire-and-forget
   * callers, so callers coordinating run erasure can wait for it.
   */
  logCall(call: CreateAICallInput): Promise<void> {
    return this.#trackWrite(
      async () => {
        await sqliteCheckFor(this);
        await this.prisma.aICall.create({
          select: { id: true },
          data: {
            topic: call.topic,
            callType: call.callType,
            modelKey: call.modelKey,
            modelId: call.modelId,
            prompt: call.prompt,
            response: call.response,
            inputTokens: call.inputTokens,
            outputTokens: call.outputTokens,
            cost: call.cost,
            ...costColumns(call),
            ...attributionColumns(call),
            metadata: call.metadata,
            ...(call.batchId !== undefined ? { batchId: call.batchId } : {}),
            ...(call.requestId !== undefined
              ? { requestId: call.requestId }
              : {}),
          },
        });
      },
      {
        workflowRunId: call.workflowRunId,
        topic: call.topic,
        batchId: call.batchId,
        requestId: call.requestId,
        model: call.modelKey,
      },
    );
  }

  flush(options?: AICallFlushOptions) {
    return this.writes.flush(options);
  }

  /**
   * Log batch results (for recording batch API results)
   */
  logBatchResults(
    batchId: string,
    results: CreateAICallInput[],
  ): Promise<void> {
    return this.#trackWrite(
      async () => {
        await sqliteCheckFor(this);
        await this.#insertBatchResults(batchId, results);
      },
      { batchId },
    );
  }

  async #insertBatchResults(
    batchId: string,
    results: CreateAICallInput[],
  ): Promise<void> {
    const data = results.map((call) => {
      const requestId =
        call.requestId ?? getMetadataString(call.metadata, "requestId");

      if (requestId === undefined) {
        logger.warn(
          "Batch result has no requestId; duplicate protection cannot be enforced for this row.",
          { batchId, topic: call.topic, workflowRunId: call.workflowRunId },
          () => [
            "Batch result has no requestId; duplicate protection cannot be enforced for this row.",
            { batchId },
          ],
        );
      }

      return {
        topic: call.topic,
        callType: call.callType,
        modelKey: call.modelKey,
        modelId: call.modelId,
        prompt: call.prompt,
        response: call.response,
        inputTokens: call.inputTokens,
        outputTokens: call.outputTokens,
        cost: call.cost,
        ...costColumns(call),
        ...attributionColumns(call),
        batchId,
        ...(requestId !== undefined ? { requestId } : {}),
        metadata: getBatchMetadata(call.metadata, batchId, requestId),
      };
    });

    if (
      this.databaseType === "postgresql" ||
      this.prisma.$databaseType === "sqlite"
    ) {
      await this.prisma.aICall.createMany({ data, skipDuplicates: true });
      return;
    }

    // Native SQLite has no skipDuplicates. Keep inserts below 999 binds
    // and batch the common case of new, keyed results. Only keyed rows can
    // safely be retried if the client's createMany issued multiple inserts.
    const calls = this.prisma.aICall;
    for (let i = 0; i < data.length; i += 32) {
      let chunk = data.slice(i, i + 32);
      if (
        chunk.length > 1 &&
        chunk.every((row) => row.requestId !== undefined)
      ) {
        try {
          await calls.createMany({ data: chunk });
          continue;
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          // Replaying an entire batch should not issue a failed insert per row.
          const existing: { requestId: string }[] = await calls.findMany({
            where: {
              batchId,
              requestId: { in: chunk.map((row) => row.requestId) },
            },
            select: { requestId: true },
          });
          const seen = new Set(existing.map((row) => row.requestId));
          chunk = chunk.filter((row) => !seen.has(row.requestId!));
        }
      }
      for (const row of chunk) {
        try {
          await calls.create({ data: row, select: { id: true } });
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
        }
      }
    }
  }

  /**
   * Get aggregated stats for a topic prefix
   */
  async getStats(topicPrefix: string): Promise<AIHelperStats> {
    type Totals = AIHelperStats["perModel"][string];
    const literal = literalPrefixQuery<Totals & { modelKey: string }>(
      this.prisma,
      "ai_calls",
      "topic",
      topicPrefix,
      {
        databaseType: this.databaseType,
        columns: {
          modelKey: "text",
          calls: "bigint",
          inputTokens: "bigint",
          outputTokens: "bigint",
          cost: "float",
        },
        select: `"modelKey", COUNT(*) AS "calls", SUM("inputTokens") AS "inputTokens",
          SUM("outputTokens") AS "outputTokens", SUM("cost") AS "cost"`,
        suffix: ' GROUP BY "modelKey"',
      },
    );
    const models = new Map<string, Totals>();
    if (literal) {
      for (const row of await literal) {
        models.set(row.modelKey, {
          calls: Number(row.calls),
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          cost: Number(row.cost),
        });
      }
    } else {
      // Structural clients without raw SQL still need literal prefix semantics.
      const rows = await this.prisma.aICall.findMany({
        where: { topic: { startsWith: prefixCandidates(topicPrefix) } },
        select: {
          modelKey: true,
          inputTokens: true,
          outputTokens: true,
          cost: true,
          topic: true,
        },
      });
      for (const row of rows) {
        if (!row.topic.startsWith(topicPrefix)) continue;
        const totals = models.get(row.modelKey) ?? {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cost: 0,
        };
        totals.calls++;
        totals.inputTokens += row.inputTokens;
        totals.outputTokens += row.outputTokens;
        totals.cost += row.cost;
        models.set(row.modelKey, totals);
      }
    }
    const stats = {
      totalCalls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCost: 0,
      perModel: Object.fromEntries(models),
    };
    for (const model of models.values()) {
      stats.totalCalls += model.calls;
      stats.totalInputTokens += model.inputTokens;
      stats.totalOutputTokens += model.outputTokens;
      stats.totalCost += model.cost;
    }
    return stats;
  }

  /**
   * Authoritative USD cost over [from, to). A null group collects rows
   * without the selected label.
   */
  async costByTenant({
    tenantId,
    from,
    to,
    groupBy,
  }: {
    tenantId: string;
    from: Date;
    to: Date;
    groupBy?: string;
  }): Promise<{
    totalCost: number;
    groups?: { label: string | null; cost: number }[];
  }> {
    if (this.prisma.$queryRaw || this.prisma.$queryRawUnsafe) {
      const pg = this.databaseType === "postgresql";
      const args: unknown[] = [
        tenantId,
        pg ? from.toISOString() : from,
        pg ? to.toISOString() : to,
      ];
      // Bind the literal label name, even if it contains dots, quotes or
      // brackets. SQLite's JSON path syntax cannot address every such key.
      const label = pg
        ? `CASE WHEN jsonb_typeof("labels" -> $4::text) = 'string'
            THEN "labels" ->> $4::text END`
        : `CASE WHEN json_type("labels") = 'object'
            THEN (SELECT j.value FROM json_each("labels") AS j
              WHERE j.key = $4 AND j.type = 'text' LIMIT 1) END`;
      if (groupBy !== undefined) args.push(groupBy);
      const rows = await readPrismaSql<{ label: string | null; cost: number }>(
        this.prisma,
        this.databaseType,
        { label: "text", cost: "float" },
        `SELECT ${groupBy === undefined ? "NULL" : label} AS "label", COALESCE(SUM("cost"), 0.0) AS "cost"
          FROM "ai_calls" WHERE "tenantId" = $1 AND "createdAt" >= ${pg ? utcTimestampParam(2) : "$2"}
          AND "createdAt" < ${pg ? utcTimestampParam(3) : "$3"}${groupBy === undefined ? "" : " GROUP BY 1"}`,
        args,
      );
      const totalCost = rows.reduce(
        (total, row) => total + Number(row.cost),
        0,
      );
      return groupBy === undefined
        ? { totalCost }
        : {
            totalCost,
            groups: rows.map(({ label, cost }) => ({
              label,
              cost: Number(cost),
            })),
          };
    }
    const where = { tenantId, createdAt: { gte: from, lt: to } };
    const rows: { cost: number; labels?: unknown }[] =
      await this.prisma.aICall.findMany({
        where,
        select:
          groupBy === undefined ? { cost: true } : { cost: true, labels: true },
      });
    if (groupBy === undefined) {
      return { totalCost: rows.reduce((total, row) => total + row.cost, 0) };
    }

    const costs = new Map<string | null, number>();
    let totalCost = 0;
    for (const { cost, labels } of rows) {
      const label = getMetadataString(labels, groupBy) ?? null;
      totalCost += cost;
      costs.set(label, (costs.get(label) ?? 0) + cost);
    }
    return {
      totalCost,
      groups: Array.from(costs, ([label, cost]) => ({ label, cost })),
    };
  }

  transactionReads(
    persistence: Persistence,
  ): Partial<AICallLogger> | undefined {
    if (this.databaseType !== "sqlite") return undefined;
    return sqliteTransactionReads(persistence, this.prisma, (tx) => {
      if (!hasBaseReads(this, PrismaAICallLogger.prototype, ["getStats"]))
        return undefined;
      const reader = new PrismaAICallLogger(tx, {
        databaseType: this.databaseType,
      });
      shareSqliteGuard(reader, this);
      return { getStats: reader.getStats.bind(reader) };
    });
  }

  /**
   * Check if batch results are already recorded
   */
  async isRecorded(batchId: string): Promise<boolean> {
    if (this.prisma.$queryRaw || this.prisma.$queryRawUnsafe) {
      // A metadata OR can turn an indexed hit into a scan of all call JSON.
      // Seek the dedicated column first. Only inspect legacy data on a miss.
      const legacy =
        this.databaseType === "postgresql"
          ? `jsonb_typeof("metadata" -> 'batchId') = 'string' AND "metadata" ->> 'batchId' = $1`
          : `json_type("metadata", '$.batchId') = 'text' AND json_extract("metadata", '$.batchId') = $1`;
      const rows = await readPrismaSql<{ found: number }>(
        this.prisma,
        this.databaseType,
        { found: "int" },
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM "ai_calls" WHERE "batchId" = $1)
          THEN 1 WHEN EXISTS (SELECT 1 FROM "ai_calls" WHERE ${legacy}) THEN 1 ELSE 0 END AS "found"`,
        [batchId],
      );
      return Number(rows[0]!.found) === 1;
    }
    const row = await this.prisma.aICall.findFirst({
      select: { id: true },
      where: {
        OR: [
          { batchId },
          {
            metadata: {
              path: this.databaseType === "sqlite" ? "$.batchId" : ["batchId"],
              equals: batchId,
            },
          },
        ],
      },
    });
    return row !== null;
  }

  /**
   * List the calls under a topic prefix, oldest first, with every cost
   * figure as recorded.
   */
  async listCalls(topicPrefix: string): Promise<AICallRecord[]> {
    const nativeSqlite =
      this.databaseType === "sqlite" && !this.prisma.$databaseType;
    const literal = literalPrefixQuery<AICallRow>(
      this.prisma,
      "ai_calls",
      "topic",
      topicPrefix,
      {
        databaseType: this.databaseType,
        suffix: ' ORDER BY "createdAt" ASC, "id" ASC',
        columns: callColumns,
        select: Object.keys(callColumns)
          .map((column) =>
            nativeSqlite && column === "metadata"
              ? 'CAST("metadata" AS TEXT) AS "metadata"'
              : `"${column}"`,
          )
          .join(", "),
        ...(nativeSqlite ? { jsonColumns: ["metadata"] } : {}),
      },
    );
    const rows = literal
      ? await literal
      : (
          (await this.prisma.aICall.findMany({
            where: { topic: { startsWith: prefixCandidates(topicPrefix) } },
            select: Object.fromEntries(
              Object.keys(callColumns).map((column) => [column, true]),
            ),
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })) as AICallRow[]
        ).filter((row) => row.topic.startsWith(topicPrefix));
    return rows.map(toRecord);
  }

  async deleteForRuns(runIds: readonly string[]): Promise<number> {
    const pg = this.databaseType === "postgresql";
    const topic = pg ? '"topic" COLLATE "C"' : '"topic"';
    // Calls logged before run attribution, by their topic. SQLite is held to
    // the partial index: its statistics can prefer `workflowRunId`'s, which
    // reads every unattributed call.
    const legacy = pg
      ? `"ai_calls"`
      : `"ai_calls" INDEXED BY "ai_calls_legacy_topic_idx"`;
    let removed = 0;
    const ids = [...new Set(runIds)];
    for (let offset = 0; offset < ids.length; offset += 32) {
      const chunk = ids.slice(offset, offset + 32);
      const run = (sql: string, args: unknown[]) =>
        writeRetentionSql(this.prisma, this.databaseType, sql, args);
      removed += await run(
        `DELETE FROM "ai_calls" WHERE "workflowRunId" IN (${chunk.map((_, i) => `$${i + 1}`).join(", ")})`,
        chunk,
      );
      // Repeat the partial-index predicate inside each range. Factoring it
      // out turns SQLite's range searches into a scan of the legacy index.
      const ranges = chunk.map(
        (_, i) =>
          `("workflowRunId" IS NULL AND ${topic} >= $${2 * i + 1} AND ${topic} < $${2 * i + 2})`,
      );
      removed += await run(
        `DELETE FROM ${legacy} WHERE ${ranges.join(" OR ")}`,
        chunk.flatMap((id) => prefixRange(`workflow.${id}.`)),
      );
    }
    return removed;
  }

  async pruneCalls(olderThan: Date, limit: number): Promise<number> {
    return pruneRows(
      this.prisma,
      this.databaseType,
      "aiCalls",
      olderThan,
      limit,
      this.retentionIndexes,
    );
  }

  async clearExpiredText(now: Date, limit: number): Promise<number> {
    return pruneRows(
      this.prisma,
      this.databaseType,
      "aiCallText",
      now,
      limit,
      this.retentionIndexes,
    );
  }
}

// Writes run the SQLite date check inside the tracked promise.

guardSqliteAdapter(PrismaAICallLogger.prototype, [
  "logCall",
  "logBatchResults",
  "flush",
  "transactionReads",
]);

// Factory function to create PrismaAICallLogger with prisma client
export function createPrismaAICallLogger(
  prisma: PrismaClient,
  options: PrismaAICallLoggerOptions = {},
): PrismaAICallLogger {
  return new PrismaAICallLogger(prisma, options);
}
