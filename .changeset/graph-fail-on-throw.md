---
"@adaptivemcp/thin-client": patch
---

A tool call that throws now fails its execution-graph node. `beforeCall` created the node and only a non-throwing result failed it, so a transport or handler exception left the node `started` forever — the session read as still in progress, and the workflow success rule could not count it either way. The failure targets the node the call owns, so a host's turn root is not failed by a child that could not start.
