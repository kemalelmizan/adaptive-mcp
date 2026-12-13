# @adaptivemcp/middleware

## 0.1.10

### Patch Changes

- 1fe632b: `MiddlewareChain.use()` rejects a duplicate middleware name.

  `contributeView()` collects fragments into a map keyed by `name`, so a second middleware with the same name silently replaced the first's fragment:

  ```
  names(): ["headroom","headroom"]
  view   : {"headroom":{"hash":"second-hash",...}}   // first-hash lost
  ```

  `HeadroomMiddleware` hard-codes `name = "headroom"`, so registering two compressors (one per server, say) was an easy way to lose a result with no error anywhere. `use()` now throws `Duplicate middleware name "…"` and leaves the chain unchanged; the same name on two different chains is still fine, since the map is per chain. Registering the same instance twice is rejected too — it used to run that middleware's hooks twice.

## 0.1.9

### Patch Changes

- f7197ad: `Middleware.init` now runs. It is part of the documented lifecycle, but nothing called it: `initAll()` had no caller in any host, and the hooks did not run it either, so a middleware that loaded an allowlist (or any setup) in `init` ran with no state — a `beforeCall` that depended on it threw `not initialized`. The chain now initializes lazily and once, before the first `beforeCall`/`afterCall`/`onError`, serialized so concurrent first calls cannot overlap a setup, and incrementally so a middleware registered later is initialized before its own first hook. A throwing `init` fails the hooks with that error instead of letting them run half set up. `contributeView` stays synchronous and may be collected before an async `init` resolves; a view-only host can `await chain.initAll()`.

## 0.1.8

### Patch Changes

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0

## 0.1.7

### Patch Changes

- 5a7f26a: `MiddlewareChain` hands each hook the context of the _active call_: `beforeCall`, `afterCall` and `onError` now build `ctx` from the call they receive, not from the constructor's `toolName`/`serverName`. `AdaptiveRuntime`, `ThinClient` and the OpenCode plugin each build one chain with `toolName: ""` and reuse it, so `ctx.toolName` was always empty even though the contract says it mirrors the active call — a middleware keying on it saw the wrong tool. The call is passed rather than stored, so concurrent calls cannot race on the field; `init` and `contributeView` (no active call) keep the constructor pair.

## 0.1.6

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1

## 0.1.5

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0

## 0.1.4

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0

## 0.1.3

### Patch Changes

- 580d8c2: Internal dependencies now use caret ranges (`workspace:^`) instead of exact pins.

  pnpm rewrote `workspace:*` to an exact version on publish, so a consumer mixing
  `@adaptivemcp/*` packages from different releases could end up with two copies of
  the same package (duplicate state, `instanceof` mismatches, no dedupe). The
  ranges are now compatible (`^x.y.z`), so a resolver picks one copy.

- Updated dependencies [e897d0e]
  - @adaptivemcp/spec@0.5.0

## 0.1.2

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0

## 0.1.1

### Patch Changes

- Updated dependencies [9df0b31]
  - @adaptivemcp/spec@0.3.0
