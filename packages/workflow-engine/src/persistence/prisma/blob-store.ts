import { literalPrefixQuery, prefixCandidates } from "./literal-prefix.js";
import { withTransactionWriteGuard } from "./transaction-writes.js";
/**
 * Prisma-backed `BlobStore`.
 *
 * Stage outputs (and every `ctx.step` replay's `ctx.input`) are resolved
 * from the blob store, so every process that executes or polls a run must
 * read the same store. This adapter keeps blobs in a `WorkflowBlob` table
 * (`workflow_blobs`), keyed by the artifact key, so a Prisma-backed
 * deployment needs no object storage to be replay-safe across processes.
 *
 * The table is optional: the client type here requires only the
 * `workflowBlob` delegate, so consumers who bring their own `BlobStore`
 * (S3, R2, ...) do not have to add the model.
 */

import type { BlobStore, Persistence } from "../../kernel/ports.js";
import type {
  EnginePrismaClient,
  PrismaDelegate,
} from "./prisma-client-type.js";
import { validateDatabaseType } from "./prisma-client-type.js";
import { hasBaseReads, sqliteTransactionReads } from "./transaction-reads.js";

export interface PrismaBlobStoreOptions {
  /** Database type. Defaults to the Prisma 8 target, or PostgreSQL. */
  databaseType?: "postgresql" | "sqlite";
}

/** The one delegate the Prisma blob store needs. */
export interface BlobPrismaClient
  extends Pick<
    EnginePrismaClient,
    "$databaseType" | "$queryRaw" | "$queryRawUnsafe" | "$withColumns"
  > {
  workflowBlob: PrismaDelegate;
}

// Leave room under native SQLite's bind limit. Keep just one batch of
// potentially large JSON payloads in the driver at a time.
function* keyBatches(keys: readonly string[]) {
  const unique = [...new Set(keys)];
  for (let offset = 0; offset < unique.length; offset += 400)
    yield unique.slice(offset, offset + 400);
}

export class PrismaBlobStore implements BlobStore {
  private readonly databaseType: "postgresql" | "sqlite";

  constructor(
    private readonly prisma: BlobPrismaClient,
    options: PrismaBlobStoreOptions = {},
  ) {
    this.databaseType =
      options.databaseType ?? prisma.$databaseType ?? "postgresql";
    validateDatabaseType(prisma, this.databaseType);
    this.prisma = withTransactionWriteGuard(prisma);
  }

  async put(key: string, data: unknown): Promise<void> {
    await this.prisma.workflowBlob.upsert({
      where: { key },
      create: { key, data: data as unknown },
      update: { data: data as unknown },
      select: { key: true },
    });
  }

  async get(key: string): Promise<unknown> {
    const row = await this.prisma.workflowBlob.findUnique({
      where: { key },
      select: { data: true },
    });
    if (!row) {
      throw new Error(`Blob not found: ${key}`);
    }
    return row.data;
  }

  async getMany(keys: readonly string[]): Promise<Map<string, unknown>> {
    const result = new Map<string, unknown>();
    // A decorator or subclass may implement decoding or access policy in get.
    if (!hasBaseReads(this, PrismaBlobStore.prototype, ["get"])) {
      for (const key of new Set(keys)) result.set(key, await this.get(key));
      return result;
    }
    for (const batch of keyBatches(keys)) {
      const rows = await this.prisma.workflowBlob.findMany({
        where: { key: { in: batch } },
        select: { key: true, data: true },
      });
      for (const { key, data } of rows) result.set(key, data);
    }
    return result;
  }

  async has(key: string): Promise<boolean> {
    const row = await this.prisma.workflowBlob.findUnique({
      where: { key },
      select: { key: true },
    });
    return row !== null;
  }

  async delete(key: string): Promise<void> {
    await this.prisma.workflowBlob.deleteMany({ where: { key } });
  }

  async deleteForPurge(key: string): Promise<boolean> {
    return (
      (await this.prisma.workflowBlob.deleteMany({ where: { key } })).count > 0
    );
  }

  async deleteManyForPurge(keys: readonly string[]): Promise<number> {
    let count = 0;
    if (!hasBaseReads(this, PrismaBlobStore.prototype, ["deleteForPurge"])) {
      for (const key of new Set(keys))
        if (await this.deleteForPurge(key)) count++;
      return count;
    }
    for (const batch of keyBatches(keys)) {
      count += (
        await this.prisma.workflowBlob.deleteMany({
          where: { key: { in: batch } },
        })
      ).count;
    }
    return count;
  }

  async list(prefix: string): Promise<string[]> {
    const literal = literalPrefixQuery<{ key: string }>(
      this.prisma,
      "workflow_blobs",
      "key",
      prefix,
      {
        databaseType: this.databaseType,
        columns: { key: "text" },
        select: '"key"',
        suffix: ' ORDER BY "key" ASC',
      },
    );
    if (literal) return (await literal).map((row) => row.key);
    const rows = (await this.prisma.workflowBlob.findMany({
      where: { key: { startsWith: prefixCandidates(prefix) } },
      select: { key: true },
      orderBy: { key: "asc" },
    })) as Array<{ key: string }>;
    return rows.map((r) => r.key).filter((key) => key.startsWith(prefix));
  }

  transactionReads(persistence: Persistence): Partial<BlobStore> | undefined {
    return sqliteTransactionReads(persistence, this.prisma, (tx) => {
      // Keep custom reader policy and decoding on the configured port.
      if (
        !hasBaseReads(this, PrismaBlobStore.prototype, [
          "get",
          "getMany",
          "has",
          "list",
        ])
      )
        return undefined;
      const reader = new PrismaBlobStore(
        tx as EnginePrismaClient & BlobPrismaClient,
        { databaseType: this.databaseType },
      );
      return {
        get: reader.get.bind(reader),
        getMany: reader.getMany.bind(reader),
        has: reader.has.bind(reader),
        list: reader.list.bind(reader),
      };
    });
  }
}

export function createPrismaBlobStore(
  prisma: BlobPrismaClient,
  options?: PrismaBlobStoreOptions,
): BlobStore {
  return new PrismaBlobStore(prisma, options);
}
