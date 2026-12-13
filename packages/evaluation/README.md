# @adaptivemcp/evaluation

Outcome scoring and feedback loops for Adaptive MCP.

`evaluation` is the **evaluate → remember** step of the adaptation loop. It
reads the store stats from `@adaptivemcp/memory` and writes derived `Insight`s
back. For example, an `observed_failure_rate` or `avg_duration_ms` signal emerges
only once enough samples accumulate.

## Install

```bash
npm i @adaptivemcp/evaluation
```

Requires **Node 22+** (Node 26 recommended).

## Usage

```ts
import { MemoryStore } from "@adaptivemcp/memory";
import { Evaluator } from "@adaptivemcp/evaluation";

const store = new MemoryStore({ path: ":memory:" });
const evaluator = new Evaluator({ memory: store });

// After enough telemetry has accumulated:
const insights = evaluator.evaluateAll();
// e.g. [{ toolName: "deploy_service", key: "observed_failure_rate", value: 0.12, ... }]
```

## API

| Method                   | Purpose                                                      |
| ------------------------ | ------------------------------------------------------------ |
| `evaluateTool(toolName)` | Evaluate a single tool; persist and return derived insights. |
| `evaluateAll()`          | Evaluate every known tool.                                   |

### Defaults

| Option                 | Default | Meaning                                                                   |
| ---------------------- | ------- | ------------------------------------------------------------------------- |
| `failureRateThreshold` | `0.1`   | Failure rate at/above which a `observed_failure_rate` insight is emitted. |
| `minInvocations`       | `10`    | Minimum invocations before a tool is evaluated (avoids low-sample noise). |

Measurements: `avg_duration_ms`, `avg_output_tokens`, `avg_duration_ms_baseline` and
`avg_cost_per_invocation`. Threshold verdicts are described below.

### Threshold verdicts

Some insights are verdicts about the tool **now**, not measurements:

| Insight                 | Written while                                   | Withdrawn when               |
| ----------------------- | ----------------------------------------------- | ---------------------------- |
| `observed_failure_rate` | failure rate ≥ `failureRateThreshold`           | the rate falls back under it |
| `cost_drift`            | average cost differs from its baseline by > 30% | back within 30%              |
| `latency_regression`    | average duration is > 50% above its baseline    | back within 50%              |
| `context_cost_high`     | average output tokens ≥ `contextCostThreshold`  | it drops below               |

A record keeps one insight per key, so a verdict written only while its condition
holds would otherwise outlive the condition: a tool that recovered kept publishing
`latency_regression: +200%`. Each evaluation withdraws the verdicts it did not
re-assert (`Store.clearInsight`), and the baseline is **held** while a drift stands —
rebasing it on every evaluation would absorb the very drift being reported. Once the
metric returns within the threshold, the verdict is withdrawn and the baseline is
rebased to the current average.

The baseline is the lifetime mean at the last stable evaluation and the comparison
uses the current lifetime mean. That catches a step change but not a slow ramp: a
cost rising 10% per evaluation stays under the 30% per-evaluation threshold every
time. For a recent-versus-lifetime window, `computeMetricDrift` compares the latest
hourly metric cell against the lifetime cell without needing a baseline insight.

Workflow-level insights follow the same rule one level up: `workflow_failure_rate`,
`critical_path_bottleneck`, `workflow_fan_out` and `repetition_detected` describe the
session just evaluated, so `evaluateWorkflow` withdraws them before writing the ones
that session asserts. `workflow_duration_ms` and `workflow_cost` are measurements and
are overwritten instead, so the last session evaluated by `evaluateAllWorkflows`
decides the workflow-level verdicts.

`tool_cooccurrence` is recomputed from the sessions that still exist, and the insight
is withdrawn for a tool that no longer qualifies. Retention prunes execution nodes,
so the sessions behind an insight can disappear; without the withdrawal the record
kept publishing partners from deleted sessions.

## License

Released under the [MIT License](../../LICENSE). Copyright (c) 2026 Kemal Elmizan.
