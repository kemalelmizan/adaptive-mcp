---
"@adaptivemcp/extension": patch
---

`groupMetricCells` keys every cell by a label that now includes every dimension, not only `model`/`decodingProfile`: cells differing in another dimension (the `contextItem`/`contextKind` cells the store records today, or a dimension a host store adds) shared the label `all`, and the later cell silently replaced the earlier in the view's metrics map.
