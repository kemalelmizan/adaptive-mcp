---
"@adaptivemcp/routing": patch
---

Recommend the cheapest model that exists, and no advice when there are no models.

`Router.selectModel` filtered the catalog to `costWeight <= 1` for fast tools, so a catalog whose
cheapest model sits above baseline matched nothing and routing emitted **no** model recommendation
at all — silently. It now falls back to the full catalog sorted by the same key.

`Router.routeByPosition` returned one entry per node even with an empty `models` list, and both
picks were `undefined`: `recommendedModel` was `undefined` despite the declared type. It now
returns an empty array when there is nothing to recommend.
