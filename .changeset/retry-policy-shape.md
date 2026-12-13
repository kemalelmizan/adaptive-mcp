---
"@adaptivemcp/thin-client": patch
---

A `workflow` recommendation's `retry` object is validated before it decides how many times a tool runs, and one attempt is the floor. A row without a usable `maxAttempts` made the loop compute `Math.max(1, undefined)` — NaN — so it ran **zero** attempts: the handler was never called and the call was recorded as a failure ("no attempt"), which then fed the failure rates the gate and orchestrator read. A malformed policy now falls back to the host's `defaultRetry`, and any policy below one attempt still executes once.
