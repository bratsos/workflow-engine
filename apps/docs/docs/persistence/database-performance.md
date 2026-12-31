---
sidebar_position: 3
title: Database performance
---

# Database performance

Measure the whole operation, from the host tick or request through the work that follows commit. Record the engine and Prisma versions, database, host count, concurrency, poll interval, queue depth, retained history, and typical and largest stage payloads. Paths below are relative to `node_modules/@bratsos/workflow-engine`.

## Query indexes

Use the engine’s Prisma schema or contract. Check how the database serves the following reads with representative filters and page sizes.

| Table | Ordered columns | Query served |
| --- | --- | --- |
| `workflow_stages` | `status, nextPollAt` | Find due suspended stages in poll order. |
| `workflow_stages` | `nextPollAt` | Find due work across statuses. |
| `workflow_steps` | `stageRecordId, seq` | Read a stage’s ledger in execution order. |
| `workflow_logs` | `workflowRunId, createdAt, id` | Page through a run’s logs, including timestamp ties. |
| `workflow_annotations` | `workflowRunId, createdAt, id` | Page through a run’s annotations in a stable order. |
| `workflow_runs` and `job_queue` | `status, priority DESC, createdAt ASC` | Claim higher priorities first, then the oldest work at each priority. |

Verify the columns, sort directions, uniqueness and predicates in the database. A matching name alone tells you little about the plan. Preserve the unique keys and the named outbox delivery indexes. For the pinned Prisma 8 PostgreSQL release candidate, use `prisma/mixed-order-indexes.sql` for the six directed indexes. The rendered Prisma 8.0.1 contract specifies their directions directly.

### SQL for specific workloads

Choose the files for your database (`postgresql` or `sqlite`). Include them in the project’s database provisioning and measure the added storage and write cost.

- **Workflow concurrency limits** need the expression index in `sql/job-workflow-index.<dialect>.sql` for bounded claims with `maxConcurrent`.
- **Age retention and targeted erasure** use `sql/retention-indexes.<dialect>.sql`. The partial `workflow_runs_purge_idx` excludes active runs and orders terminal runs by status, effective finish time and ID. SQLite needs the erasure indexes for targeted cleanup.
- **Table pruning** uses `outbox_events.pruneTerminal` and `sql/retention-eligibility.<dialect>.sql`. Keep the triggers and partial indexes together. A run status change between active and terminal updates its published events, so measure this cost on long histories.
- **Optional searches** use selected statements from `sql/read-indexes.<dialect>.sql` for topic, annotation and blob prefixes, or for `isRecorded` lookups in metadata when the batch ID column misses. Omit the blob statement for external stores. Check the plan with realistic prefixes. PostgreSQL may use a plain index with C collation. SQLite LIKE folds ASCII case by default, so a BINARY key index alone cannot serve the prefix range. Avoid identifiers that differ only by case.

## Match the symptom to the work

| Symptom | First action | Verify |
| --- | --- | --- |
| Idle polling dominates | Reuse the client and adapters across ticks. For Node on PostgreSQL use a dedicated LISTEN connection and wake the host on run notifications. Keep periodic sweeps for lost notifications, retries and deadlines. | Count empty ticks and pool waits across **all** processes. Reserve connection capacity for heartbeats and post-commit work. |
| Backlog grows | Sample `engine.stats` and compare oldest pending, overdue stages and live outbox age. Use `run.listVersions` occasionally to find stranded builds. Check the registry and version ownership first. | Change one of worker capacity, `maxClaimsPerTick`, `maxSuspendedChecksPerTick` or `maxOutboxFlushPerTick` at a time. Compare p95 latency, oldest age, lock waits and lease loss. Large batches hold locks longer. |
| Wide workflows are expensive | Reuse one shared BlobStore for workers and pollers. Keep outputs small, pass references to large files and use spill for large step results or job bodies. Batch annotations. | Count bytes and statements as stages grow. Context still includes earlier completed outputs. Bulk reads reduce trips while total bytes can grow quadratically across a long sequential run. |
| Progress or console reads dominate | Use `getRunStatus` for polling, request progress details only when needed, and page by cursor. Use aggregate AI stats or tenant cost for totals. | Check deep pages, timestamp ties, sparse filters and the size of prompts, logs and outputs. Historical counts and unfiltered version reports grow with retention. |
| History grows | Schedule bounded `engine.prune` and `run.purge` policies separately. Preserve the replay, deduplication and delivery windows. Prune eligible published events **before** deleting their terminal parent runs. | Age purge leaves outbox and AI data behind. Targeted erasure checks active writers and reports incomplete phases. Retry incomplete requests. A parent-row limit does not cap its children or blob I/O. |

## Measure a change

Capture statement shapes and counts per command without logging payloads. Use PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` on a disposable copy and SQLite `EXPLAIN QUERY PLAN` on a representative file. ANALYZE executes the statement. Keep mutations off production. Compare the same page and parameters before and after the change. Look for large loop counts, filtered rows, temporary sorts, full history scans and reads proportional to retained rows. Recheck after ANALYZE and after a shift from active to terminal work. Use end-to-end timings as well, including connection checkout and network latency.

## Custom adapters

Use the built-in adapters as a baseline. If a custom store spends most of its time waiting for the database, measure which of these optional methods will reduce trips.

| Workload | Method | What to check |
| --- | --- | --- |
| Claiming a backlog | `claimPendingRuns` | Apply the host’s served definitions before the limit. Keep priority order and avoid double claims across workers. |
| Starting parallel stages | `insertPendingStages` | Return the IDs actually inserted. The engine reconciles conflicts separately. |
| Loading earlier outputs | `getCompletedStageOutputs` and `BlobStore.getMany` | Fetch only stage IDs and outputs, then resolve blob keys in bounded batches. Return a map by exact key. |
| Polling durable waits | `StepLedger.listPendingWaits` | Read the pending waits without loading completed results. |
| Inspecting jobs | `JobReadOptions` | Apply the requested ID and status filters. Skip payload reads and spill resolution when `includePayload` is false. |

Keep tenant scope and transaction visibility identical to the single-item methods. Run the conformance suites exported by `@bratsos/workflow-engine/testing` and compare query counts on the same workflows.
