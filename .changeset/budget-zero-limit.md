---
"@adaptivemcp/routing": patch
---

A zero budget no longer marks every unspent tool as over budget, and a negative limit is ignored.

The guard was `spent >= limit * 0.8`. With `perToolLimit: 0` that is `0 >= 0`, so every tool — including one that had never run — was published as over budget:

```
zero limit, no spend : [{"payload":{"perToolLimit":0,"spent":0,"status":"over_budget"},"rationale":"Tool has spent 0.00 (limit 0). Consider throttling."}]
negative limit       : [{"payload":{"perToolLimit":-1,"spent":0,"status":"over_budget"},"rationale":"Tool has spent 0.00 (limit -1). Consider throttling."}]
```

A zero limit now means "no spend": it warns on the first cent spent, and only then. A negative limit is not a budget and is ignored for both the per-tool and the per-server check. A server with no spend under a zero server limit is likewise not warned.
