---
"@adaptivemcp/evaluation": patch
---

`tool_cooccurrence` is withdrawn for a tool that no longer qualifies.

`evaluateCooccurrence` recomputes from the sessions that still exist, but it only ever added insights. Retention prunes execution nodes, so the sessions behind an insight can disappear while the record keeps publishing their partners:

```
before pruning: search,summarize      stored: tool_cooccurrence
pruned nodes  : 4
after pruning : 0 insight(s) recomputed
stored        : tool_cooccurrence
  value still : [{"tool":"summarize","sessions":2,"support":1}]
```

The pass now clears `tool_cooccurrence` on every tool record that did not emit one this time, so a pruned pair stops advertising a relationship nothing observes any more, while a pair that survived keeps its insight.
