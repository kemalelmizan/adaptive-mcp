---
"@adaptivemcp/extension": patch
---

The derived view's `insights` entries carry `observedAt` and `sampleSize` (when the record has one). The projection kept only `value`/`confidence`/`source`, so a client reading the published resource could see a duration average but not that it came from seven observations — the divisor problem `stats.duration_count` already solves for stats. Additive: an insight written before `sampleSize` existed omits the field rather than inventing a count.
