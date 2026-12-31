import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const docs = "../../apps/docs/docs/persistence";
const skill = "skills/workflow-engine";
const references = `${skill}/references`;
const schemaExamples = [
  "README.md",
  `${docs}/prisma-setup.md`,
  `${references}/05-persistence-setup.md`,
];

it("publishes the same database performance advice in the skill and the docs", () => {
  const page = read(`${docs}/database-performance.md`);
  expect(page.replace(/^---\n[\s\S]*?\n---\n+/, "")).toEqual(
    read(`${references}/17-database-performance.md`),
  );
});

it("routes index replacements through the upgrade guide and keeps setup current", () => {
  const migration = "migrate-0.13-to-1.0.md";
  const router = read(`${skill}/migrations/README.md`);
  expect(router).toContain(`${migration}#ordered-read-indexes`);
  const guide = read(`${skill}/migrations/${migration}`);
  expect(guide).toContain("### Ordered read indexes");
  expect(guide).toContain("sql/ordered-read-indexes.sql");
  const files = readdirSync(new URL(references, root))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `${references}/${name}`);
  for (const file of [`${skill}/SKILL.md`, ...files, ...schemaExamples]) {
    expect(read(file), file).not.toMatch(
      /ordered-read-indexes\.sql|#roll-out-indexes|(?:fresh|existing) installations?\b/i,
    );
  }
});

it("documents the fields and types in the shipped Prisma models", () => {
  const fields = (schema: string) => {
    const models = new Map<string, string[]>();
    for (const model of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
      const entries = model[2]!.matchAll(/^[ \t]+(\w+)[ \t]+([\w?\[\]]+)/gm);
      models.set(
        model[1]!,
        Array.from(entries, ([, key, type]) => `${key} ${type}`).sort(),
      );
    }
    return models;
  };
  const expected = fields(read("prisma/schema.prisma"));
  expect(expected.has("AICall")).toBe(true);
  for (const file of schemaExamples) {
    expect(fields(read(file)), file).toEqual(expected);
  }
});

it("keeps the ordered indexes in both contracts and every schema example", () => {
  const ddl = read("sql/ordered-read-indexes.sql");
  const indexes = Array.from(ddl.matchAll(/ON "(\w+)" \(([^)]+)\)/g));
  expect(indexes.length).toBeGreaterThanOrEqual(4);
  const declarations = [
    "prisma/schema.prisma",
    "prisma/contract.prisma",
    "prisma/contract-sqlite.prisma",
    ...schemaExamples,
  ].map((file) => ({ file, schema: read(file) }));
  for (const target of ["postgres", "sqlite"]) {
    declarations.push({
      file: `rendered ${target}`,
      schema: execFileSync(
        process.execPath,
        [fileURLToPath(new URL("prisma/render-contract.mjs", root)), target],
        { encoding: "utf8" },
      ),
    });
  }
  for (const { file, schema } of declarations) {
    for (const [, table, names] of indexes) {
      const model = schema
        .split(/model \w+ \{/)
        .find((body) => body.split("\n}")[0]?.includes(`@@map("${table}")`));
      expect(model?.split("\n}")[0], `${file} on ${table}`).toContain(
        `@@index([${names!.replaceAll('"', "")}]`,
      );
    }
  }
});
