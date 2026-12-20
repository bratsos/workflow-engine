---
"@bratsos/workflow-engine-host-remote": patch
---

When a worker reports while a poll is in flight, the poll preserves the accepted result and returns it to the caller.
