---
"@adaptivemcp/extension": patch
---

The execution-graph Mermaid and DOT exports style a `cancelled` node as cancelled (grey, `classDef cancelled`) instead of `running`: only `failed` and `completed` were distinguished, so a run finished by decision was drawn in the same yellow as one still in flight.
