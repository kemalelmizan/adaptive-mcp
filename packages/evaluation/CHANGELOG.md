# @adaptivemcp/evaluation

## 0.4.11

### Patch Changes

- e176324: `tool_cooccurrence` is withdrawn for a tool that no longer qualifies.

  `evaluateCooccurrence` recomputes from the sessions that still exist, but it only ever added insights. Retention prunes execution nodes, so the sessions behind an insight can disappear while the record keeps publishing their partners:

  ```
  before pruning: search,summarize      stored: tool_cooccurrence
  pruned nodes  : 4
  after pruning : 0 insight(s) recomputed
  stored        : tool_cooccurrence
    value still : [{"tool":"summarize","sessions":2,"support":1}]
  ```

  The pass now clears `tool_cooccurrence` on every tool record that did not emit one this time, so a pruned pair stops advertising a relationship nothing observes any more, while a pair that survived keeps its insight.

## 0.4.10

### Patch Changes

- 18f5ce2: Workflow-level verdicts are withdrawn when the session just evaluated no longer shows them.

  `evaluateWorkflow` wrote `workflow_failure_rate`, `critical_path_bottleneck`, `workflow_fan_out` and `repetition_detected` only while the condition held, and never removed them. The keys belong to the workflow record, so a healthy session afterwards updated `workflow_duration_ms` and `workflow_cost` while the old verdicts stayed:

  ```
  session 1: critical_path_bottleneck,repetition_detected,workflow_failure_rate,workflow_fan_out,...
  session 2: critical_path_bottleneck,repetition_detected,workflow_failure_rate,workflow_fan_out,...
    duration now: 10 ms   failure rate still: 0.142857…   bottleneck still: "tool_a"
  ```

  This is the workflow-level version of the tool-record fix: the four keys are cleared before the insights the session asserts are written, so a workflow that recovers stops claiming the failure, the 1.5 s bottleneck and the repetition it no longer has. `workflow_duration_ms` and `workflow_cost` remain measurements and are overwritten, so the last session evaluated decides the verdicts.

## 0.4.9

### Patch Changes

- 52201fa: A threshold verdict is withdrawn when it no longer holds, and its baseline is held while it stands.

  Insights are a last-value-per-key map, so `cost_drift`, `latency_regression`, `observed_failure_rate` and `context_cost_high` — written only while their condition held — outlived it: a tool that recovered kept publishing `latency_regression: +200%` with `currentAvg: 300` while its average was back at 233 and falling, and the view carried the stale verdict indefinitely. Each evaluation now withdraws the verdicts it did not re-assert, and the baseline is not rebased while a drift is active, so a sustained drift stays reported instead of being absorbed by the next baseline update.

  `Store` gains `clearInsight(toolName, key, serverName?)` for this; `MemoryStore` implements it as a no-op when the key is absent, so an evaluation that withdraws nothing does not touch `updatedAt`. The baseline is still the lifetime mean compared against the current lifetime mean: that catches a step change, not a slow ramp (documented in the evaluation README, with `computeMetricDrift` for recent-versus-lifetime windows).

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0
  - @adaptivemcp/memory@0.7.5
  - @adaptivemcp/graph-analysis@0.2.15

## 0.4.8

### Patch Changes

- aeba368: `evaluateWorkflow`'s `workflow_duration_ms` insight is the sum of the run's nodes, not the root's duration. The root is often an orchestrator with no duration of its own, so a 750 ms run reported `0` — the rule already used by the workflow stats, the workflow document, the pattern stats and the forecast had not reached this pass.

## 0.4.7

### Patch Changes

- ee79965: The `avg_duration_ms`, `avg_duration_ms_baseline` and `latency_regression` insights report the observations that actually carried a duration (`durationCount`) as their `sampleSize` and confidence input, not every invocation: 20 untimed server reports beside 2 measured calls no longer make a 2-measurement average look like it came from 22. A legacy record without `durationCount` keeps counting invocations.

## 0.4.6

### Patch Changes

- 936c833: Guard the critical-path walk against a cycle.

  `GraphAnalyzer.getCriticalPath` and `Evaluator`'s own copy walked `childrenIds` recursively
  with no path guard. A cycle never reaches a leaf, so the walk recursed until
  `RangeError: Maximum call stack size exceeded` — from a library call, on data a hand-written
  node or a store edited outside the runtime can produce. Both walks now skip a child already on
  their path and treat a node whose every child was skipped as the end of the path, so a cycle is
  walked once and a path is still reported.

- Updated dependencies [936c833]
  - @adaptivemcp/graph-analysis@0.2.6

## 0.4.5

### Patch Changes

- 3609d9c: Do not compute a drift ratio against a zero baseline.

  `avg_duration_ms_baseline` can be 0 (a sub-millisecond tool) and `avg_cost_per_invocation` can be 0 in an older record, and dividing by either produced `Infinity` — which a JSON column stores as `null`. The result was a `latency_regression` or `cost_drift` insight that claimed a drift but could not say how much. Both ratios are now computed only against a positive baseline; `avg_duration_ms` still reports the current average, so the change stays visible.

## 0.4.4

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1
  - @adaptivemcp/graph-analysis@0.2.5
  - @adaptivemcp/memory@0.7.1

## 0.4.3

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0
  - @adaptivemcp/memory@0.7.0
  - @adaptivemcp/graph-analysis@0.2.4

