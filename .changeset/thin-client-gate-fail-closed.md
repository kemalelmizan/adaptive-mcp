---
"@adaptivemcp/thin-client": patch
---

Fail closed on a gate decision outside the union, and stop reporting a declined confirmation
as a tool failure.

`ThinClient.run` treated only `deny` and `require_confirmation` as stop signals: any other
value fell through and **executed** the call. The gate is a policy seam, so a JavaScript caller
or a decision read from configuration can return something the type does not describe — the
call must not run.

A declined confirmation also called the caller's recorder with `ok: false`, while `deny`
recorded nothing. The tool never ran in either case, and a recorded failure feeds the same
failure rate the gate uses for its flaky rule: a decline would make the tool look flakier and
ask for more confirmations. Neither path records now; the caller sees `executed: false` and the
decision.
