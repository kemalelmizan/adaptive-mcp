---
"@adaptivemcp/memory": patch
"@adaptivemcp/telemetry": patch
---

`stats.lastObservedAt` is monotonic: an out-of-order (replayed) report no longer moves it backwards. `TelemetryRecorder.completeNode`/`failNode` now stamp the observation when the node finishes rather than when it started, so a completed call's freshness no longer lags by its own duration.
