---
"@adaptivemcp/routing": patch
---

`perServerLimit` is enforced: `routeTool` now emits a `routing` recommendation when a server's tools together reach 80% of the configured budget (`over_budget` at 100%), instead of ignoring the option. A tool with no server name is not part of a server budget.
