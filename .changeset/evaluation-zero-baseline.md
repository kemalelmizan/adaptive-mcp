---
"@adaptivemcp/evaluation": patch
---

Do not compute a drift ratio against a zero baseline.

`avg_duration_ms_baseline` can be 0 (a sub-millisecond tool) and `avg_cost_per_invocation` can be 0 in an older record, and dividing by either produced `Infinity` — which a JSON column stores as `null`. The result was a `latency_regression` or `cost_drift` insight that claimed a drift but could not say how much. Both ratios are now computed only against a positive baseline; `avg_duration_ms` still reports the current average, so the change stays visible.
