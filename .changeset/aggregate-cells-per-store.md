---
"@adaptivemcp/extension": patch
---

`ExtensionController.aggregateViews` takes a kept record's metric cells from the same store as that record. Cells used to be merged per label across every store after the record itself had been de-duplicated, so a duplicated (tool, server) could pair the first store's stats (1 invocation) with a discarded store's model cell (2 invocations of another model).
