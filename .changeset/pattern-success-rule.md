---
"@adaptivemcp/graph-analysis": patch
---

`detectCommonPatterns` counts a pattern's session as a success only when every node completed. It still used the old "no failed node" rule, so an in-progress or cancelled run counted as a success in `common_patterns[].success_rate` (and in the `workflow_common_pattern` insight the evaluator derives from it) even after `getWorkflowStats` and the workflow-graph document were corrected.
