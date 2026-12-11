---
"@adaptivemcp/extension": patch
---

Refuse a graph `pageSize` that would silently return the wrong page.

`executionGraphResourceText` sliced `allNodes.slice(startIndex, startIndex + pageSize)` with no
validation, so `pageSize: 0` (or `NaN`) returned zero nodes and no `next_cursor` — an empty graph
the client could not continue from — and a negative size counted from the end, making the page
depend on how many nodes existed. A page size must now be a positive whole number; the etag
stays page-scoped, so a client sending page 1's etag while asking for page 2 still receives
page 2.
