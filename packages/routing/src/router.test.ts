import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import { GraphAnalyzer } from "@adaptivemcp/graph-analysis";
import { Router } from "./router.js";
import type { ToolExecutionEvent, ExecutionNode } from "@adaptivemcp/spec";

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

function record(
  store: MemoryStore,
  toolName: string,
  opts: { calls: number; failRate: number; durationMs: number; cost: number },
): void {
  store.ensureTool(toolName, "srv");
  for (let i = 0; i < opts.calls; i++) {
    const event: ToolExecutionEvent = {
      id: `${toolName}-${i}`,
      toolName,
      serverName: "srv",
      timestamp: new Date().toISOString(),
      durationMs: opts.durationMs,
      status: i < opts.calls * opts.failRate ? "failed" : "completed",
      cost: { amount: opts.cost, currency: "USD" },
    };
    store.recordExecution(event);
  }
}

/** Record `calls` events for one model, so per-model cells exist. */
function recordModel(
  store: MemoryStore,
  toolName: string,
  model: string,
  opts: { calls: number; fails?: number; durationMs: number; cost?: number },
): void {
  for (let i = 0; i < opts.calls; i++) {
    store.recordExecution({
      id: `${toolName}-${model}-${i}`,
      toolName,
      serverName: "srv",
      timestamp: new Date().toISOString(),
      durationMs: opts.durationMs,
      status: i < (opts.fails ?? 0) ? "failed" : "completed",
      model,
      cost: { amount: opts.cost ?? 0, currency: "USD" },
    });
  }
}

