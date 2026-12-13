---
"@adaptivemcp/mcp-binary": patch
---

A wrapped binary no longer hangs waiting for stdin, and its output is bounded. The wrapper closes the child's stdin right after spawning (it has no input parameter, so a filter-style binary used to wait for an EOF that never came and every call ended in the timeout), and it caps the collected stdout/stderr per invocation (`maxOutputChars`, default 1 MB) with a marker stating how many characters it dropped. Before, a runaway process could accumulate megabytes in memory and hand them to the MCP client unbounded.
