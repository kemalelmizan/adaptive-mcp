# ADR-005: Context orchestration is a host concern

**Status:** Accepted (2026-11-04).

## Context

A context orchestrator is proposed to sit beside Adaptive MCP: a catalog of what an
agent _could_ know, with lazy loading, multi-resolution representations, token
budgets, dependencies, lifecycle (pin/expire/archive/evict/restore), telemetry, and
eventually adaptive selection and model-aware compilation. Framed as a lifecycle:

```
UNKNOWN → DISCOVERED → RESOLVED → LOADED → ACTIVE → ARCHIVED
```

with an explicit reason and policy behind each transition.

Most of the machinery already exists here, in fragments:

| Needed               | Already present                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Catalog              | `AggregateToolset.listTools`, `discoverSkills`; **`ResourceToolset.listResources()` exists and is called by nothing** |
| Lazy loading         | `skillsPrompt` + `skills_read_skill` — progressive disclosure, read through `AgentRuntime.execute`                    |
| Multi-resolution     | skill description → body (+ bundled-file list); headroom's compressed tool output                                     |
| Archive / restore    | the compression hash store and `/retrieve`                                                                            |
| Dependencies         | `Task.dependsOn` and the store's `readyTasks`                                                                         |
| History with reasons | `ActionStep` / `PlanStep` in `spec`, persisted by `memory`                                                            |
| Learning loop        | `MetricCell` dimensions, `Recommendation`, and the advisor pattern (`Router`, `SamplingAdvisor`, `DecodingAdvisor`)   |
| Model hook           | `ChatModel.capabilities`, already consumed by decoding                                                                |

What is missing is structural: **there is no context assembly point.** In the agent
host the system prompt is a string literal assembled in `src/cli.ts` (base + mode +
server instructions + skills + tasks), with the learned context injected separately,
and nothing counts, records or bounds what goes in. `ChatUsage.inputTokens` is only
known after the call; there is no token estimator at all.

## Decision

**The host owns context orchestration.** The library supplies what it already
supplies for tool behaviour: recording, aggregation and advisory recommendations.

1. **Four separate concerns, four seams** — availability (catalog), selection
   (policy), representation (compiler), retention (store/eviction). Keeping them
   apart is the point: retrieval algorithms can change without touching the catalog,
   and neither is coupled to MCP, to a framework, or to a model.
2. **No new package, no new protocol noun.** This follows
   [ADR-004](004-archetype-component-ownership.md): delegation is host-only until a
   second host exists; the step model extends `orchestration` rather than becoming a
   package. There is no `adaptiveContext`, and only `dev.adaptivemcp/tools-metadata`
   is a proposed MCP extension (`packages/spec/src/extensions.ts`).
3. **Host records first; `spec` only on a second consumer.** Transition records stay
   in the host, like `Suspension` did. A `ContextStep` joins `spec` when something
   other than the agent host needs to read it — not before.
4. **MCP resources are a first-class source.** `listResources()`/`readResource()`
   already exist on both transports; the read is an ordinary tool call, so it takes
   the gate, telemetry and execution graph without new plumbing.
5. **Measurement precedes retrieval.** `examples/context-bench` lands before any
   adaptive selection. A progressive-disclosure benefit that cannot be measured at
   this scale cannot justify a retrieval rewrite.
6. **`ACTIVE` needs a rule or it does not exist.** Every loaded item stays loaded
   today, so "still relevant" is the only genuinely new state. It is earned by a
   testable policy (e.g. an item used in a successful step stays pinned); without one
   the state is decoration and is omitted.

## Consequences

- The first change is structural and behaviour-preserving: one assembly point that
  takes sections as data (`{ id, source, kind, text, tokens, reason }`), orders them,
  estimates tokens, and returns the same string the literal produced. The estimate is
  labelled as an estimate, not usage.
- Context spend becomes visible the way planning and decision costs already are
  (`plans=`, `decisions=` in the run summary) and through a `/context` command.
- The learning half reuses existing machinery — a `contextItem` key on
  `MetricDimensions` and `Recommendation` entries — rather than a second store table.
- Eviction and restore reuse the compression archive where the item came from a tool
  call, so `ARCHIVED` is not a new subsystem.
- Deliberately out of scope until the benchmark says otherwise: an embedding index, a
  retrieval rewrite, and per-model representation. Each is a variable in the
  benchmark, not an assumed improvement.

## Alternatives considered

- **A new `@adaptivemcp/context` package.** Rejected by ADR-004's precedent: a
  package, a name and a published surface for a concern that has one host.
