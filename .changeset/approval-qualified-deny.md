---
"@adaptivemcp/approval": patch
---

Honour server-qualified `denyTools` patterns.

The policy docstring documents `denyTools: ["flaky-server/*"]`, but the gate matched patterns
against the bare tool name only, so a qualified pattern matched **nothing**: `search` on
`flaky-server` was allowed while the policy said it was denied. Patterns are now tested against
both the bare name and `server/tool` when a server is known; bare patterns behave as before.
