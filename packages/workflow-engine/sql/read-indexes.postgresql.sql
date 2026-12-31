-- Optional. Choose only the read paths that justify the write and storage costs.
-- For large live tables, use CREATE INDEX CONCURRENTLY outside a transaction
-- in your migration tooling. Check EXPLAIN with representative prefixes first.
-- A database with C collation may already use its plain text indexes for LIKE.
CREATE INDEX IF NOT EXISTS "ai_calls_topic_prefix_idx"
  ON "ai_calls" ("topic" text_pattern_ops);
CREATE INDEX IF NOT EXISTS "workflow_annotations_key_prefix_idx"
  ON "workflow_annotations" ("workflowRunId", "key" text_pattern_ops);

-- isRecorded checks metadata only on a miss in the dedicated batchId column.
-- The hash index handles equality without indexing an unbounded JSON string
-- as a btree key. The type test must match the adapter's query.
CREATE INDEX IF NOT EXISTS "ai_calls_metadata_batch_idx"
  ON "ai_calls" USING hash (("metadata" ->> 'batchId'))
  WHERE jsonb_typeof("metadata" -> 'batchId') = 'string';

-- Omit this last statement when the blob store lives outside Prisma.
CREATE INDEX IF NOT EXISTS "workflow_blobs_key_prefix_idx"
  ON "workflow_blobs" ("key" text_pattern_ops);
