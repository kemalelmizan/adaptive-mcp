---
"@adaptivemcp/orchestration": patch
---

Never lower a configured retry policy because a tool is flaky.

`policyFor` computed `Math.min(6, default.maxAttempts + extra)`, so the 6-attempt ceiling for
the _default_ policy acted as a downgrade: a host that configured `maxAttempts: 10` received a
recommendation of 6 for any flaky tool — flakiness removed attempts instead of adding them. The
ceiling now applies to the scaling only (`Math.max(default.maxAttempts, min(6, …))`).
