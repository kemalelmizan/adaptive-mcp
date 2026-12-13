# @adaptivemcp/extension

## 0.5.21

### Patch Changes

- 90dc655: Graph documents describe only the nodes the store still has.

  Retention pruning deletes an execution node without rewriting the surviving rows' `childrenIds` (documented as best-effort), so a surviving node could keep ids that no longer resolve:

  ```
  after pruning : nodes 1 | max_fan_out 2 | parallelizable ["tool"]
  graph edges   : [{"from":"a","to":"b"},{"from":"a","to":"c"}] | node ids a
  ```

  `graphInsights` counted those dangling ids — a one-node session reported fan-out 2 — and `executionGraph` emitted edges (and per-node `children`) pointing at nodes the document does not contain. Both now filter to ids present in the store. Pagination is unchanged: edges still cover the whole graph rather than the page, because every referenced node exists.

## 0.5.20

### Patch Changes

- 2a50bb4: The execution-graph etag covers `next_cursor`.

  A second, disconnected root joins the session without adding a node to page one or an edge anywhere, so the page content was unchanged while `next_cursor` appeared. The etag was hashed over nodes and edges only, so a conditional read answered `{ notModified: true }` and the client never learned there was another page:

  ```
  page 1 next_cursor: undefined | etag: 35ec470e…
  (second root added)
  conditional read: {"notModified":true,"etag":"35ec470e…"}
  ```

  `next_cursor` is now part of the hashed payload, so the page that gains a cursor is a changed document. Pages remain page-scoped: page 1's etag still does not match page 2.

## 0.5.19

### Patch Changes

- Updated dependencies [52201fa]
  - @adaptivemcp/spec@0.8.0
  - @adaptivemcp/graph-analysis@0.2.15

## 0.5.18

### Patch Changes

- d67149c: `BudgetPolicy` takes the unit its limits are in (`currency`, e.g. `"EUR"`), and the budget recommendation carries it. The derived view used to hard-code `currency: "USD"`, so a host budgeting in another unit had its published budget labelled as dollars. A policy that does not declare a currency emits none, and a payload written before this keeps the historical `"USD"`, so existing documents are unchanged.

## 0.5.17

### Patch Changes

- cbae62d: The derived view's `insights` entries carry `observedAt` and `sampleSize` (when the record has one). The projection kept only `value`/`confidence`/`source`, so a client reading the published resource could see a duration average but not that it came from seven observations — the divisor problem `stats.duration_count` already solves for stats. Additive: an insight written before `sampleSize` existed omits the field rather than inventing a count.

## 0.5.16

### Patch Changes

- 4dd4b6f: A workflow run's duration is the sum of its nodes in `getWorkflowStats` and the workflow-graph document, the rule the pattern stats and the forecast already used. A root with no `durationMs` (the orchestrator that hands the work to children) made a 1000 ms run report 0 ms in both; a run that measured nothing at all is skipped rather than averaged in as 0.
- Updated dependencies [4dd4b6f]
  - @adaptivemcp/graph-analysis@0.2.13

## 0.5.15

### Patch Changes

- d9ac6d0: `ExtensionController`'s workflow-graph document reports `common_patterns` and `critical_path` from `GraphAnalyzer` instead of two hard-coded empty arrays. `common_patterns` lists every observed pattern (frequency, average run duration, success rate); `critical_path` lists the tools that appear on a run's slowest path with the share of runs that contain them and their average node duration. A store without the workflow/session reads still gets the previous empty document instead of an analyzer error.

## 0.5.14

### Patch Changes

- a0e1523: Every execution-graph document (JSON/YAML, Mermaid, DOT, insights) now needs only `getNodesBySession`. The capability check also required `getRootNodes`, which none of them calls (roots come from `parentId`), so a store that could answer the query returned an empty insights document and the "graph tracking not enabled" placeholders.

## 0.5.13

### Patch Changes

- 96839f9: The execution-graph Mermaid and DOT exports style a `cancelled` node as cancelled (grey, `classDef cancelled`) instead of `running`: only `failed` and `completed` were distinguished, so a run finished by decision was drawn in the same yellow as one still in flight.

## 0.5.12

### Patch Changes

