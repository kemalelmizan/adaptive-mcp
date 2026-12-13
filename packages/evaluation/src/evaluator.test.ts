import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import { Evaluator } from "./evaluator.js";
import type { ToolExecutionEvent, ExecutionNode, Insight } from "@adaptivemcp/spec";

function node(
  overrides: Partial<ExecutionNode> & { id: string; sessionId: string; workflowId: string },
): ExecutionNode {
  return {
    toolName: "deploy",
    childrenIds: [],
    timestamp: new Date().toISOString(),
    status: "completed",
    ...overrides,
  };
}

function record(store: MemoryStore, toolName: string, failRate: number, calls: number): void {
  store.ensureTool(toolName, "srv");
  for (let i = 0; i < calls; i++) {
    const failed = i < calls * failRate;
    const event: ToolExecutionEvent = {
      id: `${toolName}-${i}`,
      toolName,
      serverName: "srv",
      timestamp: new Date().toISOString(),
      durationMs: 1000,
      status: failed ? "failed" : "completed",
      cost: { amount: 0.01, currency: "USD" },
    };
    store.recordExecution(event);
  }
}

/** Like `record`, with a duration and a batch tag so two passes can share a tool name. */
function recordTimed(
  store: MemoryStore,
  toolName: string,
  calls: number,
  durationMs: number,
  batch = 0,
  options: { amount?: number; outputTokens?: number } = {},
): void {
  store.ensureTool(toolName, "srv");
  for (let i = 0; i < calls; i++) {
    const event: ToolExecutionEvent = {
      id: `${toolName}-${batch}-${i}`,
      toolName,
      serverName: "srv",
      timestamp: new Date().toISOString(),
      durationMs,
      status: "completed",
      cost: { amount: options.amount ?? 0.01, currency: "USD" },
      ...(options.outputTokens !== undefined
        ? { usage: { outputTokens: options.outputTokens } }
        : {}),
    };
    store.recordExecution(event);
  }
}

