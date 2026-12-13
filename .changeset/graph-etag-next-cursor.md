---
"@adaptivemcp/extension": patch
---

The execution-graph etag covers `next_cursor`.

A second, disconnected root joins the session without adding a node to page one or an edge anywhere, so the page content was unchanged while `next_cursor` appeared. The etag was hashed over nodes and edges only, so a conditional read answered `{ notModified: true }` and the client never learned there was another page:

```
page 1 next_cursor: undefined | etag: 35ec470e…
(second root added)
conditional read: {"notModified":true,"etag":"35ec470e…"}
```

`next_cursor` is now part of the hashed payload, so the page that gains a cursor is a changed document. Pages remain page-scoped: page 1's etag still does not match page 2.
