import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import type { ExecutionNode } from "@adaptivemcp/spec";
import { GraphAnalyzer } from "./analyzer.js";
import { IncrementalGraphAnalyzer } from "./incremental-analyzer.js";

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

describe("@adaptivemcp/graph-analysis IncrementalGraphAnalyzer", () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
    store.recordExecutionNode(node({ id: "root", durationMs: 100, childrenIds: ["a"] }));
    store.recordExecutionNode(
      node({ id: "a", parentId: "root", durationMs: 200, childrenIds: [] }),
    );
  });

  afterEach(() => store.close());

  it("returns cached results without re-querying memory within the cache window", () => {
    const analyzer = new IncrementalGraphAnalyzer(store, { maxCacheAgeMs: 60_000 });
    const spy = vi.spyOn(store, "getNodesBySession");

    analyzer.getCriticalPath("s1");
    analyzer.getCriticalPath("s1");
    analyzer.getBottlenecks("s1");

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("re-queries after invalidate() is called", () => {
    const analyzer = new IncrementalGraphAnalyzer(store, { maxCacheAgeMs: 60_000 });
    const spy = vi.spyOn(store, "getNodesBySession");

    analyzer.getCriticalPath("s1");
    analyzer.invalidate("s1");
    analyzer.getCriticalPath("s1");

    // Invalidate itself resolves the session's workflow (one query), then the next read must
    // re-query rather than serve the dropped cache.
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("drops the workflow cache when a session that belongs to it is written", () => {
    // Nodes added to a session also change its workflow, and the workflow cache is a pre-write
    // snapshot keyed by the workflow id. Invalidating only the session id left `getWorkflowStats`
    // reporting the old total for the rest of the TTL — exactly the "invalidate after the write"
    // the class documents.
    // The fixture nodes carry no workflow id, so seed a workflow explicitly.
    store.recordExecutionNode(
      node({ id: "w1", sessionId: "run-a", workflowId: "wf1", durationMs: 10 }),
    );
    const analyzer = new IncrementalGraphAnalyzer(store, { maxCacheAgeMs: 60_000 });
    expect(analyzer.getWorkflowStats("wf1").totalExecutions).toBe(1);

    store.recordExecutionNode(
      node({ id: "w2", sessionId: "run-b", workflowId: "wf1", durationMs: 10 }),
    );
    analyzer.invalidate("run-b");

    expect(analyzer.getWorkflowStats("wf1").totalExecutions).toBe(2);
  });

  it("re-queries after maxCacheAgeMs elapses", () => {
    vi.useFakeTimers();
    try {
      const analyzer = new IncrementalGraphAnalyzer(store, { maxCacheAgeMs: 1000 });
      const spy = vi.spyOn(store, "getNodesBySession");

      analyzer.getCriticalPath("s1");
      vi.advanceTimersByTime(1500);
      analyzer.getCriticalPath("s1");

      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("produces identical results to the stateless GraphAnalyzer for the same data", () => {
    const stateless = new GraphAnalyzer(store);
    const incremental = new IncrementalGraphAnalyzer(store);

    expect(incremental.getCriticalPath("s1")).toEqual(stateless.getCriticalPath("s1"));
    expect(incremental.getBottlenecks("s1")).toEqual(stateless.getBottlenecks("s1"));
    expect(incremental.getFanOutAnalysis("s1")).toEqual(stateless.getFanOutAnalysis("s1"));
    expect(incremental.getCostBreakdown("s1")).toEqual(stateless.getCostBreakdown("s1"));
  });
});
