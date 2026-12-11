---
"@adaptivemcp/extension": patch
---

The tools-metadata view exposes `duration_count` beside every `avg_duration_ms`, in `stats` and in each `metrics` cell: the average is over the observations that carried a duration, and without the divisor a client could not tell a 2-observation average from a 200-observation one. A legacy record with no count reports its invocation count (the divisor the old fold implied). The SEP's schema lists it.
