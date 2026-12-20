---
"@bratsos/workflow-engine-host-remote": patch
---

A heartbeat that wins a race with stale lease cleanup keeps its lease. If cleanup wins, the worker receives a cancellation response. Custom stores must compare `leasedAt` whenever it is present in the expected fields.
