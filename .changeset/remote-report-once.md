---
"@bratsos/workflow-engine-host-remote": minor
---

Only one concurrent report can complete a remote task. Custom `BrokerStore` implementations must implement `compareAndSet(taskId, expected, patch)` as one atomic conditional write. The supplied in-memory store implements it.
