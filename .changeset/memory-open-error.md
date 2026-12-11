---
"@adaptivemcp/memory": patch
---

Name the file when the store cannot be opened.

`node:sqlite` reports "unable to open database file" or "file is not a database" and stops
there, so a host opening a store at startup could not tell which path failed — and the second
error only surfaced at the first statement, not at `open`. The constructor now wraps the open,
the pragmas and the migrations, and the error says which path it was with the original reason
as its cause.
