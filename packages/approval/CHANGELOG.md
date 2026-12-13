# @adaptivemcp/approval

## 0.2.11

### Patch Changes

- 8572fa1: A server-qualified deny pattern applies to the record's server even when the caller omits it.

  `gate()` built the qualified name from the argument only. The documented `gate("deploy_service")` form therefore resolved a record on `flaky-server` and then tested `flaky-server/*` against the bare name — allowing the very tool the policy names:

  ```
  gate('search', 'flaky-server') : deny
  gate('search')  (README form)  : allow   // record was search@flaky-server
  ```

  The gate now uses the resolved record's server for the qualified name (and for the recommendation it writes), so a deny policy fails closed in both call forms. Passing the server explicitly still wins.

## 0.2.10

### Patch Changes

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0

## 0.2.9

### Patch Changes

- 30cde77: Honour server-qualified `denyTools` patterns.

  The policy docstring documents `denyTools: ["flaky-server/*"]`, but the gate matched patterns
  against the bare tool name only, so a qualified pattern matched **nothing**: `search` on
  `flaky-server` was allowed while the policy said it was denied. Patterns are now tested against
  both the bare name and `server/tool` when a server is known; bare patterns behave as before.

## 0.2.8

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1

## 0.2.7

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0

## 0.2.6

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0

## 0.2.5

### Patch Changes

- 580d8c2: Internal dependencies now use caret ranges (`workspace:^`) instead of exact pins.

  pnpm rewrote `workspace:*` to an exact version on publish, so a consumer mixing
  `@adaptivemcp/*` packages from different releases could end up with two copies of
  the same package (duplicate state, `instanceof` mismatches, no dedupe). The
  ranges are now compatible (`^x.y.z`), so a resolver picks one copy.

- 06c094a: Drop dependencies that were declared but never imported.

  `@adaptivemcp/evaluation` declared six internal dependencies
  (approval, extension, orchestration, routing, telemetry, thin-client) that only
  its cross-package conformance _test_ imports, so installing it pulled ten
  transitive `@adaptivemcp/*` packages instead of three. They move to
  `devDependencies`. Five packages declared `@adaptivemcp/memory` but only import it from
  tests (their source takes the `Store` interface from `spec`) — it moves to
  `devDependencies`. `@adaptivemcp/opencode-plugin` drops three and
  `@adaptivemcp/mcp-binary` one. Fewer packages installed, and a declared
  graph that matches the real one.

- Updated dependencies [e897d0e]
  - @adaptivemcp/spec@0.5.0

## 0.2.4

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [8503992]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0
  - @adaptivemcp/memory@0.4.0

## 0.2.3

### Patch Changes

- Updated dependencies [90e5e71]
- Updated dependencies [9df0b31]
- Updated dependencies [381a6a5]
  - @adaptivemcp/memory@0.3.0
  - @adaptivemcp/spec@0.3.0

## 0.2.2

### Patch Changes

- Updated dependencies [00b51e6]
  - @adaptivemcp/spec@0.2.1
  - @adaptivemcp/memory@0.2.5

## 0.2.1

### Patch Changes

- 67875dd: docs: mark routing/orchestration/approval/thin-client as published

  These four packages are already on npm; their READMEs still carried the
  stale "private / not yet published" status line. Updated the status and added
  usage examples. No API change.

## 0.2.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [72b57ab]
  - @adaptivemcp/spec@0.2.0
  - @adaptivemcp/memory@0.2.4

## 0.0.4

### Patch Changes

- 507cfad: update ssot to store
- Updated dependencies [507cfad]
  - @adaptivemcp/memory@0.2.3
  - @adaptivemcp/spec@0.1.3

## 0.0.3

### Patch Changes

- 2b4898f: update license
- Updated dependencies [2b4898f]
  - @adaptivemcp/memory@0.2.2
  - @adaptivemcp/spec@0.1.2

## 0.0.2

### Patch Changes

- Updated dependencies [fcb25d7]
  - @adaptivemcp/spec@0.1.1
  - @adaptivemcp/memory@0.2.1

## 0.0.1

### Patch Changes

- Updated dependencies [f750daf]
  - @adaptivemcp/spec@0.1.0
  - @adaptivemcp/memory@0.2.0
