-- Supports bounded job claims with workflow maxConcurrent limits.
-- Run outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "job_queue_status_workflow_priority_idx"
  ON "job_queue" ("status", (COALESCE(':' || COALESCE("workflowId", payload ->> '_workflowId'), '')), "priority" DESC, "createdAt");
