---
"@bratsos/workflow-engine": patch
---

A durable step checks for cancellation again after claiming or reclaiming its ledger row. If the run was cancelled while it waited, the step records the failed attempt and skips the callback.
