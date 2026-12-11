---
"@adaptivemcp/evaluation": patch
---

The `avg_duration_ms`, `avg_duration_ms_baseline` and `latency_regression` insights report the observations that actually carried a duration (`durationCount`) as their `sampleSize` and confidence input, not every invocation: 20 untimed server reports beside 2 measured calls no longer make a 2-measurement average look like it came from 22. A legacy record without `durationCount` keeps counting invocations.
