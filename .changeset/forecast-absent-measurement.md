---
"@adaptivemcp/graph-analysis": patch
---

`GraphAnalyzer.getWorkflowForecast` no longer treats an absent observation as a measured zero. A partial session whose recorded nodes carried no duration/cost yet extrapolated `0 / progress` and forecast a 0 ms / $0 run instead of the historical baseline, and a session with no nodes blended its (nonexistent) 0% failure ratio into the historical rate — halving a workflow that failed every previous run to 50%.