## 0.4.2

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0
  - @adaptivemcp/memory@0.6.0
  - @adaptivemcp/graph-analysis@0.2.3

## 0.4.1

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

- Updated dependencies [580d8c2]
- Updated dependencies [e897d0e]
  - @adaptivemcp/graph-analysis@0.2.2
  - @adaptivemcp/memory@0.5.0
  - @adaptivemcp/spec@0.5.0

## 0.4.0

### Minor Changes

- 46edecd: Phase 6g/6h/6j exercised, plus metadata guardrails.

  - **evaluation:** `Evaluator.evaluateCooccurrence()` — session-scoped
    `tool_cooccurrence` insight (most frequent partners + support), run as part of
    `evaluateAllWorkflows()`. New pure `computeMetricDrift()` — recent-vs-lifetime
    drift from metric cells.
  - **memory/spec:** `Store.getSessionIds?()` + `MemoryStore` implementation; metric
    cardinality cap (`metricCardinality.maxModelsPerTool`, default 8) folds new
    models into an `other` bucket.
  - **extension:** `aggregateViews()` also merges metric cells.
  - **thin-client:** `OAuthMiddleware.handleCallback` now validates the CSRF `state`
    (single-use, server-bound, TTL); `afterCall` refreshes on 401 without the bogus
    retry throw. Adds an OAuth test suite.

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [5334879]
- Updated dependencies [b3a91fc]
- Updated dependencies [8503992]
- Updated dependencies [771d1ec]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0
  - @adaptivemcp/memory@0.4.0
  - @adaptivemcp/routing@0.4.0
  - @adaptivemcp/thin-client@0.4.0
  - @adaptivemcp/extension@0.5.0
  - @adaptivemcp/approval@0.2.4
  - @adaptivemcp/graph-analysis@0.2.1
  - @adaptivemcp/orchestration@0.2.4
  - @adaptivemcp/telemetry@0.1.7

## 0.3.0

### Minor Changes

- 90e5e71: Phase 10 advanced graph intelligence:

  - `@adaptivemcp/graph-analysis`: `getCausalCascade` (ancestor-based root-cause vs. symptom ordering), `getWorkflowForecast` (historical-baseline duration/cost/failure-probability projection for an in-progress session), and `detectAntiPatterns` (`sequential_bottleneck` and `diamond_dependency` detectors). Also fixes a bug in `detectCommonPatterns` that always attributed duration/success data to the first session in a workflow regardless of which pattern was being counted.
  - `@adaptivemcp/memory`: new `MemoryStore.getWorkflowIds()`, and `Store.getWorkflowIds?()` on the shared interface.
  - `@adaptivemcp/evaluation`: `Evaluator.evaluateAllWorkflows()` was a stub that always returned `[]` — it now enumerates workflows and their sessions, evaluates each, and persists a cross-session `workflow_common_pattern` insight via `GraphAnalyzer.getWorkflowStats`.
  - `@adaptivemcp/routing`: new `Router.routeByPosition(sessionId, analyzer)`, a pure (non-persisting) method that recommends the lowest-latency model for critical-path nodes and the cheapest for leaves in a specific session. Adds `@adaptivemcp/graph-analysis` as a dependency.

### Patch Changes

- b82a6e7: Wire `Evaluator.detectRepetition()` into `evaluateWorkflow()` so the
  `repetition_detected` insight is actually emitted. The detection logic existed
  but had no callers (dead code), so the insight never reached the store; it is now
  produced for repeated 2–4 tool subsequences in a session's execution graph and
  attributed to the workflow id (previously the constant string `"workflow"`).
- Updated dependencies [90e5e71]
- Updated dependencies [9df0b31]
- Updated dependencies [3d0b586]
- Updated dependencies [381a6a5]
- Updated dependencies [2391b13]
  - @adaptivemcp/graph-analysis@0.2.0
  - @adaptivemcp/memory@0.3.0
  - @adaptivemcp/routing@0.3.0
  - @adaptivemcp/spec@0.3.0
  - @adaptivemcp/extension@0.4.0
  - @adaptivemcp/thin-client@0.3.0
  - @adaptivemcp/approval@0.2.3
  - @adaptivemcp/orchestration@0.2.3
  - @adaptivemcp/telemetry@0.1.6

## 0.2.5

### Patch Changes

- Updated dependencies [00b51e6]
  - @adaptivemcp/spec@0.2.1
  - @adaptivemcp/memory@0.2.5

## 0.2.4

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

## 0.2.3

### Patch Changes

- 507cfad: update ssot to store
- Updated dependencies [507cfad]
  - @adaptivemcp/memory@0.2.3
  - @adaptivemcp/spec@0.1.3

## 0.2.2

### Patch Changes

- 2b4898f: update license
- Updated dependencies [2b4898f]
  - @adaptivemcp/memory@0.2.2
  - @adaptivemcp/spec@0.1.2

## 0.2.1

### Patch Changes

- fcb25d7: Add per-package README files and include them in the published npm tarballs
  (previously the `files` allowlist shipped only `dist`, so package pages on npm
  showed "This package does not have a README"). Each published package now ships
  usage examples, API tables, and its relationship to the MCP extension surface.
- Updated dependencies [fcb25d7]
  - @adaptivemcp/spec@0.1.1
  - @adaptivemcp/memory@0.2.1

## 0.2.0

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
