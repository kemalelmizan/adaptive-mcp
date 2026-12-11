---
"@adaptivemcp/mcp-binary": patch
---

Render positional arguments in schema order, and refuse a gap instead of compacting the list: omitting an earlier optional positional used to shift the next value into its slot and run the binary with the wrong argument.
