---
"@adaptivemcp/extension": patch
---

The execution-graph Mermaid and DOT exports escape tool names and node ids instead of interpolating them into diagram syntax. A tool name containing `"`, `]` or a newline used to close a label early and inject a line (the probe emitted a bare `subgraph evil` line in Mermaid and broke the DOT attribute list); Mermaid labels are now quoted with `#quot;` for a quote, and DOT strings escape `\`, `"` and newlines. Node ids are likewise sanitised (Mermaid) or quoted (DOT).
