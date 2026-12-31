// Render the pinned RC models for Prisma 8 with explicit capabilities and
// native descending indexes. Keep the input files usable with the pinned CLI.
import { readFileSync } from "node:fs";

const target = process.argv[2];
if (target !== "postgres" && target !== "sqlite") {
  throw new Error("usage: node render-contract.mjs <postgres|sqlite>");
}

const sqlite = target === "sqlite";
const file = sqlite ? "contract-sqlite.prisma" : "contract.prisma";
const models = readFileSync(new URL(file, import.meta.url), "utf8")
  .replace(/^[ \t]*\/\/.*\n/gm, "")
  .trim()
  .replace(
    /(@@index\(\[(?!workflowRunId,)[^\]]*?)\bcreatedAt, id\]/g,
    "$1sort(createdAt, Desc), sort(id, Desc)]",
  )
  .replaceAll(
    "@@index([status, priority, createdAt]",
    "@@index([status, sort(priority, Desc), createdAt]",
  );

console.log(`// use prisma-8
capabilities {
  +${sqlite ? "sqlite3_39" : "postgres16"}
  +${target}Driver
}

${models}`);
