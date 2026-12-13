---
"@adaptivemcp/graph-analysis": patch
---

`IncrementalGraphAnalyzer.invalidate(id)` also drops the workflow cache entry for the session's workflow. Nodes added to a session change its workflow too, and the workflow cache holds a pre-write snapshot keyed by the workflow id, so invalidating only the session left `getWorkflowStats` stale for the rest of the cache TTL — the exact "invalidate after the write" the class documents. The workflow is resolved from the store in the same call (one query on a write, not on a read), so the next workflow read re-queries.
