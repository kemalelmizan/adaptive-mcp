---
"@adaptivemcp/extension": patch
"@adaptivemcp/graph-analysis": patch
---

A workflow run's duration is the sum of its nodes in `getWorkflowStats` and the workflow-graph document, the rule the pattern stats and the forecast already used. A root with no `durationMs` (the orchestrator that hands the work to children) made a 1000 ms run report 0 ms in both; a run that measured nothing at all is skipped rather than averaged in as 0.
