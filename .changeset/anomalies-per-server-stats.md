---
"@adaptivemcp/graph-analysis": patch
---

`GraphAnalyzer.detectAnomalies` (and the failure-rate term of `detectBottlenecks`) looks up a node's tool record by `(toolName, serverName)` instead of tool name alone. Stats are kept per (tool, server), so two servers exposing the same tool were compared against each other: a 1000 ms node of a 100 ms tool was measured against another server's 5000 ms average (the spike was missed) and a 1500 ms node of the 5000 ms tool against the 100 ms one (a spurious 15x). A node that names no server (a legacy graph) keeps the name-only resolution.
