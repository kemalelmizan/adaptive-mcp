---
"@adaptivemcp/spec": patch
"@adaptivemcp/memory": patch
---

`ToolStats.avgDurationMs` is the mean over observations that actually carry a duration, not over every invocation: an untimed server-side report no longer dilutes the learned latency (two 1000 ms calls plus one untimed report used to learn 666 ms). The new optional `durationCount` records the divisor, and a legacy record without it keeps its written average continuous.
