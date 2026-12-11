---
"@adaptivemcp/thin-client": patch
---

Run the chain's `onError` hook when an execution throws.

`Middleware.onError` is documented as "runs after a thrown execution error", and
`MiddlewareChain.runError` exists — but nothing called it. A transport that throws, or a
`beforeCall` that cannot refresh a token, propagated straight out of `run()` and skipped every
host hook: no metrics, no cleanup, no OAuth note. The loop now catches, runs the hooks in the
chain's reverse order, and rethrows — the hooks observe the error, they do not swallow it.
