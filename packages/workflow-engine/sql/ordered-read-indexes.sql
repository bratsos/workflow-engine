-- Existing PostgreSQL and SQLite databases only. New schemas already have
-- these indexes. Reconcile names first (some SQLite generators add hashes).
-- On busy PostgreSQL tables build each with CREATE INDEX CONCURRENTLY outside
-- a transaction. Apply SQLite migrations offline. Check definitions and plans
-- before dropping any former prefix-only index in a separate migration.
CREATE INDEX IF NOT EXISTS "workflow_stages_status_nextPollAt_idx"
  ON "workflow_stages" ("status", "nextPollAt");
CREATE INDEX IF NOT EXISTS "workflow_steps_stageRecordId_seq_idx"
  ON "workflow_steps" ("stageRecordId", "seq");
CREATE INDEX IF NOT EXISTS "workflow_logs_workflowRunId_createdAt_id_idx"
  ON "workflow_logs" ("workflowRunId", "createdAt", "id");
CREATE INDEX IF NOT EXISTS "workflow_annotations_workflowRunId_createdAt_id_idx"
  ON "workflow_annotations" ("workflowRunId", "createdAt", "id");
