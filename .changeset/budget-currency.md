---
"@adaptivemcp/routing": patch
"@adaptivemcp/extension": patch
---

`BudgetPolicy` takes the unit its limits are in (`currency`, e.g. `"EUR"`), and the budget recommendation carries it. The derived view used to hard-code `currency: "USD"`, so a host budgeting in another unit had its published budget labelled as dollars. A policy that does not declare a currency emits none, and a payload written before this keeps the historical `"USD"`, so existing documents are unchanged.
