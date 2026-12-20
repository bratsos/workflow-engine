---
"@bratsos/workflow-engine-host-remote": patch
---

Concurrent submissions with the same task ID now return the original deadline. The broker preserves any work already assigned or reported under that ID.