- **Implementing it as middleware.** Rejected: middleware is per tool call by
  contract (`Middleware.beforeCall/afterCall`); context assembly happens per model
  turn, before any call exists.
- **A protocol extension for context items.** Rejected: MCP governs capabilities, not
  a client's working set, and only `tools-metadata` is proposed as an extension.
- **Putting the lifecycle record in `spec` now.** Deferred: it is a shape with one
  consumer. Promote it when a second host records the same transitions.

## Phases

Tracked in the `Context orchestration` milestone of each repo.

1. **P0** — the assembly point and token estimate
   ([agent#87](https://github.com/adaptivemcp/agent/issues/87)); a catalog and
   `/context` ([agent#88](https://github.com/adaptivemcp/agent/issues/88)); lazy MCP
   resources ([agent#89](https://github.com/adaptivemcp/agent/issues/89)); per-category
   budgets ([agent#90](https://github.com/adaptivemcp/agent/issues/90)). Measured by
   [`context-bench`](https://github.com/kemalelmizan/adaptive-mcp/issues/66), which
   lands before any selection work.
2. **P1** — dependency edges (shape in `spec`, storage in `memory`, traversal in the
   host); pin/expire/evict/restore; context telemetry as a metric dimension (shipped in
   `memory`; the host wiring is queued behind the next core release). All three now have
   their shape and storage in `spec`/`memory`; the parts left are **policy** (when to
   sweep, how far to follow an edge) and the host wiring
   ([adaptive-mcp#71](https://github.com/kemalelmizan/adaptive-mcp/issues/71)).
3. **P2** — adaptive selection (an advisor over context metric cells) and
   model-aware representation, each only if the benchmark shows headroom.
   **Closed 2026-12-13: measured, no headroom; kept as the record, not a work item.**
   The condition this phase set for itself was not met, and each follow-up experiment
   narrowed the conclusion rather than reversing it:
   - _Selection_ (`adaptive-select`, `adaptive-cold`, `adaptive-warm` over the store's
     edges/telemetry/pins) ties progressive without retention and pollutes more
     (1.4 vs 1.3 reads, 0.20 vs 0.15 pollution); with a session working set it loses
     (9/10 at 299 tokens against 10/10 at 249). The lexical ranking was already the
     right ranking on this corpus, so re-ordering by learned signals only perturbs ties.
   - _Representation_ (`compiled`: the same selection, rendered to its fact-bearing
     sentences) buys tokens, not accuracy — identical pass counts for ~3% fewer tokens.
     Its misses located the real failure: the model copies **index lines**, not body
     prose, so the lever is the index shape, not the body volume.
   - _Index shape_ is the one measured win: a bare-id index (no summaries) costs a third
     of the prompt at equal deterministic accuracy, and matches the summary index's pass
     count on the capable model in the latest run (11/11 at 124 vs 365 tokens; an earlier
     snapshot had 10/11 — the same one-task build-to-build swing the other rows show).
     It is an **opt-in**, not a new default: the deterministic reader is an oracle, so it
     cannot measure whether a model can _choose_ what to read from ids alone, and the small
     model gains nothing from it (8/11 either way).
   - _Answer constraints backfire_ (capable model 11/11 → 9/11 under `--strict`): the
     explanation was carrying the reasoning.
   - _Routing on capability_ replaced "one best policy": a limited profile with a corpus
     that fits its declared window loads everything (+1 task on the small model), and
     that arm is bounded by the budget the host passes. It is routing on what the host
     declares, not learned selection, so it does not reopen P2.
   - The second-hop pack also exposed a record defect rather than a strategy one:
     `context_edges` lost the declared pointer order, so following them gave alphabetical
     order. Fixed with the `ordinal` column (migration 9); a host that follows stored
     edges is the reason the shape matters.

   **Reopen only with a new argument**, not more documents on this corpus: (1) vocabulary
   overlap where several documents are plausible matches per question, so the lexical
   ranking is demonstrably wrong; (2) enough documents that top-k exceeds a budget;
   (3) a second hidden hop where edge order beats term order; or (4) a cheaper selection
   signal. The small-model extraction failure is a model-and-answer-format problem, not
   a selection one, and belongs to the host rather than this record.

   There is no shipped selector flag: the bench is the runnable reference implementation
   of every shape above, and the table is pinned cell for cell by `deterministic.test.ts`,
   so the guidance here cannot drift from the measurement. Tables:
   [`examples/context-bench`](../examples/context-bench/README.md).
