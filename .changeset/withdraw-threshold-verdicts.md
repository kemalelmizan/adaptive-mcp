---
"@adaptivemcp/spec": minor
"@adaptivemcp/memory": patch
"@adaptivemcp/evaluation": patch
---

A threshold verdict is withdrawn when it no longer holds, and its baseline is held while it stands.

Insights are a last-value-per-key map, so `cost_drift`, `latency_regression`, `observed_failure_rate` and `context_cost_high` — written only while their condition held — outlived it: a tool that recovered kept publishing `latency_regression: +200%` with `currentAvg: 300` while its average was back at 233 and falling, and the view carried the stale verdict indefinitely. Each evaluation now withdraws the verdicts it did not re-assert, and the baseline is not rebased while a drift is active, so a sustained drift stays reported instead of being absorbed by the next baseline update.

`Store` gains `clearInsight(toolName, key, serverName?)` for this; `MemoryStore` implements it as a no-op when the key is absent, so an evaluation that withdraws nothing does not touch `updatedAt`. The baseline is still the lifetime mean compared against the current lifetime mean: that catches a step change, not a slow ramp (documented in the evaluation README, with `computeMetricDrift` for recent-versus-lifetime windows).
