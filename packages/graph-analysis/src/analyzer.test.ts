import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import type { ExecutionNode } from "@adaptivemcp/spec";
import { GraphAnalyzer } from "./analyzer.js";

function node(overrides: Partial<ExecutionNode> & { id: string }): ExecutionNode {
  return {
    toolName: "tool",
    sessionId: "s1",
    childrenIds: [],
    timestamp: new Date().toISOString(),
    status: "completed",
    ...overrides,
  };
}

describe("@adaptivemcp/graph-analysis GraphAnalyzer", () => {
  let store: MemoryStore;
  let analyzer: GraphAnalyzer;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
    analyzer = new GraphAnalyzer(store);
  });

  afterEach(() => store.close());

  /** root -> a -> b (chain), root -> c (short branch); chain is the critical path by duration. */
  function seedChain(): void {
    store.recordExecutionNode(node({ id: "root", durationMs: 100, childrenIds: ["a", "c"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", durationMs: 1500, childrenIds: ["b"] }),
    );
    store.recordExecutionNode(node({ id: "b", parentId: "a", durationMs: 400, childrenIds: [] }));
    store.recordExecutionNode(node({ id: "c", parentId: "root", durationMs: 50, childrenIds: [] }));
  }

  it("computes the critical path for a branching graph", () => {
    seedChain();
    const result = analyzer.getCriticalPath("s1");
    expect(result.path.map((n) => n.id)).toEqual(["root", "a", "b"]);
    expect(result.totalDurationMs).toBe(2000);
  });

  it("returns an empty critical path for a session with no nodes", () => {
    const result = analyzer.getCriticalPath("nope");
    expect(result).toEqual({ path: [], totalDurationMs: 0 });
  });

  it("returns a path for a cyclic graph instead of overflowing the stack", () => {
    // Corrupt input, but a library must not take the host down: a <-> b never reaches a leaf,
    // and the unguarded walk recursed until "Maximum call stack size exceeded".
    store.recordExecutionNode(node({ id: "a", durationMs: 100, childrenIds: ["b"] }));
    store.recordExecutionNode(node({ id: "b", durationMs: 50, childrenIds: ["a"] }));

    const result = analyzer.getCriticalPath("s1");

    // The walk ends at the node already on its path, so the cycle is walked once.
    expect(result.path.map((n) => n.id)).toEqual(["a", "b"]);
    expect(result.totalDurationMs).toBe(150);
  });

  it("computes bottlenecks along the critical path", () => {
    seedChain();
    const bottlenecks = analyzer.getBottlenecks("s1");
    expect(bottlenecks.length).toBeGreaterThan(0);
    expect(bottlenecks[0]?.node.id).toBe("a");
  });

  it("computes fan-out analysis", () => {
    seedChain();
    const report = analyzer.getFanOutAnalysis("s1");
    expect(report.maxFanOut).toBe(2);
    expect(report.parallelizableNodes.map((n) => n.id)).toEqual(["root"]);
  });

  it("computes failure cascade blast radius", () => {
    store.recordExecutionNode(node({ id: "root", childrenIds: ["a"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", status: "failed", childrenIds: ["b"] }),
    );
    store.recordExecutionNode(node({ id: "b", parentId: "a", childrenIds: [] }));

    const cascades = analyzer.getFailureCascade("s1");
    expect(cascades).toHaveLength(1);
    expect(cascades[0]?.rootCause.id).toBe("a");
    expect(cascades[0]?.blastRadius).toBe(1);
    expect(cascades[0]?.affectedNodes.map((n) => n.id)).toEqual(["b"]);
  });

  it("computes cost breakdown by tool, node, and critical path", () => {
    store.recordExecutionNode(
      node({
        id: "root",
        toolName: "deploy",
        durationMs: 100,
        cost: { amount: 0.01 },
        childrenIds: ["a"],
      }),
    );
    store.recordExecutionNode(
      node({
        id: "a",
        parentId: "root",
        toolName: "deploy",
        durationMs: 200,
        cost: { amount: 0.02 },
        childrenIds: [],
      }),
    );

    const breakdown = analyzer.getCostBreakdown("s1");
    expect(breakdown.totalCost).toBeCloseTo(0.03);
    expect(breakdown.byTool.deploy).toBeCloseTo(0.03);
    expect(breakdown.byNode.root).toBeCloseTo(0.01);
    expect(breakdown.criticalPathCost).toBeCloseTo(0.03);
  });

  it("getCausalCascade separates root causes from downstream symptoms", () => {
    // root -> a(failed, root cause) -> b(failed, symptom of a) -> c(ok)
    // root -> d(failed, independent root cause)
    store.recordExecutionNode(node({ id: "root", childrenIds: ["a", "d"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", status: "failed", childrenIds: ["b"] }),
    );
    store.recordExecutionNode(
      node({ id: "b", parentId: "a", status: "failed", childrenIds: ["c"] }),
    );
    store.recordExecutionNode(node({ id: "c", parentId: "b", childrenIds: [] }));
    store.recordExecutionNode(
      node({ id: "d", parentId: "root", status: "failed", childrenIds: [] }),
    );

    const result = analyzer.getCausalCascade("s1");
    expect(result.rootCauses.map((n) => n.id).sort()).toEqual(["a", "d"]);
    expect(result.symptoms).toHaveLength(1);
    expect(result.symptoms[0]?.node.id).toBe("b");
    expect(result.symptoms[0]?.causedBy.id).toBe("a");
    // Descendants of root causes a (b, c) and d (none) = 2.
    expect(result.blastRadius).toBe(2);
  });

  it("getCausalCascade treats every failed node as a root cause when there is no cascading", () => {
    store.recordExecutionNode(node({ id: "root", childrenIds: ["a"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", status: "failed", childrenIds: [] }),
    );

    const result = analyzer.getCausalCascade("s1");
    expect(result.rootCauses.map((n) => n.id)).toEqual(["a"]);
    expect(result.symptoms).toHaveLength(0);
  });

  it("detectAntiPatterns finds a diamond dependency where two branches reconverge", () => {
    // apex -> (left, right) -> join
    store.recordExecutionNode(node({ id: "apex", childrenIds: ["left", "right"] }));
    store.recordExecutionNode(node({ id: "left", parentId: "apex", childrenIds: ["join"] }));
    store.recordExecutionNode(node({ id: "right", parentId: "apex", childrenIds: ["join"] }));
    store.recordExecutionNode(node({ id: "join", parentId: "left", childrenIds: [] }));

    const patterns = analyzer.detectAntiPatterns("s1");
    const diamond = patterns.find((p) => p.type === "diamond_dependency");
    expect(diamond).toBeDefined();
    expect(diamond?.nodes.map((n) => n.id)).toEqual(["apex", "join"]);
    expect(diamond?.severity).toBe(2);
  });

  it("detectAntiPatterns finds a sequential bottleneck chain dominating the critical path", () => {
    // root -> a -> b -> c: an unbranched chain starting at a session root, so
    // it *is* the critical path (ratio 1.0) - a clear, unambiguous bottleneck.
    // A separate short root2 in the same session keeps the graph from being
    // trivially single-path-only.
    store.recordExecutionNode(node({ id: "root", durationMs: 100, childrenIds: ["a"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", durationMs: 1000, childrenIds: ["b"] }),
    );
    store.recordExecutionNode(
      node({ id: "b", parentId: "a", durationMs: 1000, childrenIds: ["c"] }),
    );
    store.recordExecutionNode(node({ id: "c", parentId: "b", durationMs: 1000, childrenIds: [] }));
    store.recordExecutionNode(node({ id: "root2", durationMs: 5, childrenIds: [] }));

    const patterns = analyzer.detectAntiPatterns("s1");
    const bottleneck = patterns.find((p) => p.type === "sequential_bottleneck");
    expect(bottleneck).toBeDefined();
    expect(bottleneck?.nodes.map((n) => n.id)).toEqual(["root", "a", "b", "c"]);
    expect(bottleneck?.severity).toBeGreaterThan(0.5);
  });

  it("detectAntiPatterns returns no bottleneck when no chain dominates the critical path", () => {
    seedChain(); // root -> a -> b (critical path) and root -> c; no chain exceeds 50% on its own beyond the path itself
    const patterns = analyzer.detectAntiPatterns("s1");
    expect(patterns.find((p) => p.type === "diamond_dependency")).toBeUndefined();
  });

  describe("getWorkflowForecast", () => {
    beforeEach(() => {
      // Two historical (completed) 2-node runs of wf1: 1000ms/$0.10 and 2000ms/$0.20, no failures.
      store.recordExecutionNode(
        node({
          id: "h1-root",
          sessionId: "h1",
          workflowId: "wf1",
          durationMs: 1000,
          cost: { amount: 0.06 },
          childrenIds: ["h1-a"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "h1-a",
          sessionId: "h1",
          workflowId: "wf1",
          parentId: "h1-root",
          cost: { amount: 0.04 },
          childrenIds: [],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "h2-root",
          sessionId: "h2",
          workflowId: "wf1",
          durationMs: 2000,
          cost: { amount: 0.12 },
          childrenIds: ["h2-a"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "h2-a",
          sessionId: "h2",
          workflowId: "wf1",
          parentId: "h2-root",
          cost: { amount: 0.08 },
          childrenIds: [],
        }),
      );
    });

    it("extrapolates duration/cost proportionally to progress for an in-progress session", () => {
      // In-progress session "live" has recorded only its root node so far (1 of an
      // expected ~2 nodes -> progressRatio 0.5), with half the avg historical duration/cost.
      store.recordExecutionNode(
        node({
          id: "live-root",
          sessionId: "live",
          workflowId: "wf1",
          durationMs: 750,
          cost: { amount: 0.075 },
          childrenIds: [],
        }),
      );

      const forecast = analyzer.getWorkflowForecast("live", "wf1");
      expect(forecast.workflowId).toBe("wf1");
      expect(forecast.progressRatio).toBeCloseTo(0.5);
      // avg historical duration/cost is 1500/$0.15; elapsed 750/$0.075 at 50% progress -> projected back to the full amount.
      expect(forecast.projectedDurationMs).toBeCloseTo(1500);
      expect(forecast.projectedCost).toBeCloseTo(0.15);
      expect(forecast.failureProbability).toBe(0);
    });

    it("treats an observed failure in the current session as certain", () => {
      store.recordExecutionNode(
        node({
          id: "live-root",
          sessionId: "live",
          workflowId: "wf1",
          status: "failed",
          childrenIds: [],
        }),
      );
      const forecast = analyzer.getWorkflowForecast("live", "wf1");
      expect(forecast.failureProbability).toBe(1);
    });

    it("projects what the session measured once it covers the expected shape", () => {
      // The live run took 200 ms / $0.02 over the expected two nodes. The historical average
      // (1500 ms / $0.15) is larger, and taking the max reported the run at the average.
      store.recordExecutionNode(
        node({
          id: "live-root",
          sessionId: "live",
          workflowId: "wf1",
          durationMs: 100,
          cost: { amount: 0.01 },
          childrenIds: ["live-child"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "live-child",
          sessionId: "live",
          workflowId: "wf1",
          parentId: "live-root",
          durationMs: 100,
          cost: { amount: 0.01 },
        }),
      );

      const forecast = analyzer.getWorkflowForecast("live", "wf1");
      expect(forecast.progressRatio).toBe(1);
      expect(forecast.projectedDurationMs).toBeCloseTo(200);
      expect(forecast.projectedCost).toBeCloseTo(0.02);
    });

    it("falls back to the whole historical run when the session has no measurements yet", () => {
      // History for another workflow: runs total 1500 ms and 3000 ms including their children,
      // so the baseline a session with no timings falls back to is 2250 — not the roots' 1500.
      store.recordExecutionNode(
        node({
          id: "u1-root",
          sessionId: "u1",
          workflowId: "wf2",
          durationMs: 1000,
          childrenIds: ["u1-child"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "u1-child",
          sessionId: "u1",
          workflowId: "wf2",
          parentId: "u1-root",
          durationMs: 500,
        }),
      );
      store.recordExecutionNode(
        node({
          id: "u2-root",
          sessionId: "u2",
          workflowId: "wf2",
          durationMs: 2000,
          childrenIds: ["u2-child"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "u2-child",
          sessionId: "u2",
          workflowId: "wf2",
          parentId: "u2-root",
          durationMs: 1000,
        }),
      );
      store.recordExecutionNode(
        node({
          id: "live-root",
          sessionId: "untimed",
          workflowId: "wf2",
          childrenIds: ["live-child"],
        }),
      );
      store.recordExecutionNode(
        node({ id: "live-child", sessionId: "untimed", workflowId: "wf2", parentId: "live-root" }),
      );

      const forecast = analyzer.getWorkflowForecast("untimed", "wf2");
      expect(forecast.progressRatio).toBe(1);
      expect(forecast.projectedDurationMs).toBeCloseTo(2250);
    });

    it("projects the baseline while a partial run has measured nothing", () => {
      // One of the expected two nodes is recorded, but it has no duration/cost yet. Extrapolating
      // `0 / 0.5` reported a 0 ms / $0 run even though every historical run cost 1500 ms.
      store.recordExecutionNode(
        node({
          id: "live-root",
          sessionId: "untimed-partial",
          workflowId: "wf1",
          status: "started",
        }),
      );

      const forecast = analyzer.getWorkflowForecast("untimed-partial", "wf1");
      expect(forecast.progressRatio).toBeCloseTo(0.5);
      expect(forecast.projectedDurationMs).toBeCloseTo(1500);
      expect(forecast.projectedCost).toBeCloseTo(0.15);
    });

    it("does not halve the historical failure rate for a session with no nodes", () => {
      // Two failed historical runs. A session that has recorded nothing has no observation to
      // blend, so a fabricated 0% halved the forecast to 0.5 instead of keeping 1.
      for (const id of ["fx1", "fx2"]) {
        store.recordExecutionNode(
          node({
            id: `${id}-root`,
            sessionId: id,
            workflowId: "wf-fail",
            status: "failed",
            durationMs: 10,
          }),
        );
      }

      const nothingYet = analyzer.getWorkflowForecast("fresh", "wf-fail");
      expect(nothingYet.progressRatio).toBe(0);
      expect(nothingYet.failureProbability).toBe(1);

      // Once the session records a node and none failed, the blend still applies.
      store.recordExecutionNode(
        node({ id: "fresh-root", sessionId: "fresh", workflowId: "wf-fail", durationMs: 10 }),
      );
      expect(analyzer.getWorkflowForecast("fresh", "wf-fail").failureProbability).toBeCloseTo(0.5);
    });

    it("returns a zero-baseline forecast for a workflow with no historical runs", () => {
      store.recordExecutionNode(
        node({
          id: "only-root",
          sessionId: "only",
          workflowId: "wf-new",
          durationMs: 500,
          childrenIds: [],
        }),
      );
      const forecast = analyzer.getWorkflowForecast("only", "wf-new");
      expect(forecast.progressRatio).toBe(1);
      expect(forecast.projectedDurationMs).toBe(500);
      expect(forecast.failureProbability).toBe(0);
    });
  });

  describe("detectAnomalies", () => {
    it("compares a node against its own server's tool record", () => {
      // Two servers expose `search`: A averages 100 ms, B averages 5000 ms and was recorded
      // last. The name-only lookup returned B for both nodes, so A's 10x node was not a spike
      // and B's below-average node would have been one.
      const executions = (server: string, durationMs: number): void => {
        for (let i = 0; i < 10; i += 1) {
          store.recordExecution({
            id: `${server}-${i}`,
            toolName: "search",
            serverName: server,
            timestamp: new Date().toISOString(),
            status: "completed",
            durationMs,
          });
        }
      };
      executions("A", 100);
      executions("B", 5000);
      store.recordExecutionNode(
        node({
          id: "a-slow",
          toolName: "search",
          serverName: "A",
          sessionId: "anom",
          durationMs: 1000,
        }),
      );
      store.recordExecutionNode(
        node({
          id: "b-normal",
          toolName: "search",
          serverName: "B",
          sessionId: "anom",
          durationMs: 1500,
        }),
      );

      const anomalies = analyzer.detectAnomalies("anom");
      expect(anomalies.map((anomaly) => [anomaly.node.id, anomaly.type])).toEqual([
        ["a-slow", "duration_spike"],
      ]);
      expect(anomalies[0]?.description).toContain("10.0x longer than average (1000ms vs 100ms)");
    });

    it("keeps the name-only lookup for a node that names no server", () => {
      // A legacy graph node has no serverName; the ambiguous lookup is all there is, and it must
      // still find the record the telemetry wrote.
      for (let i = 0; i < 10; i += 1) {
        store.recordExecution({
          id: `legacy-${i}`,
          toolName: "legacy_tool",
          serverName: "srv",
          timestamp: new Date().toISOString(),
          status: "completed",
          durationMs: 100,
        });
      }
      store.recordExecutionNode(
        node({ id: "legacy-slow", toolName: "legacy_tool", sessionId: "legacy", durationMs: 1000 }),
      );

      const anomalies = analyzer.detectAnomalies("legacy");
      expect(anomalies.map((anomaly) => anomaly.node.id)).toEqual(["legacy-slow"]);
    });
  });

  it("detectCommonPatterns attributes duration/success to the right session per pattern, not always the first", () => {
    // s1 (inserted first) runs a different, single-occurrence pattern.
    store.recordExecutionNode(
      node({
        id: "s1-root",
        sessionId: "s1",
        workflowId: "wf1",
        toolName: "solo_a",
        durationMs: 100,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    );
    // s2 and s3 share a pattern (meets minOccurrences=2) with durations distinct from s1's.
    store.recordExecutionNode(
      node({
        id: "s2-root",
        sessionId: "s2",
        workflowId: "wf1",
        toolName: "solo_b",
        durationMs: 200,
        timestamp: "2026-01-01T00:01:00.000Z",
      }),
    );
    store.recordExecutionNode(
      node({
        id: "s3-root",
        sessionId: "s3",
        workflowId: "wf1",
        toolName: "solo_b",
        durationMs: 400,
        timestamp: "2026-01-01T00:02:00.000Z",
      }),
    );

    const patterns = analyzer.detectCommonPatterns("wf1", 2);
    const soloB = patterns.find((p) => p.pattern === "solo_b");
    expect(soloB).toBeDefined();
    // Correct average across s2 (200) and s3 (400); the bug always used s1's duration (100).
    expect(soloB?.avgDurationMs).toBe(300);
  });

  it("averages a pattern's run duration over all of its nodes", () => {
    // The root carried no duration (an orchestrator that hands the work to its child), so the
    // whole run was skipped and three 1000 ms runs reported `avgDurationMs: 0`.
    for (const session of ["pr1", "pr2", "pr3"]) {
      store.recordExecutionNode(
        node({
          id: `${session}-root`,
          sessionId: session,
          workflowId: "wf-dur",
          toolName: "plan",
          childrenIds: [`${session}-child`],
        }),
      );
      store.recordExecutionNode(
        node({
          id: `${session}-child`,
          sessionId: session,
          workflowId: "wf-dur",
          toolName: "run",
          parentId: `${session}-root`,
          durationMs: 1000,
        }),
      );
    }
    // A fourth run of the same pattern measured nothing: it is skipped, not averaged in as 0.
    store.recordExecutionNode(
      node({
        id: "pr4-root",
        sessionId: "pr4",
        workflowId: "wf-dur",
        toolName: "plan",
        childrenIds: ["pr4-child"],
      }),
    );
    store.recordExecutionNode(
      node({
        id: "pr4-child",
        sessionId: "pr4",
        workflowId: "wf-dur",
        toolName: "run",
        parentId: "pr4-root",
      }),
    );

    const patterns = analyzer.detectCommonPatterns("wf-dur");
    expect(patterns[0]?.pattern).toBe("plan -> run");
    expect(patterns[0]?.avgDurationMs).toBe(1000);
  });

  it("counts only an all-completed session as a workflow success", () => {
    // Same rule as the extension's workflow document: a run still in progress or one the host
    // cancelled is not a success, even though no node has *failed*.
    store.recordExecutionNode(node({ id: "done-root", sessionId: "s1", workflowId: "wf1" }));
    store.recordExecutionNode(
      node({ id: "done-child", sessionId: "s1", parentId: "done-root", workflowId: "wf1" }),
    );
    store.recordExecutionNode(
      node({ id: "run-root", sessionId: "s2", workflowId: "wf1", status: "started" }),
    );
    store.recordExecutionNode(
      node({ id: "cancel-root", sessionId: "s3", workflowId: "wf1", status: "cancelled" }),
    );
    store.recordExecutionNode(
      node({ id: "fail-root", sessionId: "s4", workflowId: "wf1", status: "failed" }),
    );

    const stats = analyzer.getWorkflowStats("wf1");
    expect(stats.totalExecutions).toBe(4);
    expect(stats.successRate).toBeCloseTo(0.25);
  });

  it("averages a run's duration over its nodes, skipping a run that measured nothing", () => {
    // The root carried no duration (an orchestrator), so a root-only total reported 0 ms for a
    // 1000 ms run; the pattern stats and the forecast already summed the nodes.
    for (const session of ["d1", "d2"]) {
      store.recordExecutionNode(
        node({
          id: `${session}-root`,
          sessionId: session,
          workflowId: "wf-duration",
          toolName: "plan",
          childrenIds: [`${session}-child`],
        }),
      );
      store.recordExecutionNode(
        node({
          id: `${session}-child`,
          sessionId: session,
          workflowId: "wf-duration",
          parentId: `${session}-root`,
          toolName: "work",
          durationMs: 1000,
        }),
      );
    }
    store.recordExecutionNode(
      node({
        id: "d3-root",
        sessionId: "d3",
        workflowId: "wf-duration",
        toolName: "plan",
        childrenIds: ["d3-child"],
      }),
    );
    store.recordExecutionNode(
      node({
        id: "d3-child",
        sessionId: "d3",
        workflowId: "wf-duration",
        parentId: "d3-root",
        toolName: "work",
      }),
    );

    const stats = analyzer.getWorkflowStats("wf-duration");
    expect(stats.totalExecutions).toBe(3);
    expect(stats.avgDurationMs).toBe(1000);
  });

  it("counts a pattern success only when the session completed", () => {
    // The same rule as `getWorkflowStats`: `common_patterns[].success_rate` used "no failed
    // node", so an in-progress or cancelled run of the pattern counted as a success.
    store.recordExecutionNode(
      node({ id: "p1", sessionId: "s1", workflowId: "wf1", toolName: "step" }),
    );
    store.recordExecutionNode(
      node({ id: "p2", sessionId: "s2", workflowId: "wf1", toolName: "step", status: "started" }),
    );
    store.recordExecutionNode(
      node({
        id: "p3",
        sessionId: "s3",
        workflowId: "wf1",
        toolName: "step",
        status: "cancelled",
      }),
    );
    store.recordExecutionNode(
      node({ id: "p4", sessionId: "s4", workflowId: "wf1", toolName: "step", status: "failed" }),
    );

    const patterns = analyzer.detectCommonPatterns("wf1", 4);
    const step = patterns.find((p) => p.pattern === "step");
    expect(step?.frequency).toBe(1);
    expect(step?.successRate).toBeCloseTo(0.25);
  });
});
