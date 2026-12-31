---
sidebar_position: 2
title: Installation
---

# Installation

To install **workflow-engine** and its associated packages, ensure your project meets the requirements below.

## Requirements

* **Node.js** >= 22.11.0 (uses modern JavaScript features and runtime patterns)
* **TypeScript** >= 5.0.0 (for full type-inference support)
* **Zod** ^4.1 (peer dependency used for type validation schemas)
* **PostgreSQL** >= 14, or **SQLite** for Prisma persistence on Prisma 6, 7 and 8
* **Prisma 7** needs Node.js 22.12+ or 24+ with this engine (Prisma 7 rejects Node 23)
* **Prisma 8** additionally needs an ES module project (`"type": "module"`) and TypeScript >= 5.9. PostgreSQL uses Node.js 22.18+, 24.11+ or 26+ and requires PostgreSQL >= 15; SQLite uses Node.js 22.20+, 24.11+ or 26+.

---

## Installing Packages

Use the `alpha` dist-tag for the engine and host packages shown below.

### 1. Core Engine
Install `@bratsos/workflow-engine` and `zod`:

```bash
# Using npm
npm install @bratsos/workflow-engine@alpha zod

# Using pnpm
pnpm add @bratsos/workflow-engine@alpha zod

# Using yarn
yarn add @bratsos/workflow-engine@alpha zod
```

### 2. Choose Your Host Runtime
Install the host package that matches your operational environment. Host packages have their own versions and depend on a specific engine release. Check that the host and your application resolve the same engine version.

* **Node.js Host** (for long-running daemon workers):
  ```bash
  npm install @bratsos/workflow-engine-host-node@alpha
  ```
* **Serverless Host** (for Cloudflare Workers, AWS Lambda, Vercel Edge, etc.):
  ```bash
  npm install @bratsos/workflow-engine-host-serverless@alpha
  ```
* **Remote Host** (for credential-free remote execution environments):
  ```bash
  npm install @bratsos/workflow-engine-host-remote@alpha
  ```

### 3. Optional: the operational console
`@bratsos/workflow-engine-console` is an embeddable run console — a `(Request) => Promise<Response>` handler plus a prebuilt UI. Nothing in the engine depends on it; see [The embeddable console](../console/overview.md).

```bash
npm install @bratsos/workflow-engine-console
```

Install the console without a dist-tag. Its `peerDependencies` specify the exact engine version it needs. Match the engine to that requirement. The console and the engine have separate version numbers.

---

## Module Format and Bundlers

* **ES modules.** All five packages are ES modules (`"type": "module"`) with `import` conditions only. From a CommonJS project, `require()` of them works on Node.js 22.18, 24.22 and 26.13 (the versions tested) and fails with `ERR_REQUIRE_ESM` on 22.11.0.
* **TypeScript in a CommonJS project.** `moduleResolution: "node10"` cannot resolve the `/kernel` and `/persistence/prisma` entry points (TS2307), and `node16` rejects a CommonJS file that imports them (TS1479). Use `nodenext` for `module` and `moduleResolution`, with TypeScript 5.9+. ES module projects work with `bundler` or `nodenext`.
* **Bundlers.** The engine loads `@ai-sdk/openai` and `@ai-sdk/anthropic` lazily with `import()`, so a bundler that bundles the engine has to resolve both. Without them esbuild stops with `Could not resolve "@ai-sdk/openai"` and a Next.js 16 build with `Module not found: Can't resolve '@ai-sdk/openai'`. Install both packages, or keep the engine out of the bundle: `serverExternalPackages` in Next.js, `--external:@ai-sdk/openai --external:@ai-sdk/anthropic` in esbuild.

---

## Optional Peer Dependencies

If your workflows leverage AI models with Anthropic or OpenAI, install the corresponding AI SDK provider packages:

```bash
# For Anthropic Claude (native or batch)
npm install @ai-sdk/anthropic

# For OpenAI Models (native or batch)
npm install @ai-sdk/openai

# For Prisma-based database persistence (recommended): Prisma 7 is the default path
npm install @prisma/client@7 @prisma/adapter-pg@7
npm install -D prisma@7
```

The engine supports Prisma 6, 7 and 8. Install `prisma` as a local dependency: `npx prisma` without a local install runs Prisma 8, so a Prisma 6 or 7 project that skips it runs the wrong major.

**Prisma 6** takes the same commands with `@6` and no adapter. The default setup for new projects here uses Prisma 7.

```bash
npm install @prisma/client@6
npm install -D prisma@6
```

For SQLite on Prisma 6 or 7, changing only `provider` is not enough: use the full shipped-schema conversion, Prisma 6's `connection_limit=1`, or Prisma 7's `@prisma/adapter-better-sqlite3`. Follow the [clean-room SQLite setup](../persistence/prisma-setup.md#2-sqlite-setup-prisma-6-7-and-8).

**Prisma 8.0.1** uses a contract and a target runtime. Install the CLI and choose one database in an ES module project.

```bash
# PostgreSQL 16
npm install --save-exact @prisma/orm-postgres@8.0.1 pg@^8.22.0 temporal-polyfill@^1.0.8
npm install --save-dev --save-exact prisma@8.0.1 @types/pg@^8.20.0
```

```bash
# SQLite (Early Access)
npm install --save-exact @prisma/orm-sqlite@8.0.1-ea.0 temporal-polyfill@^1.0.8
npm install --save-dev --save-exact prisma@8.0.1
```

Use the [Prisma 8 setup](../persistence/prisma-setup.md#prisma-8) to render the contract for your target. Wrap the runtime with `fromPrisma8(db)` and pass `{ databaseType: "sqlite" }` to SQLite-aware factories.

> **Note:** `@ai-sdk/google` and `@openrouter/ai-sdk-provider` are direct dependencies of `@bratsos/workflow-engine`; OpenRouter's Batch API is called over plain HTTP and needs no additional SDK. The Prisma adapters never import `@prisma/client` themselves — you pass them the client you generated, so Prisma 7's `prisma-client` generator with a custom `output` works unchanged. The engine also ships its reference schema at `node_modules/@bratsos/workflow-engine/prisma/schema.prisma` (Prisma 6 and 7) and a [Prisma 8 contract renderer](../persistence/prisma-setup.md#prisma-8); see [Prisma Setup](../persistence/prisma-setup.md).
