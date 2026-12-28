#!/usr/bin/env node
// Print the newest Prisma 8 releases on npm as `name=version` lines.
// Under GitHub Actions they go to $GITHUB_OUTPUT too.
// SQLite ships on the Early Access channel. Ignore dev and integration builds.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const PACKAGES = {
  prisma: "prisma",
  "orm-postgres": "@prisma/orm-postgres",
  "orm-sqlite": "@prisma/orm-sqlite",
};
const RELEASE = /^8\.(\d+)\.(\d+)(?:-(rc|ea)\.(\d+))?$/;

// For the same minor and patch, prefer final, then RC, then Early Access.
const rank = (version) => {
  const [, minor, patch, channel, build] = version.match(RELEASE);
  const priority = channel === "ea" ? 0 : channel === "rc" ? 1 : 2;
  return [Number(minor), Number(patch), priority, Number(build ?? 0)];
};
const newer = (a, b) => {
  const [ra, rb] = [rank(a), rank(b)];
  const i = ra.findIndex((n, k) => n !== rb[k]);
  return i < 0 ? 0 : ra[i] - rb[i];
};

const lines = [];
for (const [key, name] of Object.entries(PACKAGES)) {
  const versions = JSON.parse(
    execFileSync("npm", ["view", name, "versions", "--json"], {
      encoding: "utf8",
    }),
  ).filter(
    (version) =>
      RELEASE.test(version) && (key === "orm-sqlite" || !version.includes("-ea.")),
  );
  if (versions.length === 0) throw new Error(`npm lists no Prisma 8 ${name}`);
  lines.push(`${key}=${versions.sort(newer).at(-1)}`);
}

console.log(lines.join("\n"));
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}