- d6f42ba: `groupMetricCells` keys every cell by a label that now includes every dimension, not only `model`/`decodingProfile`: cells differing in another dimension (the `contextItem`/`contextKind` cells the store records today, or a dimension a host store adds) shared the label `all`, and the later cell silently replaced the earlier in the view's metrics map.

## 0.5.11

### Patch Changes

- 247e82f: `ExtensionController.aggregateViews` takes a kept record's metric cells from the same store as that record. Cells used to be merged per label across every store after the record itself had been de-duplicated, so a duplicated (tool, server) could pair the first store's stats (1 invocation) with a discarded store's model cell (2 invocations of another model).

## 0.5.10

### Patch Changes

- ce395a0: `ExtensionController.aggregateViews` de-duplicates records with the same composite key the metric cells use (`toolMetricKey`), instead of a hand-built `${tool}::${server}`: tool `a` on server `b::c` and tool `a::b` on server `c` both spelled `a::b::c`, so one record was silently dropped from the aggregated view.

## 0.5.9

### Patch Changes

- 404a840: The tools-metadata view exposes `duration_count` beside every `avg_duration_ms`, in `stats` and in each `metrics` cell: the average is over the observations that carried a duration, and without the divisor a client could not tell a 2-observation average from a 200-observation one. A legacy record with no count reports its invocation count (the divisor the old fold implied). The SEP's schema lists it.

## 0.5.8

### Patch Changes

- 5291401: `graphInsightsResourceText` (and the critical path behind it) ends a cyclic graph walk instead of recursing until `RangeError: Maximum call stack size exceeded`. A node that lists an ancestor as its child is malformed but storable, and the extension's critical-path copy lacked the `onPath` guard its `GraphAnalyzer` twin documents.

## 0.5.7

### Patch Changes

- 6df7136: The execution-graph Mermaid and DOT exports escape tool names and node ids instead of interpolating them into diagram syntax. A tool name containing `"`, `]` or a newline used to close a label early and inject a line (the probe emitted a bare `subgraph evil` line in Mermaid and broke the DOT attribute list); Mermaid labels are now quoted with `#quot;` for a quote, and DOT strings escape `\`, `"` and newlines. Node ids are likewise sanitised (Mermaid) or quoted (DOT).

## 0.5.6

### Patch Changes

- daf8798: `success_rate`/`successRate` counts a session as a success only when every node completed. A run still in progress (`started`) or one the host cancelled was previously counted as a success as long as no node had failed, so an unfinished workflow inflated both the workflow-graph document and `GraphAnalyzer.getWorkflowStats`.

## 0.5.5

### Patch Changes

- cec4a14: Refuse a graph `pageSize` that would silently return the wrong page.

  `executionGraphResourceText` sliced `allNodes.slice(startIndex, startIndex + pageSize)` with no
  validation, so `pageSize: 0` (or `NaN`) returned zero nodes and no `next_cursor` — an empty graph
  the client could not continue from — and a negative size counted from the end, making the page
  depend on how many nodes existed. A page size must now be a positive whole number; the etag
  stays page-scoped, so a client sending page 1's etag while asking for page 2 still receives
  page 2.

## 0.5.4

### Patch Changes

- Add `repository` metadata (type, url, directory) so the packages can be published through npm trusted publishing.

  npm validates a trusted publish against the packed `package.json`, and rejects the upload when a package has no `repository.url` matching the GitHub repository. The field is the only change in this release.

- Updated dependencies
  - @adaptivemcp/spec@0.7.1

## 0.5.3

### Patch Changes

- Updated dependencies [e1ac0d5]
- Updated dependencies [b2eeb03]
- Updated dependencies [4a87faa]
- Updated dependencies [820e510]
- Updated dependencies [46a345d]
  - @adaptivemcp/spec@0.7.0

## 0.5.2

### Patch Changes

- Updated dependencies [301af23]
  - @adaptivemcp/spec@0.6.0

## 0.5.1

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

## 0.5.0

### Minor Changes

