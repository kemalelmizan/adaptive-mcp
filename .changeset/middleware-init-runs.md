---
"@adaptivemcp/middleware": patch
---

`Middleware.init` now runs. It is part of the documented lifecycle, but nothing called it: `initAll()` had no caller in any host, and the hooks did not run it either, so a middleware that loaded an allowlist (or any setup) in `init` ran with no state — a `beforeCall` that depended on it threw `not initialized`. The chain now initializes lazily and once, before the first `beforeCall`/`afterCall`/`onError`, serialized so concurrent first calls cannot overlap a setup, and incrementally so a middleware registered later is initialized before its own first hook. A throwing `init` fails the hooks with that error instead of letting them run half set up. `contributeView` stays synchronous and may be collected before an async `init` resolves; a view-only host can `await chain.initAll()`.
