---
"@adaptivemcp/extension": patch
"@adaptivemcp/graph-analysis": patch
---

`success_rate`/`successRate` counts a session as a success only when every node completed. A run still in progress (`started`) or one the host cancelled was previously counted as a success as long as no node had failed, so an unfinished workflow inflated both the workflow-graph document and `GraphAnalyzer.getWorkflowStats`.
