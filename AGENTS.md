# AGENTS.md

Instructions for AI agents working in this repository.

## Git commits

- Write **single-line** commit messages — a concise subject only. No body, no bulleted description.
- **Never** add a `Co-Authored-By` trailer, a "Co-authored-by: <model>" line, or any "Generated with …" line to commits or PR descriptions.
- Keep the Conventional Commits style for the subject (e.g. `fix(persistence): reconcile adapter semantics`, `feat(core)!: curried defineStage`).

## Consumer documentation

- Keep `skills/workflow-engine/SKILL.md`, its numbered references, package READMEs and usage pages focused on the current API and schema. Explain the workload each index serves and how to verify it. Use one recommended setup for each supported database and Prisma version.
- Put version comparisons, superseded examples, replacement indexes, upgrade SQL, deployment order and rollback in the relevant `skills/workflow-engine/migrations/` guide inside the engine package. Route the version change from its `README.md`. Check the generated migration pages and links. Keep operational advice about supported configurations in the usage guides.
- Exercise examples against the exported APIs. Check the contents of a local `pnpm pack`, including new references, migrations and SQL companions.

## Database performance and compatibility

Start with [the query inventory and historical regressions](DATABASE-PERFORMANCE.md). Trace the kernel command, host tick or console request through every adapter, including post-commit callbacks, spill wrappers, retries, triggers and cleanup. Count statements and returned bytes for empty, one-row and wide inputs.

- Select only fields the caller uses. Filter eligible workflows, versions, due times, tenants and statuses before ordering and limiting. Use deterministic keyset cursors. Measure ties, locked heads, sparse matches and delayed work ahead of ready work.
- Batch independent reads and writes by exact keys. Bound parameters, statement size and resident payloads. Map results by key, preserve input order, check duplicates and empty inputs, and keep negative filters intact. A loop inside `Promise.all` still issues one query per item.
- Preserve status, version, attempt, start time, lease and owner predicates in mutations. Keep PostgreSQL claim locks, sorted outbox reservations, conflict-safe inserts and fresh reads after conflicts. A unique violation aborts a PostgreSQL transaction. Never publish jobs or do external work before the run commits. Keep failed cleanup retryable, and recheck eligibility after external I/O.
- Keep transaction reads on the scoped connection, preserve custom overrides, and guard writes against rollback. Reuse clients. Keep optional fast paths compatible with custom ports and delegate-only fallbacks. Bind values, use the validated enum identifier, UTC conversion helpers, SQLite date codecs and Prisma 8 raw column declarations. Preserve literal prefix and JSON scalar behavior. Recheck exact keys before destructive prefix cleanup.
- When a port gains an optional method, check the spill decorator, test harness, in-memory implementation, custom adapter guide and transaction read wrappers. For StepLedger update the exhaustive method list in `src/__tests__/utils/step-ledger-double.ts` under the engine package. Test both a capable client and fallback behavior.
- Test the actual emitted SQL with real PostgreSQL and SQLite fixtures per [CONTRIBUTING.md](CONTRIBUTING.md). Use disposable databases only. Include Prisma 6, 7 and 8, non-UTC PostgreSQL, SQLite date storage, rollback, concurrent workers and stored rows. Assert work with statement counts, plans, buffers or rows visited under absent, current and stale statistics. A LIMIT after a scan or sort does not bound work.
- Synchronize `prisma/schema.prisma`, both Prisma 8 contracts, renderer, mixed-order indexes, applicable SQL companions, setup examples, migration guides and consumer skills. Preserve indexes named by SQLite hints. Check write amplification before adding indexes. Include a changeset with rollout order and compatibility for schema or SQL changes. Run the rollout check, Biome, typechecks and relevant suites. Record measured results separately from estimates.
- Verify the actual index columns, directions, predicate and validity on a reused database. `IF NOT EXISTS` accepts a stale index with the same name. Keep the docs and the packaged performance guide in sync with `pnpm test:workspace database-guidance`.
