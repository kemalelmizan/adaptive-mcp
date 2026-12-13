---
"@adaptivemcp/routing": patch
---

`Router.routeTool` checks the cost budgets before the `minInvocations` floor. The floor exists so the model heuristics only advise from enough observations, but the budget guard sat behind it too: three $1.00 calls against a $1.00 `perToolLimit` produced no warning until the tenth call, so exactly the low-volume expensive tools went unguarded. Budget recommendations are now written for any tool with spend; the `model` recommendation still needs the samples.
