-- Optional. Choose only the read paths that justify the write and storage costs.
-- Default SQLite LIKE folds ASCII case. A BINARY key index cannot serve its
-- prefix range. Keep existing exact-key and ordering indexes.
CREATE INDEX IF NOT EXISTS "ai_calls_topic_prefix_idx"
  ON "ai_calls" ("topic" COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS "workflow_annotations_key_prefix_idx"
  ON "workflow_annotations" ("workflowRunId", "key" COLLATE NOCASE);

-- isRecorded checks metadata only on a miss in the dedicated batchId column.
-- The type test and JSON path must match the adapter's query.
CREATE INDEX IF NOT EXISTS "ai_calls_metadata_batch_idx"
  ON "ai_calls" (json_extract("metadata", '$.batchId'))
  WHERE json_type("metadata", '$.batchId') = 'text';

-- Omit this last statement when the blob store lives outside Prisma.
CREATE INDEX IF NOT EXISTS "workflow_blobs_key_prefix_idx"
  ON "workflow_blobs" ("key" COLLATE NOCASE);
