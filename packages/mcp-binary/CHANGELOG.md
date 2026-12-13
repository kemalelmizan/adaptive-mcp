# @adaptivemcp/mcp-binary

## 0.2.4

### Patch Changes

- 74df090: A wrapped binary no longer hangs waiting for stdin, and its output is bounded. The wrapper closes the child's stdin right after spawning (it has no input parameter, so a filter-style binary used to wait for an EOF that never came and every call ended in the timeout), and it caps the collected stdout/stderr per invocation (`maxOutputChars`, default 1 MB) with a marker stating how many characters it dropped. Before, a runaway process could accumulate megabytes in memory and hand them to the MCP client unbounded.

## 0.2.3

### Patch Changes

- a6e4fb0: Render positional arguments in schema order, and refuse a gap instead of compacting the list: omitting an earlier optional positional used to shift the next value into its slot and run the binary with the wrong argument.

## 0.2.2

### Patch Changes

- Add `repository` metadata (type, url, directory) so the package can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

## 0.2.1

### Patch Changes

- cc7475e: Security: bump `@modelcontextprotocol/sdk` to `^1.32.2`, `zod` to `^4.6.6`, and update transitive overrides.

  - `@adaptivemcp/mcp-binary`: bump `@modelcontextprotocol/sdk` (`^1.30.1` → `^1.32.2`) and `zod` (`^4.0.0` → `^4.6.6`).
  - Workspace `overrides` in `pnpm-workspace.yaml` replace exact pins with patched semver floors (`hono`, `@hono/node-server`, `body-parser`, `qs`, `proxy-addr`, `express-rate-limit`, `ip-address`, `fast-uri`, `js-yaml`) so transitive advisories stay resolved without blocking future point releases.

## 0.2.0

### Minor Changes

- ecc9b70: Add `BinaryMcpServer.connect(transport)`, so the wrapper can be hosted over any
  transport instead of only stdio (`start()` is now `connect(new
StdioServerTransport())`).

  Found by turning type checking on for the test suite: the only way a test could
  drive the server over an in-memory linked pair was to reach through its private
  `server` field. The right fix was to expose the seam that was already needed —
  rather than to widen a type until the reach-around compiled.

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

## 0.1.2

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0

## 0.1.1

### Patch Changes

- 2391b13: Security: bump runtime dependency versions.

  - `@adaptivemcp/extension`: `js-yaml` `^4.1.0` → `^4.3.2` (patched release).
  - `@adaptivemcp/mcp-binary`: `@modelcontextprotocol/sdk` `^1.29.0` → `^1.30.1`.
  - Workspace `overrides` (in `pnpm-workspace.yaml`) pin patched transitives the
    MCP SDK pulls (hono, `@hono/node-server`, express → qs, ajv → fast-uri) plus
    `ip-address`, and the dev-only `js-yaml@3` tree. `pnpm audit --prod` now
    reports 0 runtime advisories.

- Updated dependencies [9df0b31]
  - @adaptivemcp/spec@0.3.0
