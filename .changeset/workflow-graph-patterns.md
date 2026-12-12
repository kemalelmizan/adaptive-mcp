---
"@adaptivemcp/extension": patch
---

`ExtensionController`'s workflow-graph document reports `common_patterns` and `critical_path` from `GraphAnalyzer` instead of two hard-coded empty arrays. `common_patterns` lists every observed pattern (frequency, average run duration, success rate); `critical_path` lists the tools that appear on a run's slowest path with the share of runs that contain them and their average node duration. A store without the workflow/session reads still gets the previous empty document instead of an analyzer error.
