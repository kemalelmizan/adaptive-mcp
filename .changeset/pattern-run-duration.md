---
"@adaptivemcp/graph-analysis": patch
---

`GraphAnalyzer.detectCommonPatterns` measures a pattern's run duration as the sum of the run's nodes, not only the root's. A root with no `durationMs` (an orchestrator that hands the work to children) dropped the whole run from the average, so a pattern of three 1000 ms runs reported `avgDurationMs: 0`. A run that measured nothing is still skipped rather than averaged in as 0.
