---
"@adaptivemcp/evaluation": patch
---

`evaluateWorkflow`'s `workflow_duration_ms` insight is the sum of the run's nodes, not the root's duration. The root is often an orchestrator with no duration of its own, so a 750 ms run reported `0` — the rule already used by the workflow stats, the workflow document, the pattern stats and the forecast had not reached this pass.
