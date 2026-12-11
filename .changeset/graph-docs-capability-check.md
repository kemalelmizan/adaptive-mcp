---
"@adaptivemcp/extension": patch
---

Every execution-graph document (JSON/YAML, Mermaid, DOT, insights) now needs only `getNodesBySession`. The capability check also required `getRootNodes`, which none of them calls (roots come from `parentId`), so a store that could answer the query returned an empty insights document and the "graph tracking not enabled" placeholders.
