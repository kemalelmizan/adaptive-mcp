---
"@adaptivemcp/extension": patch
---

`ExtensionController.aggregateViews` de-duplicates records with the same composite key the metric cells use (`toolMetricKey`), instead of a hand-built `${tool}::${server}`: tool `a` on server `b::c` and tool `a::b` on server `c` both spelled `a::b::c`, so one record was silently dropped from the aggregated view.
