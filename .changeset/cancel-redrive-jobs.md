---
"@bratsos/workflow-engine": patch
---

A delayed cancellation can no longer cancel jobs enqueued by a redrive. Custom job transports must apply the optional `jobIds` filter in the `cancelByRun` write and assign fresh IDs to replacement jobs.
