---
"@adaptivemcp/extension": patch
---

Graph documents describe only the nodes the store still has.

Retention pruning deletes an execution node without rewriting the surviving rows' `childrenIds` (documented as best-effort), so a surviving node could keep ids that no longer resolve:

```
after pruning : nodes 1 | max_fan_out 2 | parallelizable ["tool"]
graph edges   : [{"from":"a","to":"b"},{"from":"a","to":"c"}] | node ids a
```

`graphInsights` counted those dangling ids — a one-node session reported fan-out 2 — and `executionGraph` emitted edges (and per-node `children`) pointing at nodes the document does not contain. Both now filter to ids present in the store. Pagination is unchanged: edges still cover the whole graph rather than the page, because every referenced node exists.
