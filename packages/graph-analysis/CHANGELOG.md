# @adaptivemcp/graph-analysis

## 0.2.15

### Patch Changes

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0
  - @adaptivemcp/memory@0.7.5

## 0.2.14

### Patch Changes

- 6ea0101: `IncrementalGraphAnalyzer.invalidate(id)` also drops the workflow cache entry for the session's workflow. Nodes added to a session change its workflow too, and the workflow cache holds a pre-write snapshot keyed by the workflow id, so invalidating only the session left `getWorkflowStats` stale for the rest of the cache TTL — the exact "invalidate after the write" the class documents. The workflow is resolved from the store in the same call (one query on a write, not on a read), so the next workflow read re-queries.

## 0.2.13

### Patch Changes

- 4dd4b6f: A workflow run's duration is the sum of its nodes in `getWorkflowStats` and the workflow-graph document, the rule the pattern stats and the forecast already used. A root with no `durationMs` (the orchestrator that hands the work to children) made a 1000 ms run report 0 ms in both; a run that measured nothing at all is skipped rather than averaged in as 0.

## 0.2.12

### Patch Changes

- 5f3957f: `GraphAnalyzer.detectAnomalies` (and the failure-rate term of `detectBottlenecks`) looks up a node's tool record by `(toolName, serverName)` instead of tool name alone. Stats are kept per (tool, server), so two servers exposing the same tool were compared against each other: a 1000 ms node of a 100 ms tool was measured against another server's 5000 ms average (the spike was missed) and a 1500 ms node of the 5000 ms tool against the 100 ms one (a spurious 15x). A node that names no server (a legacy graph) keeps the name-only resolution.

## 0.2.11

### Patch Changes

- decfa2e: `GraphAnalyzer.detectCommonPatterns` measures a pattern's run duration as the sum of the run's nodes, not only the root's. A root with no `durationMs` (an orchestrator that hands the work to children) dropped the whole run from the average, so a pattern of three 1000 ms runs reported `avgDurationMs: 0`. A run that measured nothing is still skipped rather than averaged in as 0.

## 0.2.10

### Patch Changes

- 661b233: `GraphAnalyzer.getWorkflowForecast` no longer treats an absent observation as a measured zero. A partial session whose recorded nodes carried no duration/cost yet extrapolated `0 / progress` and forecast a 0 ms / $0 run instead of the historical baseline, and a session with no nodes blended its (nonexistent) 0% failure ratio into the historical rate — halving a workflow that failed every previous run to 50%.

## 0.2.9

### Patch Changes

- c0bc031: `getWorkflowForecast` measures a run the same way on both sides: the historical duration baseline sums every node (as the elapsed total does) instead of only the root node, and once a session covers the expected node count the forecast reports what it measured rather than the larger historical average — a finished 200 ms / $0.02 run was projected at the 1500 ms / $0.15 average. The historical value is now only a stand-in for a session that has measured nothing yet.

## 0.2.8

### Patch Changes

- 5e84ede: `detectCommonPatterns` counts a pattern's session as a success only when every node completed. It still used the old "no failed node" rule, so an in-progress or cancelled run counted as a success in `common_patterns[].success_rate` (and in the `workflow_common_pattern` insight the evaluator derives from it) even after `getWorkflowStats` and the workflow-graph document were corrected.

## 0.2.7

### Patch Changes

- daf8798: `success_rate`/`successRate` counts a session as a success only when every node completed. A run still in progress (`started`) or one the host cancelled was previously counted as a success as long as no node had failed, so an unfinished workflow inflated both the workflow-graph document and `GraphAnalyzer.getWorkflowStats`.

## 0.2.6

### Patch Changes

- 936c833: Guard the critical-path walk against a cycle.

  `GraphAnalyzer.getCriticalPath` and `Evaluator`'s own copy walked `childrenIds` recursively
  with no path guard. A cycle never reaches a leaf, so the walk recursed until
  `RangeError: Maximum call stack size exceeded` — from a library call, on data a hand-written
  node or a store edited outside the runtime can produce. Both walks now skip a child already on
  their path and treat a node whose every child was skipped as the end of the path, so a cycle is
  walked once and a path is still reported.

## 0.2.5

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1
  - @adaptivemcp/memory@0.7.1

## 0.2.4

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0
  - @adaptivemcp/memory@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0
  - @adaptivemcp/memory@0.6.0

## 0.2.2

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

## 0.2.1

### Patch Changes

- Updated dependencies [175358c]
- Updated dependencies [8503992]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0
  - @adaptivemcp/memory@0.4.0

## 0.2.0

### Minor Changes

- 90e5e71: Phase 10 advanced graph intelligence:

  - `@adaptivemcp/graph-analysis`: `getCausalCascade` (ancestor-based root-cause vs. symptom ordering), `getWorkflowForecast` (historical-baseline duration/cost/failure-probability projection for an in-progress session), and `detectAntiPatterns` (`sequential_bottleneck` and `diamond_dependency` detectors). Also fixes a bug in `detectCommonPatterns` that always attributed duration/success data to the first session in a workflow regardless of which pattern was being counted.
  - `@adaptivemcp/memory`: new `MemoryStore.getWorkflowIds()`, and `Store.getWorkflowIds?()` on the shared interface.
  - `@adaptivemcp/evaluation`: `Evaluator.evaluateAllWorkflows()` was a stub that always returned `[]` — it now enumerates workflows and their sessions, evaluates each, and persists a cross-session `workflow_common_pattern` insight via `GraphAnalyzer.getWorkflowStats`.
  - `@adaptivemcp/routing`: new `Router.routeByPosition(sessionId, analyzer)`, a pure (non-persisting) method that recommends the lowest-latency model for critical-path nodes and the cheapest for leaves in a specific session. Adds `@adaptivemcp/graph-analysis` as a dependency.

- 381a6a5: Phase 9 production hardening for the execution graph:

  - `@adaptivemcp/memory`: WAL journal mode + tuned PRAGMAs for file-backed stores, a versioned migration framework for `execution_nodes`, and `pruneExecutionNodes`/`retention` for TTL-based cleanup.
  - `@adaptivemcp/thin-client`: `GraphTrackingMiddleware` now uses `AsyncLocalStorage` instead of a shared array stack, fixing a concurrency bug where parallel tool calls (e.g. via `Promise.all`) could misattribute parent/child linkage, cost, and duration to the wrong node. `ThinClient.run()` now wraps each call's full lifecycle in `GraphTrackingMiddleware.runInContext` — a breaking change for direct callers of `GraphTrackingMiddleware.beforeCall`/`afterCall`/`onError` outside that wrapper.
  - `@adaptivemcp/graph-analysis`: new `IncrementalGraphAnalyzer`, an opt-in `GraphAnalyzer` subclass that caches session/workflow node reads to avoid re-querying the store on every call for long-running or repeatedly-polled workflows.
  - `@adaptivemcp/extension`: execution graph MCP resource documents now carry real content-hash ETags instead of an empty placeholder, and `executionGraphResourceText`/`workflowGraphResourceText`/`graphInsightsResourceText` accept an `ifNoneMatch` option, returning `{ notModified: true, etag }` instead of the full document when it matches — a minor breaking change to their return type (`string | NotModified` instead of `string`).

### Patch Changes

- Updated dependencies [90e5e71]
- Updated dependencies [9df0b31]
- Updated dependencies [381a6a5]
  - @adaptivemcp/memory@0.3.0
  - @adaptivemcp/spec@0.3.0
