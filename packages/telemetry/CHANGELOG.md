# @adaptivemcp/telemetry

## 0.1.14

### Patch Changes

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0
  - @adaptivemcp/memory@0.7.5

## 0.1.13

### Patch Changes

- e397788: `stats.lastObservedAt` is monotonic: an out-of-order (replayed) report no longer moves it backwards. `TelemetryRecorder.completeNode`/`failNode` now stamp the observation when the node finishes rather than when it started, so a completed call's freshness no longer lags by its own duration.
- Updated dependencies [e397788]
  - @adaptivemcp/memory@0.7.4

## 0.1.12

### Patch Changes

- 75368c1: Do not count a `started` event as an invocation.

  `TelemetryRecorder.start()` logs a progress marker, and both the durable store and
  `computeToolStats` counted every event: one call recorded as `start()` + `complete()` reported
  **two** invocations, halving the failure rate of a tool that failed. The start also added a
  second attempt, inflating the retry rate.

  The event log keeps `started` events (they are what a live view reads); the durable store folds
  only outcomes, and `computeToolStats` counts `completed`/`failed`/`cancelled` only.

## 0.1.11

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1
  - @adaptivemcp/memory@0.7.1

## 0.1.10

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0
  - @adaptivemcp/memory@0.7.0

## 0.1.9

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0
  - @adaptivemcp/memory@0.6.0

## 0.1.8

### Patch Changes

- 580d8c2: Internal dependencies now use caret ranges (`workspace:^`) instead of exact pins.

  pnpm rewrote `workspace:*` to an exact version on publish, so a consumer mixing
  `@adaptivemcp/*` packages from different releases could end up with two copies of
  the same package (duplicate state, `instanceof` mismatches, no dedupe). The
  ranges are now compatible (`^x.y.z`), so a resolver picks one copy.

- Updated dependencies [580d8c2]
- Updated dependencies [e897d0e]
  - @adaptivemcp/memory@0.5.0
  - @adaptivemcp/spec@0.5.0

## 0.1.7

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [8503992]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0
  - @adaptivemcp/memory@0.4.0

## 0.1.6

### Patch Changes

- Updated dependencies [90e5e71]
- Updated dependencies [9df0b31]
- Updated dependencies [381a6a5]
  - @adaptivemcp/memory@0.3.0
  - @adaptivemcp/spec@0.3.0

## 0.1.5

### Patch Changes

- Updated dependencies [00b51e6]
  - @adaptivemcp/spec@0.2.1
  - @adaptivemcp/memory@0.2.5

## 0.1.4

### Patch Changes

- 72b57ab: Decouple packages from the concrete SQLite store and ship a batteries-included runtime.

  - Add a `Store` interface to `@adaptivemcp/spec`; `MemoryStore` now implements it.
    All middleware packages depend on the interface, so the persistence backend is
    swappable without touching the learning loop.
  - Extract `AdaptiveRuntime` out of `examples` into a new `@adaptivemcp/runtime`
    package (transport-agnostic; accepts any `Store`).
  - Promote `routing`, `orchestration`, `approval`, and `thin-client` from private
    stubs to published `0.1.0` packages.
  - Unify Node version guidance to "Node 22+ (Node 26 recommended)".
  - Add a release dry-run CI gate (`.github/workflows/ci.yml`).

- Updated dependencies [72b57ab]
  - @adaptivemcp/spec@0.2.0
  - @adaptivemcp/memory@0.2.4

## 0.1.3

### Patch Changes

- 507cfad: update ssot to store
- Updated dependencies [507cfad]
  - @adaptivemcp/memory@0.2.3
  - @adaptivemcp/spec@0.1.3

## 0.1.2

### Patch Changes

- 2b4898f: update license
- Updated dependencies [2b4898f]
  - @adaptivemcp/memory@0.2.2
  - @adaptivemcp/spec@0.1.2

## 0.1.1

### Patch Changes

- fcb25d7: Add per-package README files and include them in the published npm tarballs
  (previously the `files` allowlist shipped only `dist`, so package pages on npm
  showed "This package does not have a README"). Each published package now ships
  usage examples, API tables, and its relationship to the MCP extension surface.
- Updated dependencies [fcb25d7]
  - @adaptivemcp/spec@0.1.1
  - @adaptivemcp/memory@0.2.1

## 0.1.0

### Minor Changes

- f750daf: Initial adaptive implementation: spec foundation (extension identifiers, event
  schemas, shared types), SQLite-backed memory store (SSOT), telemetry
  (recorder + memory-backed store + queries), evaluation (insight generation from
  observed stats), and the extension controller that derives the
  `tools-metadata.yaml` view from the SQLite SSOT.

### Patch Changes

- Updated dependencies [f750daf]
  - @adaptivemcp/spec@0.1.0
  - @adaptivemcp/memory@0.2.0