- 175358c: Rich, queryable metadata without a raw events table; time-bucketed cells, retry
  accounting, and metrics in the derived view.

  - **spec:** `ToolExecutionEvent` gains optional `decoding`, `usage`, and
    `attempts`; new `MetricDimensions`/`MetricCell`; `Store.metricCells?()`.
  - **memory:** migration 3 adds `metric_cells` — bounded dimension tuples folded
    on `recordExecution` (counters, error codes, a fixed-bucket duration histogram,
    token/cost sums, attempts, EWMA recency, bounded exemplars); migration 4 adds
    `attempts`. The overall cell also gets an hourly window for drift, pruned by
    retention. `metricCells()` reads them.
  - **thin-client:** `ThinClient.run` returns `attempts` (≥1; >1 when retried).
  - **runtime:** `observeCompleted` forwards `decoding`/`usage`/`attempts`.
  - **routing:** `DecodingAnalyzer` (pure, computed-on-read) over events or, via
    `analyzeCells()`, the durable cells.
  - **extension:** the derived view gains a per-tool `metrics` map (window/dimension
    labels → counts, failure rate, latency, tokens, `retry_rate`, EWMA).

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
- Updated dependencies [8503992]
- Updated dependencies [46edecd]
- Updated dependencies [d28b0fb]
  - @adaptivemcp/spec@0.4.0
  - @adaptivemcp/memory@0.4.0

## 0.4.0

### Minor Changes

- 9df0b31: Phase 11 MCP ecosystem integration:

  - `@adaptivemcp/spec`: new canonical `ExecutionGraphResource` wire schema and pure `buildExecutionGraph` builder (`execution-graph.ts`), replacing the dead, Map-based (non-JSON-serializable) `ExecutionGraph` type, which had zero consumers.
  - `@adaptivemcp/extension`: `executionGraphResourceUri`/`workflowGraphResourceUri`/`graphInsightsResourceUri`/`executionGraphMermaidResourceUri` now return correctly-formed `dev.adaptivemcp://...` URIs (previously missing the `//`, a latent bug harmless until these were wired into real MCP protocol dispatch). `executionGraphResourceText` gains `cursor`/`pageSize` pagination options; edges are always returned in full regardless of the current node page.
  - `@adaptivemcp/thin-client`: `GraphTrackingMiddleware` now generates a valid W3C `traceparent` per node (deterministically derived from existing `ExecutionNode` UUIDs — `traceId`/`spanId`/`parentSpanId`/`traceparent` on `metadata`), exposed via a new `getTraceParent()` method. This is a data-plane correlation primitive, not literal over-the-wire header propagation — no live MCP transport exists in this codebase to carry HTTP headers on.
  - `@adaptivemcp/runtime`: `AdaptiveRuntimeOptions.enableGraph` plus `startWorkflow`/`startChild`/`completeNode`/`failNode` pass-throughs, bringing this package to parity with the example-local runtime's existing graph-tracking wiring.
  - `examples/`: the execution-graph resource is now a real, working `ResourceTemplate` with pagination and `resources/subscribe`/`notifications/resources/updated`, verified end-to-end with a live stdio client/server run.

- 3d0b586: Phase 12 visualization & UX:

  - `@adaptivemcp/extension`: new `executionGraphDotResourceUri`/`executionGraphDotResourceText` — a GraphViz DOT export alongside the existing Mermaid export, at `dev.adaptivemcp://execution-graph/{sessionId}/dot`. Also removes a dead, unused `nodeMap` variable from `executionGraphMermaidResourceText`.
  - `examples/`: new `debugging-deployment` scenario (`pnpm scenario:debugging-deployment`) demonstrating the Phase 10 graph-inspection tools no other scenario exercises — causal cascade (root causes vs. symptoms across two independent failure chains), anti-pattern detection, and workflow forecasting — plus Mermaid/DOT diagram exports of the failed graph. `AdaptiveRuntime.startWorkflow` (example-local runtime) gained an optional `sessionId` to support this.

- 381a6a5: Phase 9 production hardening for the execution graph:

  - `@adaptivemcp/memory`: WAL journal mode + tuned PRAGMAs for file-backed stores, a versioned migration framework for `execution_nodes`, and `pruneExecutionNodes`/`retention` for TTL-based cleanup.
  - `@adaptivemcp/thin-client`: `GraphTrackingMiddleware` now uses `AsyncLocalStorage` instead of a shared array stack, fixing a concurrency bug where parallel tool calls (e.g. via `Promise.all`) could misattribute parent/child linkage, cost, and duration to the wrong node. `ThinClient.run()` now wraps each call's full lifecycle in `GraphTrackingMiddleware.runInContext` — a breaking change for direct callers of `GraphTrackingMiddleware.beforeCall`/`afterCall`/`onError` outside that wrapper.
  - `@adaptivemcp/graph-analysis`: new `IncrementalGraphAnalyzer`, an opt-in `GraphAnalyzer` subclass that caches session/workflow node reads to avoid re-querying the store on every call for long-running or repeatedly-polled workflows.
  - `@adaptivemcp/extension`: execution graph MCP resource documents now carry real content-hash ETags instead of an empty placeholder, and `executionGraphResourceText`/`workflowGraphResourceText`/`graphInsightsResourceText` accept an `ifNoneMatch` option, returning `{ notModified: true, etag }` instead of the full document when it matches — a minor breaking change to their return type (`string | NotModified` instead of `string`).

