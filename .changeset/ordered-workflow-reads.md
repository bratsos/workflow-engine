---
"@bratsos/workflow-engine": minor
"@bratsos/workflow-engine-console": minor
"@bratsos/workflow-engine-host-node": patch
---

Batch pending run claims, stage creation, job replacement, workflow context and spill reads, erasure checks and event sequence lookups. Reduce polling payloads, aggregate AI accounting in SQL and improve ordered console reads. SQLite workers can reach served jobs beyond a page of unserved work. Age retention now orders terminal runs with missing completion times by their last update alongside other completion times.

The new batch and projection methods are optional for custom ports. Keep transaction scope and access controls when implementing them. Age cleanup can release signal keys and clear ledgers in batches without downloading results. SQL aggregation can change the last digits of floating-point cost totals.

The additive indexes are **rolling-safe**. Existing database layouts still work. Add the four indexes from `sql/ordered-read-indexes.sql` before retiring the shorter ones, then add the terminal age index from `sql/retention-indexes.<dialect>.sql` for age retention. Review optional `sql/read-indexes.<dialect>.sql` for prefix and legacy AI searches. Use concurrent builds outside transactions on busy PostgreSQL tables and close SQLite clients for schema changes. See "Ordered read indexes" in `skills/workflow-engine/migrations/migrate-0.13-to-1.0.md` for rollout and rollback.
