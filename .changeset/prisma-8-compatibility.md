---
"@bratsos/workflow-engine": patch
---

Support Prisma 8.0.1 and the SQLite Early Access runtime alongside the pinned release candidates. `fromPrisma8` recognizes both SQLite namespace formats, keeps transaction work on the caller's connection and batches large SQLite inserts to stay within the transaction deadline. Run `node node_modules/@bratsos/workflow-engine/prisma/render-contract.mjs postgres` or use `sqlite` to print a contract with native descending indexes for the new CLI.

This is rolling-safe. The engine tables, column types and index definitions are unchanged.
