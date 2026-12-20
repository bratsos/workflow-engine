---
"@bratsos/workflow-engine": patch
---

`InMemoryJobQueue.defer` returns `"superseded"` when a worker presents a fence for a deleted job. An unfenced call for a missing job still throws.