describe("@adaptivemcp/routing", () => {
  let store: MemoryStore;
  let router: Router;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
  });

  afterEach(() => store.close());

  it("does not route below minInvocations", () => {
    record(store, "deploy_service", { calls: 5, failRate: 0, durationMs: 1000, cost: 0.01 });
    router = new Router({ memory: store });
    router.routeTool("deploy_service");
    expect(store.getTool("deploy_service")?.recommendations).toHaveLength(0);
  });

  it("selects cheapest model for fast tools", () => {
    record(store, "search_customer", { calls: 40, failRate: 0, durationMs: 50, cost: 0.0003 });
    router = new Router({ memory: store });
    router.routeTool("search_customer");
    const recs = store.getTool("search_customer")?.recommendations ?? [];
    const model = recs.find((r) => r.type === "model");
    expect(model?.payload).toEqual({ model: "gpt-5-mini" });
  });

  it("still recommends the cheapest model when every model costs more than baseline", () => {
    // The fast-tool branch filtered to `costWeight <= 1`; a catalog whose cheapest model sits
    // above baseline matched nothing, and routing silently emitted no recommendation at all.
    record(store, "search_customer", { calls: 40, failRate: 0, durationMs: 50, cost: 0.0003 });
    router = new Router({
      memory: store,
      models: [{ id: "pricey", costWeight: 2, latencyWeight: 1 }],
    });
    router.routeTool("search_customer");

    const model = store.getTool("search_customer")?.recommendations.find((r) => r.type === "model");
    expect(model?.payload).toEqual({ model: "pricey" });
  });

  it("may upgrade model for slow tools", () => {
    record(store, "deploy_service", { calls: 40, failRate: 0, durationMs: 900, cost: 0.0021 });
    router = new Router({ memory: store });
    router.routeTool("deploy_service");
    const model = store.getTool("deploy_service")?.recommendations.find((r) => r.type === "model");
    expect(model?.payload).toEqual({ model: "gpt-5" });
  });

  it("emits a budget warning when approaching the limit", () => {
    record(store, "deploy_service", { calls: 40, failRate: 0, durationMs: 900, cost: 0.05 });
    router = new Router({ memory: store, budget: { perToolLimit: 2.2 } });
    router.routeTool("deploy_service");
    const budget = store
      .getTool("deploy_service")
      ?.recommendations.find((r) => r.type === "routing");
    expect(budget?.payload).toMatchObject({ status: "approaching_budget" });
  });

  it("carries the policy's currency into the budget recommendation", () => {
    // Recorded costs carry a currency per event, and the view had to assume USD. A policy that
    // declares the unit labels its warning with it; an undeclared one stays silent so a reader
    // keeps its historical default.
    record(store, "deploy_service", { calls: 12, failRate: 0, durationMs: 10, cost: 0.09 });
    router = new Router({ memory: store, budget: { perToolLimit: 1, currency: "EUR" } });
    router.routeTool("deploy_service");
    const eur = store.getTool("deploy_service")?.recommendations.find((r) => r.type === "routing");
    expect(eur?.payload).toMatchObject({ perToolLimit: 1, currency: "EUR" });

    store.clearRecommendations("deploy_service", "routing");
    router = new Router({ memory: store, budget: { perToolLimit: 1 } });
    router.routeTool("deploy_service");
    const undeclared = store
      .getTool("deploy_service")
      ?.recommendations.find((r) => r.type === "routing");
    expect(undeclared?.payload).not.toHaveProperty("currency");
  });

  it("warns about a budget below the sample floor, where the money is already gone", () => {
    // Three $1.00 calls against a $1.00 budget produced no warning at all: the whole budget check
    // sat behind `minInvocations` (10), which exists so the *model* heuristics have samples. A few
    // expensive calls are exactly what a budget guard must catch.
    record(store, "deploy_service", { calls: 3, failRate: 0, durationMs: 10, cost: 1 });
    router = new Router({ memory: store, budget: { perToolLimit: 1 } });
    router.routeTool("deploy_service");

    const record_ = store.getTool("deploy_service");
    expect(record_?.stats.invocations).toBe(3);
    expect(record_?.stats.totalCost).toBe(3);
    const budget = record_?.recommendations.find((r) => r.type === "routing");
    expect(budget?.payload).toMatchObject({ perToolLimit: 1, spent: 3, status: "over_budget" });
    // The model recommendation stays behind the sample floor: it is advice, not a guard.
    expect(record_?.recommendations.some((r) => r.type === "model")).toBe(false);
  });

  it("prefers the model with the best observed record over the static heuristic", () => {
    recordModel(store, "search_customer", "local/qwen3-8b", { calls: 12, durationMs: 100 });
    recordModel(store, "search_customer", "cloud/large", { calls: 12, durationMs: 900 });
    router = new Router({ memory: store, minInvocations: 10 });

    router.routeTool("search_customer", "srv");

    const rec = store
      .getTool("search_customer", "srv")
      ?.recommendations.find((r) => r.type === "model");
    expect(rec?.payload).toEqual({ model: "local/qwen3-8b" });
    expect(rec?.rationale).toContain("12 calls");
    expect(rec?.rationale).toContain("local/qwen3-8b");
  });

  it("prefers reliability over speed", () => {
    recordModel(store, "search_customer", "local/fast", { calls: 12, fails: 3, durationMs: 50 });
    recordModel(store, "search_customer", "cloud/slow", { calls: 12, durationMs: 900 });
    router = new Router({ memory: store, minInvocations: 10 });

    router.routeTool("search_customer", "srv");

    const rec = store
      .getTool("search_customer", "srv")
      ?.recommendations.find((r) => r.type === "model");
    expect(rec?.payload).toEqual({ model: "cloud/slow" });
  });

  it("falls back to the cost/latency heuristic when no model has enough samples", () => {
    for (const model of ["a", "b", "c", "d"]) {
      recordModel(store, "search_customer", model, { calls: 3, durationMs: 50 });
    }
    router = new Router({ memory: store, minInvocations: 10, minModelInvocations: 5 });

    router.routeTool("search_customer", "srv");

    const rec = store
      .getTool("search_customer", "srv")
      ?.recommendations.find((r) => r.type === "model");
    // 12 calls in total (enough for the tool), 3 per model (not enough to choose by).
    expect(rec?.payload).toEqual({ model: "gpt-5-mini" });
  });

  it("emits an over_budget warning when the limit is exceeded", () => {
    record(store, "deploy_service", { calls: 40, failRate: 0, durationMs: 900, cost: 0.05 });
    router = new Router({ memory: store, budget: { perToolLimit: 1 } });
    router.routeTool("deploy_service");
    const budget = store
      .getTool("deploy_service")
      ?.recommendations.find((r) => r.type === "routing");
    expect(budget?.payload).toMatchObject({ status: "over_budget" });
  });

  it("enforces perServerLimit across a server's tools", () => {
    // `perServerLimit` was declared and documented ("warn ... when a tool or server is
    // approaching or over its cost budget") but read by nothing: only the per-tool limit was
    // enforced, so a server organised as many cheap tools overspent with no warning.
    record(store, "read_a", { calls: 40, failRate: 0, durationMs: 50, cost: 0.01 }); // 0.40
    record(store, "read_b", { calls: 40, failRate: 0, durationMs: 50, cost: 0.01 }); // 0.40
    router = new Router({ memory: store, budget: { perServerLimit: 0.6 } });
    router.routeTool("read_a", "srv");

    const recs = store.getTool("read_a", "srv")?.recommendations ?? [];
    const server = recs.find(
      (r) =>
        r.type === "routing" && (r.payload as { perServerLimit?: number }).perServerLimit === 0.6,
    );
    expect(server?.payload).toMatchObject({ perServerLimit: 0.6, status: "over_budget" });
    expect((server?.payload as { spent: number }).spent).toBeCloseTo(0.8);
    // Neither tool is near a per-tool limit, because none was configured.
    expect(recs.some((r) => r.type === "routing" && "perToolLimit" in (r.payload as object))).toBe(
      false,
    );
  });

  it("warns when a server approaches its budget without crossing it", () => {
    record(store, "read_a", { calls: 40, failRate: 0, durationMs: 50, cost: 0.01 }); // 0.40
    record(store, "read_b", { calls: 40, failRate: 0, durationMs: 50, cost: 0.01 }); // 0.40
    router = new Router({ memory: store, budget: { perServerLimit: 1 } });
    router.routeTool("read_b", "srv");

    const server = store
      .getTool("read_b", "srv")
      ?.recommendations.find(
        (r) =>
          r.type === "routing" && (r.payload as { perServerLimit?: number }).perServerLimit === 1,
      );
    expect(server?.payload).toMatchObject({ status: "approaching_budget" });
  });

  it("emits both warnings when a tool and its server are over budget", () => {
    record(store, "expensive", { calls: 40, failRate: 0, durationMs: 50, cost: 0.1 }); // 4.00
    record(store, "cheap", { calls: 40, failRate: 0, durationMs: 50, cost: 0.001 }); // 0.04
    router = new Router({ memory: store, budget: { perToolLimit: 2, perServerLimit: 3 } });
    router.routeTool("expensive", "srv");

    const recs = store.getTool("expensive", "srv")?.recommendations ?? [];
    expect(recs.some((r) => "perToolLimit" in (r.payload as object))).toBe(true);
    expect(recs.some((r) => "perServerLimit" in (r.payload as object))).toBe(true);
  });

  it("does not apply a server budget to a tool with no server", () => {
    store.ensureTool("loose");
    for (let i = 0; i < 40; i++) {
      store.recordExecution({
        id: `loose-${i}`,
        toolName: "loose",
        timestamp: new Date().toISOString(),
        durationMs: 50,
        status: "completed",
        cost: { amount: 1, currency: "USD" },
      });
    }
    router = new Router({ memory: store, budget: { perServerLimit: 0.5 } });
    router.routeTool("loose");

    const recs = store.getTool("loose")?.recommendations ?? [];
    expect(recs.some((r) => "perServerLimit" in (r.payload as object))).toBe(false);
  });

  it("does not call a zero limit over budget for a tool that has spent nothing", () => {
    // `spent >= limit * 0.8` is true for every tool when the limit is 0, so every tool — including
    // one that never ran — was told it was over budget. A zero limit allows no spend, so it must
    // warn on the first cent, not on zero.
    store.ensureTool("never_ran", "srv");
    router = new Router({ memory: store, budget: { perToolLimit: 0 } });
    router.routeTool("never_ran", "srv");

    const recs = store.getTool("never_ran", "srv")?.recommendations ?? [];
    expect(recs.some((r) => r.type === "routing")).toBe(false);
  });

  it("warns on the first cent spent against a zero limit", () => {
    record(store, "spender", { calls: 1, failRate: 0, durationMs: 10, cost: 0.01 });
    router = new Router({ memory: store, budget: { perToolLimit: 0 } });
    router.routeTool("spender", "srv");

    const budget = store
      .getTool("spender", "srv")
      ?.recommendations.find((r) => r.type === "routing");
    expect(budget?.payload).toMatchObject({ perToolLimit: 0, spent: 0.01, status: "over_budget" });
  });

  it("ignores a negative limit instead of calling a spender over budget", () => {
    record(store, "spent_tool", { calls: 40, failRate: 0, durationMs: 50, cost: 0.05 }); // 2.00
    router = new Router({ memory: store, budget: { perToolLimit: -1, perServerLimit: -1 } });
    router.routeTool("spent_tool", "srv");

    const recs = store.getTool("spent_tool", "srv")?.recommendations ?? [];
    expect(recs.some((r) => r.type === "routing")).toBe(false);
  });

  it("does not warn a zero-spend server under a zero server limit", () => {
    store.ensureTool("quiet_a", "srv");
    store.ensureTool("quiet_b", "srv");
    router = new Router({ memory: store, budget: { perServerLimit: 0 } });
    router.routeTool("quiet_a", "srv");

    const recs = store.getTool("quiet_a", "srv")?.recommendations ?? [];
    expect(recs.some((r) => r.type === "routing")).toBe(false);
  });

  it("routeAll processes every tool", () => {
    record(store, "a", { calls: 40, failRate: 0, durationMs: 50, cost: 0.0003 });
    record(store, "b", { calls: 40, failRate: 0, durationMs: 900, cost: 0.0021 });
    router = new Router({ memory: store });
    router.routeAll();
    expect(store.getTool("a")?.recommendations.some((r) => r.type === "model")).toBe(true);
    expect(store.getTool("b")?.recommendations.some((r) => r.type === "model")).toBe(true);
  });

  describe("routeByPosition (Phase 10.5)", () => {
    it("gives the leaf the cheapest model and the critical-path node the lowest-latency model", () => {
      // root -> branch (critical path, slow) ; root -> leaf (short, no children)
      store.recordExecutionNode(
        node({
          id: "root",
          toolName: "root_tool",
          durationMs: 10,
          childrenIds: ["branch", "leaf"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "branch",
          toolName: "branch_tool",
          parentId: "root",
          durationMs: 5000,
          childrenIds: [],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "leaf",
          toolName: "leaf_tool",
          parentId: "root",
          durationMs: 10,
          childrenIds: [],
        }),
      );

      router = new Router({ memory: store });
      const analyzer = new GraphAnalyzer(store);
      const routings = router.routeByPosition("s1", analyzer);

      const branchRouting = routings.find((r) => r.nodeId === "branch");
      const leafRouting = routings.find((r) => r.nodeId === "leaf");
      expect(branchRouting?.position).toBe("critical_path");
      expect(branchRouting?.recommendedModel.id).toBe("gpt-5"); // lowest latencyWeight (0.6) among defaults
      expect(leafRouting?.position).toBe("leaf");
      expect(leafRouting?.recommendedModel.id).toBe("gpt-5-mini"); // lowest costWeight (1) among defaults
    });

    it("returns no advice when no models are configured", () => {
      // With an empty list both picks are undefined; a node with `recommendedModel: undefined`
      // would break the declared return type and give the caller nothing usable.
      store.recordExecutionNode(node({ id: "leaf", toolName: "leaf_tool" }));
      router = new Router({ memory: store, models: [] });

      expect(router.routeByPosition("s1", new GraphAnalyzer(store))).toEqual([]);
    });

    it("returns an empty array for a session with no recorded nodes", () => {
      router = new Router({ memory: store });
      const analyzer = new GraphAnalyzer(store);
      expect(router.routeByPosition("nope", analyzer)).toEqual([]);
    });
  });
});
