---
"@bratsos/workflow-engine": patch
---

A worker serving the pinned definition can now execute a deferred job on the same attempt. The kernel releases the idempotency key on version mismatch. The built-in persistence adapters also replace refusals cached by older builds. Custom adapters should honor `options.canReplay` in `acquireIdempotencyKey` to recover these records.
