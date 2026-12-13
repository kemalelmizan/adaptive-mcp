---
"@adaptivemcp/approval": patch
---

A server-qualified deny pattern applies to the record's server even when the caller omits it.

`gate()` built the qualified name from the argument only. The documented `gate("deploy_service")` form therefore resolved a record on `flaky-server` and then tested `flaky-server/*` against the bare name — allowing the very tool the policy names:

```
gate('search', 'flaky-server') : deny
gate('search')  (README form)  : allow   // record was search@flaky-server
```

The gate now uses the resolved record's server for the qualified name (and for the recommendation it writes), so a deny policy fails closed in both call forms. Passing the server explicitly still wins.
