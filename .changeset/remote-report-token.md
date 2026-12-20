---
"@bratsos/workflow-engine-host-remote": patch
---

A report from a worker whose lease was released or replaced while the report was in flight can no longer overwrite the current task. Custom stores must check the expected lease token in the conditional write.
