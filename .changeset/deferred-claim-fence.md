---
"@bratsos/workflow-engine": patch
---

Deferring and reclaiming a job in the same millisecond now gives the worker a fresh acknowledgement fence. Custom queues that refund attempts must advance `startedAt` on each reclaim, even when the clock has not advanced.
