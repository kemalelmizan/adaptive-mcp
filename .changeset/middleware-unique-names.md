---
"@adaptivemcp/middleware": patch
---

`MiddlewareChain.use()` rejects a duplicate middleware name.

`contributeView()` collects fragments into a map keyed by `name`, so a second middleware with the same name silently replaced the first's fragment:

```
names(): ["headroom","headroom"]
view   : {"headroom":{"hash":"second-hash",...}}   // first-hash lost
```

`HeadroomMiddleware` hard-codes `name = "headroom"`, so registering two compressors (one per server, say) was an easy way to lose a result with no error anywhere. `use()` now throws `Duplicate middleware name "…"` and leaves the chain unchanged; the same name on two different chains is still fine, since the map is per chain. Registering the same instance twice is rejected too — it used to run that middleware's hooks twice.