### Patch Changes

- 2391b13: Security: bump runtime dependency versions.

  - `@adaptivemcp/extension`: `js-yaml` `^4.1.0` → `^4.3.2` (patched release).
  - `@adaptivemcp/mcp-binary`: `@modelcontextprotocol/sdk` `^1.29.0` → `^1.30.1`.
  - Workspace `overrides` (in `pnpm-workspace.yaml`) pin patched transitives the
    MCP SDK pulls (hono, `@hono/node-server`, express → qs, ajv → fast-uri) plus
    `ip-address`, and the dev-only `js-yaml@3` tree. `pnpm audit --prod` now
    reports 0 runtime advisories.

- Updated dependencies [90e5e71]
- Updated dependencies [9df0b31]
- Updated dependencies [381a6a5]
  - @adaptivemcp/memory@0.3.0
  - @adaptivemcp/spec@0.3.0

## 0.3.1

### Patch Changes

- f602c85: Improve the `report_observation` server handler (SEP-2133 tools-metadata):

  - `ExtensionController.reportObservationTool()` schema now includes an optional
    `client_id` field for per-client aggregation semantics.
  - New `ExtensionController.reportObservation()` handler validates and folds a
    report into the store: `duration_ms`/`cost` must be finite and non-negative
    (else dropped), `timestamp` must be a parseable ISO-8601 date (else substituted
    with receipt time so `stats.last_observed_at` stays meaningful), and folding is
    opt-in via `foldReports` so a stateless server can register the tool as a
    no-op. `client_id` is preserved in event metadata.
  - The example server (`examples/src/server.ts`) now `ensureTool`s before
    recording, stores the client-supplied `timestamp`, and gates folding with the
    `ADAPTIVE_FOLD_REPORTS` env flag (defaults to on).

## 0.3.0

### Minor Changes

- 773ebf5: Add tools-metadata SEP-2133 fixes to the extension package:

  - `ToolsMetadataDocument` now includes an `etag` field (SHA-1 over the meaningful
    content, excluding the volatile `generated_at`) so clients can detect an
    unchanged view without re-parsing.
  - `toDocument(doc, mimeType)` serializes the view as YAML (default) or JSON via
    content negotiation; `controller.resourceText(mimeType)` now accepts a MIME type.
  - `ExtensionController.reportObservationTool()` exposes the spec-legal
    `report_observation` client→server tool definition (the preferred observation
    channel; `notifications/message` is intentionally not used).
  - YAML rendering uses the safe `yaml.JSON_SCHEMA` to avoid deserialization hazards.

## 0.2.5

### Patch Changes

- 00b51e6: Fix the MCP resource URI and make the adaptation loop honest.

  - **spec**: add `TOOLS_METADATA_RESOURCE_URI` (`dev.adaptivemcp://tools-metadata`), a valid URL form of the logical `TOOLS_METADATA_EXTENSION` identifier, for resource registration and reads.
  - **extension**: `ExtensionController.resourceUri()` now returns the valid URI so clients can actually `readResource` it (previously the scheme-less identifier threw `Invalid URL`).
  - **routing**: `Router` recommendation rationale now reflects the real heuristic — "Cheapest model for fast tool" vs "Lowest-latency model for slow tool… trades cost for speed" — instead of always claiming "cheapest".
  - **runtime**: `AdaptiveRuntime.observeCompleted` now runs only the minimal `telemetry → evaluate → sync` loop. Routing, orchestration, and approval are explicit passes (`router.routeAll()` / `orchestrator.planAll()`) the caller invokes once enough signal has accumulated. This is a behavioral change to the public method, so it is a minor bump.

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
