---
"@adaptivemcp/telemetry": patch
---

Do not count a `started` event as an invocation.

`TelemetryRecorder.start()` logs a progress marker, and both the durable store and
`computeToolStats` counted every event: one call recorded as `start()` + `complete()` reported
**two** invocations, halving the failure rate of a tool that failed. The start also added a
second attempt, inflating the retry rate.

The event log keeps `started` events (they are what a live view reads); the durable store folds
only outcomes, and `computeToolStats` counts `completed`/`failed`/`cancelled` only.
