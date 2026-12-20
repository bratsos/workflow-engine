---
"@bratsos/workflow-engine": patch
---

`defineStageIds` and `createStageIds` now reject distinct IDs that produce the same constant. For example, `a_b` and `a-b` both produce `A_B`. The error identifies both IDs so you can rename one.
