---
"@adaptivemcp/extension": patch
---

`graphInsightsResourceText` (and the critical path behind it) ends a cyclic graph walk instead of recursing until `RangeError: Maximum call stack size exceeded`. A node that lists an ancestor as its child is malformed but storable, and the extension's critical-path copy lacked the `onPath` guard its `GraphAnalyzer` twin documents.
