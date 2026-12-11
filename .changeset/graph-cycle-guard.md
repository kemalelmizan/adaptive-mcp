---
"@adaptivemcp/graph-analysis": patch
"@adaptivemcp/evaluation": patch
---

Guard the critical-path walk against a cycle.

`GraphAnalyzer.getCriticalPath` and `Evaluator`'s own copy walked `childrenIds` recursively
with no path guard. A cycle never reaches a leaf, so the walk recursed until
`RangeError: Maximum call stack size exceeded` — from a library call, on data a hand-written
node or a store edited outside the runtime can produce. Both walks now skip a child already on
their path and treat a node whose every child was skipped as the end of the path, so a cycle is
walked once and a path is still reported.
