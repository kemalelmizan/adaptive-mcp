---
"@adaptivemcp/middleware": patch
---

`MiddlewareChain` hands each hook the context of the _active call_: `beforeCall`, `afterCall` and `onError` now build `ctx` from the call they receive, not from the constructor's `toolName`/`serverName`. `AdaptiveRuntime`, `ThinClient` and the OpenCode plugin each build one chain with `toolName: ""` and reuse it, so `ctx.toolName` was always empty even though the contract says it mirrors the active call — a middleware keying on it saw the wrong tool. The call is passed rather than stored, so concurrent calls cannot race on the field; `init` and `contributeView` (no active call) keep the constructor pair.