describe("@adaptivemcp/evaluation", () => {
  let store: MemoryStore;
  let evaluator: Evaluator;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
    evaluator = new Evaluator({ memory: store });
  });

  afterEach(() => store.close());

  it("emits no insights below minInvocations", () => {
    record(store, "deploy_service", 0.5, 5);
    expect(evaluator.evaluateAll()).toHaveLength(0);
  });

  it("emits observed_failure_rate when failure rate crosses threshold", () => {
    record(store, "deploy_service", 0.3, 40);
    const insights = evaluator.evaluateAll();
    const fr = insights.find((i) => i.key === "observed_failure_rate");
    expect(fr).toBeDefined();
    expect(fr?.value).toBeCloseTo(0.3, 1);
    expect(fr?.source).toBe("evaluation");
  });

  it("emits avg_duration_ms insight from telemetry", () => {
    record(store, "deploy_service", 0, 40);
    const insights = evaluator.evaluateAll();
    const dur = insights.find((i) => i.key === "avg_duration_ms");
    expect(dur).toBeDefined();
    expect(dur?.value).toBe(1000);
    expect(dur?.source).toBe("telemetry");
  });

  it("reports the timed sample behind a duration insight, not every invocation", () => {
    // Server-side reports may omit `duration_ms`; the average is then computed over the
    // observations that carried one (`durationCount`). `sampleSize: invocations` claimed
    // support the value never had — 20 untimed reports made 2 measurements look like 22.
    store.ensureTool("report_tool", "srv");
    for (let i = 0; i < 20; i++) {
      store.recordExecution({
        id: `report-${i}`,
        toolName: "report_tool",
        serverName: "srv",
        timestamp: new Date().toISOString(),
        status: "completed",
      });
    }
    recordTimed(store, "report_tool", 2, 500);

    const insights = evaluator.evaluateAll();
    for (const key of ["avg_duration_ms", "avg_duration_ms_baseline"]) {
      const insight = insights.find((i) => i.key === key);
      expect(insight?.value).toBe(500);
      expect(insight?.sampleSize).toBe(2);
      // 0.5 + 2/200, not 0.5 + 22/200.
      expect(insight?.confidence).toBeCloseTo(0.51, 2);
    }
  });

  it("reports a latency regression as a finite ratio of a positive baseline", () => {
    // 20 calls at 100ms establish the baseline; 20 more at 500ms average 300ms, so +200%.
    recordTimed(store, "slow", 20, 100);
    evaluator.evaluateAll();
    recordTimed(store, "slow", 20, 500, 1);

    const insight = evaluator.evaluateAll().find((i) => i.key === "latency_regression");
    expect(insight).toBeDefined();
    const value = insight?.value as { regression: number; currentAvg: number; baseline: number };
    expect(Number.isFinite(value.regression)).toBe(true);
    expect(value.regression).toBeCloseTo(2, 5);
    expect(value.currentAvg).toBe(300);
    expect(value.baseline).toBe(100);
  });

  it("does not divide by a zero cost baseline", () => {
    // The evaluator only writes `avg_cost_per_invocation` when the total cost is positive, so
    // this baseline cannot come from the evaluator itself — but it can come from an older
    // record (a free model, a currency-less event) or a hand-seeded insight. The guard keeps
    // the same `Infinity`-to-`null` corruption out of the cost path.
    store.ensureTool("costly", "srv");
    store.addInsight({
      toolName: "costly",
      serverName: "srv",
      key: "avg_cost_per_invocation",
      value: 0,
      confidence: 0.5,
      source: "telemetry",
      observedAt: new Date().toISOString(),
      sampleSize: 1,
    } satisfies Insight);
    recordTimed(store, "costly", 40, 100);

    const insights = evaluator.evaluateAll();
    expect(insights.some((i) => i.key === "cost_drift")).toBe(false);
    // The baseline is still refreshed, so the next evaluation has a usable denominator.
    expect(insights.find((i) => i.key === "avg_cost_per_invocation")?.value).toBeCloseTo(0.01, 6);
  });

  it("does not divide by a zero latency baseline", () => {
    // A sub-millisecond tool records 0ms, so the first baseline is 0. Dividing by it makes
    // the ratio Infinity, which a JSON column stores as `null` — an insight that claims a
    // regression but cannot say how much.
    recordTimed(store, "ping", 20, 0);
    evaluator.evaluateAll();
    recordTimed(store, "ping", 20, 500, 1);

    const insights = evaluator.evaluateAll();
    expect(insights.some((i) => i.key === "latency_regression")).toBe(false);
    // The change is still visible: the average is reported without a made-up percentage.
    expect(insights.find((i) => i.key === "avg_duration_ms")?.value).toBe(250);
  });

  it("confidence saturates near 0.95 for large samples", () => {
    record(store, "deploy_service", 0, 200);
    const insights = evaluator.evaluateAll();
    expect(insights[0]?.confidence).toBeCloseTo(0.95, 2);
  });

  describe("threshold verdicts track the current record", () => {
    // A record's insights are a last-value-per-key map, so a verdict written only while its
    // condition holds has to be withdrawn, and its baseline must not absorb the drift it
    // reports — otherwise `latency_regression: +200%` outlives the tool's recovery.
    it("withdraws a latency regression once the average is back within the threshold", () => {
      recordTimed(store, "slow", 20, 100);
      evaluator.evaluateAll();
      recordTimed(store, "slow", 20, 500, 1);
      expect(evaluator.evaluateAll().some((i) => i.key === "latency_regression")).toBe(true);

      // Held at the pre-regression level while the verdict stands.
      const held = store
        .getTool("slow")
        ?.insights.find((i) => i.key === "avg_duration_ms_baseline");
      expect(held?.value).toBe(100);

      // 160 fast calls bring the lifetime mean to (20*100 + 20*500 + 160*100) / 200 = 140ms,
      // +40% over the baseline — inside the 50% threshold.
      recordTimed(store, "slow", 160, 100, 2);
      const insights = evaluator.evaluateAll();
      expect(insights.some((i) => i.key === "latency_regression")).toBe(false);
      expect(store.getTool("slow")?.insights.some((i) => i.key === "latency_regression")).toBe(
        false,
      );
      const rebased = store
        .getTool("slow")
        ?.insights.find((i) => i.key === "avg_duration_ms_baseline");
      expect(rebased?.value).toBeCloseTo(140, 5);
    });

    it("withdraws a cost drift once the average is back within the threshold", () => {
      recordTimed(store, "pricey", 20, 100);
      evaluator.evaluateAll();
      recordTimed(store, "pricey", 20, 100, 1, { amount: 0.02 });
      expect(evaluator.evaluateAll().some((i) => i.key === "cost_drift")).toBe(true);
      const held = store
        .getTool("pricey")
        ?.insights.find((i) => i.key === "avg_cost_per_invocation");
      expect(held?.value).toBeCloseTo(0.01, 6);

      recordTimed(store, "pricey", 100, 100, 2);
      const insights = evaluator.evaluateAll();
      expect(insights.some((i) => i.key === "cost_drift")).toBe(false);
      expect(store.getTool("pricey")?.insights.some((i) => i.key === "cost_drift")).toBe(false);
    });

    it("withdraws a context_cost_high once the average output drops below the threshold", () => {
      recordTimed(store, "verbose", 20, 100, 0, { outputTokens: 3000 });
      evaluator.evaluateAll();
      expect(store.getTool("verbose")?.insights.some((i) => i.key === "context_cost_high")).toBe(
        true,
      );

      // (20*3000 + 100*100) / 120 = 583 tokens, under the 2000 default.
      recordTimed(store, "verbose", 100, 100, 1, { outputTokens: 100 });
      const insights = evaluator.evaluateAll();
      expect(insights.some((i) => i.key === "context_cost_high")).toBe(false);
      expect(store.getTool("verbose")?.insights.some((i) => i.key === "context_cost_high")).toBe(
        false,
      );
      const average = store.getTool("verbose")?.insights.find((i) => i.key === "avg_output_tokens");
      expect(average?.value).toBe(583);
    });

    it("withdraws observed_failure_rate once the rate is back under the threshold", () => {
      record(store, "flaky", 0.5, 40);
      expect(evaluator.evaluateAll().some((i) => i.key === "observed_failure_rate")).toBe(true);

      // 20 failures in 440 calls = 4.5%, under the 10% default.
      record(store, "flaky", 0, 400);
      const insights = evaluator.evaluateAll();
      expect(insights.some((i) => i.key === "observed_failure_rate")).toBe(false);
      expect(store.getTool("flaky")?.insights.some((i) => i.key === "observed_failure_rate")).toBe(
        false,
      );
    });
  });

  it("persists insights into the store", () => {
    record(store, "deploy_service", 0.3, 40);
    evaluator.evaluateAll();
    const insights = store.getTool("deploy_service")?.insights ?? [];
    expect(insights.some((i) => i.key === "observed_failure_rate")).toBe(true);
  });

  describe("evaluateAllWorkflows (multi-session learning, Phase 10.4)", () => {
    it("returns [] when graph tracking is not enabled", () => {
      const ev = new Evaluator({
        memory: { allTools: () => [], getTool: () => undefined } as never,
      });
      expect(ev.evaluateAllWorkflows()).toEqual([]);
    });

    it("evaluates every session of every workflow and learns the common cross-session pattern", () => {
      // Three sessions of the same workflow, all running the identical single-tool
      // sequence, so detectCommonPatterns' default minOccurrences (3) is met.
      for (const [sessionId, durationMs] of [
        ["s1", 100],
        ["s2", 200],
        ["s3", 300],
      ] as const) {
        store.recordExecutionNode(
          node({ id: `${sessionId}-root`, sessionId, workflowId: "wf1", durationMs }),
        );
      }

      const insights = evaluator.evaluateAllWorkflows();

      // Per-session insights (evaluateWorkflow ran for each of the 3 sessions).
      const durationInsights = insights.filter((i) => i.key === "workflow_duration_ms");
      expect(durationInsights).toHaveLength(3);

      // Cross-session pattern insight, persisted once per workflow.
      const patternInsight = insights.find((i) => i.key === "workflow_common_pattern");
      expect(patternInsight).toBeDefined();
      expect((patternInsight?.value as { pattern: string }).pattern).toBe("deploy");

      const stored = store.getTool("wf1")?.insights ?? [];
      expect(stored.some((i) => i.key === "workflow_common_pattern")).toBe(true);
    });

    it("reports the run's duration over its nodes, not only the root", () => {
      // The root is the orchestrator and carries no duration, so `workflow_duration_ms` reported 0
      // for a run whose child took 750 ms — the rule fixed in the workflow stats, the workflow
      // document, the pattern stats and the forecast had not reached this pass.
      store.recordExecutionNode(
        node({
          id: "s1-root",
          sessionId: "s1",
          workflowId: "wf1",
          toolName: "plan",
          childrenIds: ["s1-child"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "s1-child",
          sessionId: "s1",
          workflowId: "wf1",
          parentId: "s1-root",
          toolName: "work",
          durationMs: 750,
        }),
      );

      const insights = evaluator.evaluateWorkflow("s1");
      const duration = insights.find((i) => i.key === "workflow_duration_ms");
      expect(duration?.value).toBe(750);
    });

    it("evaluates a cyclic workflow graph without overflowing the stack", () => {
      // Same corrupt input as the analyzer's test: evaluateWorkflow computes its own critical
      // path, and that walk crashed the process on a cycle too.
      store.recordExecutionNode(
        node({
          id: "s1-a",
          toolName: "tool_a",
          sessionId: "s1",
          workflowId: "wf1",
          durationMs: 1500,
          childrenIds: ["s1-b"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "s1-b",
          toolName: "tool_b",
          sessionId: "s1",
          workflowId: "wf1",
          durationMs: 50,
          childrenIds: ["s1-a"],
        }),
      );

      const insights = evaluator.evaluateWorkflow("s1");

      expect(insights.some((i) => i.key === "workflow_duration_ms")).toBe(true);
      // The path is still computed — the cycle is walked once, ending at `tool_b` — so the
      // 1.5s node is reported as the bottleneck. Without the guard the walk found no leaf and
      // produced no path at all (or crashed).
      const bottleneck = insights.find((i) => i.key === "critical_path_bottleneck");
      expect(bottleneck?.value).toBe("tool_a");
    });

    it("does not learn a cross-session pattern below the occurrence threshold", () => {
      // Only two sessions - below detectCommonPatterns' default minOccurrences of 3.
      store.recordExecutionNode(
        node({ id: "s1-root", sessionId: "s1", workflowId: "wf1", durationMs: 100 }),
      );
      store.recordExecutionNode(
        node({ id: "s2-root", sessionId: "s2", workflowId: "wf1", durationMs: 200 }),
      );

      const insights = evaluator.evaluateAllWorkflows();
      expect(insights.some((i) => i.key === "workflow_common_pattern")).toBe(false);
    });

    it("withdraws workflow verdicts the latest session no longer shows", () => {
      // Session 1 fails, branches, repeats a two-tool cycle and has a 1.5 s node, so the workflow
      // record keeps all four verdicts. Session 2 of the same workflow is one healthy, linear call:
      // the measurements move to it (duration 10 ms), so the verdicts about session 1 must not
      // stand beside them.
      const chain = ["tool_a", "tool_b", "tool_a", "tool_b", "tool_a", "tool_b"];
      const ids = chain.map((_, i) => `s1-${i}`);
      chain.forEach((toolName, i) => {
        store.recordExecutionNode(
          node({
            id: ids[i]!,
            sessionId: "s1",
            workflowId: "wf-stale",
            toolName,
            parentId: i === 0 ? undefined : ids[i - 1],
            // The root fans out to the chain and one extra child, so fan-out is 2.
            childrenIds:
              i === 0 ? [ids[1]!, "s1-extra"] : i === chain.length - 1 ? [] : [ids[i + 1]!],
            durationMs: i === 0 ? 1500 : 50,
            status: i === 1 ? "failed" : "completed",
          }),
        );
      });
      store.recordExecutionNode(
        node({
          id: "s1-extra",
          sessionId: "s1",
          workflowId: "wf-stale",
          toolName: "tool_x",
          parentId: ids[0]!,
        }),
      );

      evaluator.evaluateWorkflow("s1");
      const verdicts = [
        "workflow_failure_rate",
        "critical_path_bottleneck",
        "workflow_fan_out",
        "repetition_detected",
      ];
      const stored = () => store.getTool("wf-stale")?.insights ?? [];
      for (const key of verdicts) {
        expect(stored().some((i) => i.key === key)).toBe(true);
      }

      store.recordExecutionNode(
        node({
          id: "s2-0",
          sessionId: "s2",
          workflowId: "wf-stale",
          toolName: "solo",
          durationMs: 10,
        }),
      );
      evaluator.evaluateWorkflow("s2");

      for (const key of verdicts) {
        expect(stored().some((i) => i.key === key)).toBe(false);
      }
      expect(stored().find((i) => i.key === "workflow_duration_ms")?.value).toBe(10);
    });
  });

  describe("repetition detection (ROADMAP 6d)", () => {
    it("emits repetition_detected for a repeated tool sequence, attributed to the workflow", () => {
      // A -> B -> A -> B -> A -> B: the 2-tool pattern "tool_a -> tool_b"
      // occurs 3 times, meeting the count >= 3 threshold.
      const sequence = ["tool_a", "tool_b", "tool_a", "tool_b", "tool_a", "tool_b"];
      const ids = sequence.map((_, i) => `s1-${i}`);
      sequence.forEach((toolName, i) => {
        store.recordExecutionNode(
          node({
            id: ids[i]!,
            sessionId: "s1",
            workflowId: "wf-rep",
            toolName,
            parentId: i === 0 ? undefined : ids[i - 1],
            childrenIds: i === sequence.length - 1 ? [] : [ids[i + 1]!],
          }),
        );
      });

      const insights = evaluator.evaluateWorkflow("s1");
      const rep = insights.find((i) => i.key === "repetition_detected");
      expect(rep).toBeDefined();
      expect(rep?.toolName).toBe("wf-rep");
      expect((rep?.value as { pattern: string }).pattern).toBe("tool_a -> tool_b");

      const stored = store.getTool("wf-rep")?.insights ?? [];
      expect(stored.some((i) => i.key === "repetition_detected")).toBe(true);
    });

    it("does not emit repetition_detected for a short or non-repeating sequence", () => {
      for (const [i, toolName] of ["tool_a", "tool_b", "tool_c"].entries()) {
        store.recordExecutionNode(
          node({ id: `s2-${i}`, sessionId: "s2", workflowId: "wf-norep", toolName }),
        );
      }
      const insights = evaluator.evaluateWorkflow("s2");
      expect(insights.some((i) => i.key === "repetition_detected")).toBe(false);
    });
  });

  describe("session co-occurrence", () => {
    it("emits tool_cooccurrence for tools that cluster in the same session", () => {
      for (const sessionId of ["a", "b", "c"]) {
        store.recordExecutionNode(
          node({ id: `${sessionId}-1`, sessionId, workflowId: "wf", toolName: "search" }),
        );
        store.recordExecutionNode(
          node({ id: `${sessionId}-2`, sessionId, workflowId: "wf", toolName: "summarize" }),
        );
      }
      store.recordExecutionNode(
        node({ id: "solo-1", sessionId: "solo", workflowId: "wf", toolName: "lonely" }),
      );

      const insights = evaluator.evaluateCooccurrence();
      const search = insights.find((i) => i.toolName === "search");
      expect(search?.key).toBe("tool_cooccurrence");
      expect(search?.value).toEqual([{ tool: "summarize", sessions: 3, support: 1 }]);
      // A tool seen in only one session is below minSessions.
      expect(insights.some((i) => i.toolName === "lonely")).toBe(false);
    });

    it("is included in evaluateAllWorkflows", () => {
      for (const sessionId of ["a", "b"]) {
        store.recordExecutionNode(
          node({ id: `${sessionId}-1`, sessionId, workflowId: "wf", toolName: "x" }),
        );
        store.recordExecutionNode(
          node({ id: `${sessionId}-2`, sessionId, workflowId: "wf", toolName: "y" }),
        );
      }
      const insights = evaluator.evaluateAllWorkflows();
      expect(insights.some((i) => i.key === "tool_cooccurrence")).toBe(true);
    });

    it("withdraws tool_cooccurrence for a tool whose sessions retention pruned", () => {
      const old = new Date(Date.now() - 60_000).toISOString();
      for (const sessionId of ["old-a", "old-b"]) {
        for (const toolName of ["lonely", "partner"]) {
          store.recordExecutionNode(
            node({
              id: `${sessionId}-${toolName}`,
              sessionId,
              workflowId: "wf",
              toolName,
              timestamp: old,
            }),
          );
        }
      }
      for (const sessionId of ["new-a", "new-b"]) {
        for (const toolName of ["search", "summarize"]) {
          store.recordExecutionNode(
            node({ id: `${sessionId}-${toolName}`, sessionId, workflowId: "wf", toolName }),
          );
        }
      }

      expect(evaluator.evaluateCooccurrence()).toHaveLength(4);

      // Retention drops the old sessions: the tools that lived only there must stop publishing
      // their partners, while the still-observed pair keeps its insight.
      store.pruneExecutionNodes(30_000);
      expect(evaluator.evaluateCooccurrence()).toHaveLength(2);
      expect(store.getTool("lonely")?.insights.some((i) => i.key === "tool_cooccurrence")).toBe(
        false,
      );
      expect(store.getTool("partner")?.insights.some((i) => i.key === "tool_cooccurrence")).toBe(
        false,
      );
      expect(store.getTool("search")?.insights.some((i) => i.key === "tool_cooccurrence")).toBe(
        true,
      );
    });
  });

  describe("context cost", () => {
    it("emits context_cost_high when average output tokens exceed the threshold", () => {
      store.ensureTool("summarize", "srv");
      for (let i = 0; i < 12; i += 1) {
        store.recordExecution({
          id: `ctx-${i}`,
          toolName: "summarize",
          serverName: "srv",
          timestamp: new Date().toISOString(),
          status: "completed",
          durationMs: 10,
          usage: { inputTokens: 100, outputTokens: 5000 },
        });
      }

      const insight = evaluator
        .evaluateTool("summarize", "srv")
        .find((candidate) => candidate.key === "context_cost_high");
      expect(insight).toBeDefined();
      expect(insight?.value).toBe(5000);
    });

    it("does not fire without a token source", () => {
      store.ensureTool("small", "srv");
      for (let i = 0; i < 12; i += 1) {
        store.recordExecution({
          id: `small-${i}`,
          toolName: "small",
          serverName: "srv",
          timestamp: new Date().toISOString(),
          status: "completed",
          durationMs: 10,
        });
      }

      const insights = evaluator.evaluateTool("small", "srv");
      expect(insights.some((candidate) => candidate.key === "context_cost_high")).toBe(false);
    });
  });
});
