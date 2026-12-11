---
"@adaptivemcp/graph-analysis": patch
---

`getWorkflowForecast` measures a run the same way on both sides: the historical duration baseline sums every node (as the elapsed total does) instead of only the root node, and once a session covers the expected node count the forecast reports what it measured rather than the larger historical average — a finished 200 ms / $0.02 run was projected at the 1500 ms / $0.15 average. The historical value is now only a stand-in for a session that has measured nothing yet.
