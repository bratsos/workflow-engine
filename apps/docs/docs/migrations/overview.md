---
sidebar_position: 1
title: Overview
---

# Migrations Overview

This section contains step-by-step upgrade and migration guides for `@bratsos/workflow-engine` packages.

---

## Upgrade Process

When upgrading the packages, follow this process to check for breaking changes, database schema updates, or API refactors:

### Step 1: Detect Your Version Delta
Compare your currently installed version (check `package.json` in your node modules or use `npm list @bratsos/workflow-engine`) with the target upgrade version.
* Migration guides are published for **minor and major version bumps** (e.g. `0.7` to `0.8`, `0.13` to `1.0`).
* For patch releases, check the target package and changelog for any feature-specific changes.
* For upgrades between 1.0 alphas, check the [alpha changes](./migrate-0.13-to-1.0.md#upgrading-from-an-earlier-10-alpha) and [database checklist](./migrate-0.13-to-1.0.md#database-checklist). Compare the actual schema and migration history. Apply only missing steps.
* When the target package ships `sql/ordered-read-indexes.sql`, follow [ordered read indexes](./migrate-0.13-to-1.0.md#ordered-read-indexes) for the index replacements, deployment order and rollback.
* For workflow retry, lease and concurrency settings, see [job runtime controls](./job-runtime-controls.md).
* `npx workflow-engine-codemod --from <version>` flags removed APIs and points to the relevant guide.

### Step 2: Build the Ordered Migration Chain
If you are upgrading across multiple minor versions (e.g., `0.7.0` to `0.10.0`), you must apply the migration guides **sequentially**:
1. Apply the `0.7` to `0.8` migration (run database schema updates, change deprecated code).
2. Apply the `0.8` to `0.9` migration.
3. Apply the `0.9` to `0.10` migration.

### Step 3: Run Database Migrations
For Prisma 6 and 7, follow the version guide and review the generated changes in a local development database.
1. Update your `prisma/schema.prisma` file with the new models.
2. Generate and apply the migration locally:
   ```bash
   npx prisma migrate dev --name upgrade-workflow-engine
   ```
3. Regenerate the client:
   ```bash
   npx prisma generate
   ```

On Prisma 8, merge the engine models into `prisma/contract.prisma` and run `npx prisma contract emit`. Apply changes with `npx prisma db update` or your existing migration workflow. With Prisma 8.0.1, use the [rendered contract](../persistence/prisma-setup.md#prisma-8) for your database. It specifies the descending indexes directly. Only the pinned PostgreSQL release candidate requires reapplying `mixed-order-indexes.sql` when a migration recreates one of those indexes.

---

## Available Migration Guides

Follow the guides below to migrate your code:

* [Migrating from 0.13 to 1.0](./migrate-0.13-to-1.0.md) (Latest — the `1.0.0-alpha.x` line, installed with the `@alpha` tag)
* [Migrating from 0.12 to 0.13](./migrate-0.12-to-0.13.md)
* [Migrating from 0.11 to 0.12](./migrate-0.11-to-0.12.md)
* [Migrating from 0.10 to 0.11](./migrate-0.10-to-0.11.md)
* [Migrating from 0.9 to 0.10](./migrate-0.9-to-0.10.md)
* [Migrating from 0.8 to 0.9](./migrate-0.8-to-0.9.md)
* [Migrating from 0.7 to 0.8](./migrate-0.7-to-0.8.md)
