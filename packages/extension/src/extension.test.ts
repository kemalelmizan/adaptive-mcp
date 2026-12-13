import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import {
  ExtensionController,
  groupMetricCells,
  renderToolsMetadata,
  toDocument,
  toToolMetadataView,
  toYaml,
  toolMetricKey,
} from "./index.js";
import { SPEC_VERSION } from "@adaptivemcp/spec";
import type { ExecutionNode } from "@adaptivemcp/spec";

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

describe("@adaptivemcp/extension", () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
  });

  afterEach(() => store.close());

  it("toToolMetadataView projects a record into the YAML shape", () => {
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    store.addInsight({
      toolName: "deploy_service",
      key: "observed_failure_rate",
      value: 0.2,
      confidence: 0.9,
      source: "evaluation",
      observedAt: new Date().toISOString(),
    });
    const view = toToolMetadataView(store.getTool("deploy_service")!);
    expect(view.name).toBe("deploy_service");
    expect(view.annotation.risk).toBe("high");
    expect(view.insights.observed_failure_rate?.value).toBe(0.2);
    expect(view.stats.failure_rate).toBe(0);
  });

  it("labels a budget with the currency the policy declared", () => {
    // Recorded costs carry their own currency, and the projection hard-coded "USD": a EUR budget
    // was published as a dollar one. The routing recommendation now carries the policy's unit;
    // a legacy payload without one keeps the historical default.
    const addBudget = (currency?: string): void => {
      store.ensureTool("deploy_service", "srv");
      store.addRecommendation({
        toolName: "deploy_service",
        serverName: "srv",
        type: "routing",
        payload: {
          perToolLimit: 5,
          spent: 4,
          status: "approaching_budget",
          ...(currency ? { currency } : {}),
        },
        rationale: "budget",
        confidence: 0.9,
        generatedAt: new Date().toISOString(),
      });
    };

    addBudget("EUR");
    const eur = toToolMetadataView(store.getTool("deploy_service", "srv")!);
    expect(eur.annotation.budget).toEqual({ limit: 5, currency: "EUR" });

    store.clearRecommendations("deploy_service", "routing");
    addBudget();
    const legacy = toToolMetadataView(store.getTool("deploy_service", "srv")!);
    expect(legacy.annotation.budget).toEqual({ limit: 5, currency: "USD" });
  });

  it("carries an insight's observedAt and sampleSize into the view", () => {
    // The view is the published artifact, and it dropped both: a client could see a duration
    // average but not that it came from seven observations — the same divisor problem
    // `stats.duration_count` exists to solve. A record from before `sampleSize` existed omits it
    // rather than pretending to a count.
    store.ensureTool("deploy_service", "srv");
    const observedAt = "2026-12-13T00:00:00.000Z";
    store.addInsight({
      toolName: "deploy_service",
      serverName: "srv",
      key: "avg_duration_ms",
      value: 200,
      confidence: 0.6,
      source: "telemetry",
      observedAt,
      sampleSize: 7,
    });
    store.addInsight({
      toolName: "deploy_service",
      serverName: "srv",
      key: "legacy_value",
      value: 1,
      confidence: 0.5,
      source: "evaluation",
      observedAt,
    });

    const view = toToolMetadataView(store.getTool("deploy_service", "srv")!);
    expect(view.insights.avg_duration_ms).toEqual({
      value: 200,
      confidence: 0.6,
      source: "telemetry",
      observedAt,
      sampleSize: 7,
    });
    expect(view.insights.legacy_value).not.toHaveProperty("sampleSize");
  });

  it("promotes a `sampling` recommendation into annotation.sampling", () => {
    store.ensureTool("flaky_tool", "srv");
    store.addRecommendation({
      toolName: "flaky_tool",
      serverName: "srv",
      type: "sampling",
      payload: { temperature: 0.4, topP: 0.7 },
      rationale: "moderate observed failure rate",
      confidence: 0.8,
      generatedAt: new Date().toISOString(),
    });
    const view = toToolMetadataView(store.getTool("flaky_tool")!);
    expect(view.annotation.sampling).toEqual({ temperature: 0.4, topP: 0.7 });
  });

  it("omits annotation.sampling when there is no `sampling` recommendation", () => {
    store.ensureTool("healthy_tool", "srv");
    const view = toToolMetadataView(store.getTool("healthy_tool")!);
    expect(view.annotation.sampling).toBeUndefined();
  });

  it("projects metric cells into the view's metrics map", () => {
    store.recordExecution({
      id: "e1",
      toolName: "deploy_service",
      serverName: "srv",
      timestamp: new Date().toISOString(),
      status: "completed",
      durationMs: 120,
      model: "qwen",
      decoding: { profile: "deterministic", resolverVersion: "1.0.0", resolved: {} },
      usage: { inputTokens: 10, outputTokens: 5 },
      attempts: 2,
    });

    const controller = new ExtensionController({ memory: store });
    const tool = controller.view().tools.find((t) => t.name === "deploy_service")!;
    expect(tool.metrics?.["all"]).toMatchObject({
      invocations: 1,
      failures: 0,
      retry_rate: 1,
      duration_count: 1,
      avg_duration_ms: 120,
      avg_input_tokens: 10,
      avg_output_tokens: 5,
    });
    expect(tool.metrics?.["all decoding=deterministic@qwen/1.0.0"]?.invocations).toBe(1);
    expect(Object.keys(tool.metrics ?? {}).some((key) => key.startsWith("hour:"))).toBe(true);
  });

  it("keeps cells apart when they differ in a dimension the label did not name", () => {
    // Context loads are metric cells carrying `contextItem`/`contextKind`; the label only named
    // model/decoding, so every context cell collapsed to "all" and the last one won.
    store.recordContext({ item: "readme", kind: "guide", sessionId: "s1", tokens: 10 });
    store.recordContext({ item: "spec", kind: "doc", sessionId: "s1", tokens: 20 });

    const grouped = groupMetricCells(store.metricCells());
    const labels = Object.keys(grouped[toolMetricKey("context", "context")] ?? {}).sort();

    expect(labels).toEqual([
      "all contextItem=readme contextKind=guide",
      "all contextItem=spec contextKind=doc",
    ]);
  });

  it("aggregateViews merges stores and de-duplicates on (tool, server)", () => {
    const a = new MemoryStore({ path: ":memory:" });
    const b = new MemoryStore({ path: ":memory:" });
    try {
      a.setAnnotation({ toolName: "deploy", serverName: "srv-a", owner: "team-a" });
      b.setAnnotation({ toolName: "deploy", serverName: "srv-b", owner: "team-b" });
      b.setAnnotation({ toolName: "deploy", serverName: "srv-a", owner: "ignored" });
      b.recordExecution({
        id: "e1",
        toolName: "search",
        serverName: "srv-b",
        timestamp: new Date().toISOString(),
        status: "completed",
        durationMs: 5,
      });

      const doc = ExtensionController.aggregateViews([a, b]);
      expect(doc.tools.map((t) => `${t.name}@${t.server}`).sort()).toEqual([
        "deploy@srv-a",
        "deploy@srv-b",
        "search@srv-b",
      ]);
      // First store wins for a duplicated (tool, server).
      expect(
        doc.tools.find((t) => t.name === "deploy" && t.server === "srv-a")?.annotation.owner,
      ).toBe("team-a");
      // Metrics are merged too.
      expect(doc.tools.find((t) => t.name === "search")?.metrics?.["all"]?.invocations).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });

  it("exposes the duration sample behind both averages", () => {
    // `avg_duration_ms` is over the observations that carried a duration; without the divisor a
    // client could not tell a 2-observation average from a 200-observation one.
    const base = {
      toolName: "deploy_service",
      serverName: "srv",
      timestamp: new Date().toISOString(),
      status: "completed" as const,
    };
    store.recordExecution({ ...base, id: "t1", durationMs: 100 });
    store.recordExecution({ ...base, id: "t2", durationMs: 300 });
    store.recordExecution({ ...base, id: "t3" }); // reported without a duration

    const tool = new ExtensionController({ memory: store }).view().tools[0]!;
    expect(tool.stats.invocations).toBe(3);
    expect(tool.stats.duration_count).toBe(2);
    expect(tool.stats.avg_duration_ms).toBe(200);
    expect(tool.metrics?.["all"]?.duration_count).toBe(2);
    expect(tool.metrics?.["all"]?.avg_duration_ms).toBe(200);
  });

  it("falls back to every invocation for a legacy record without a duration count", () => {
    const legacy = {
      toolName: "old_tool",
      annotation: { toolName: "old_tool" },
      insights: [],
      recommendations: [],
      stats: {
        invocations: 5,
        failures: 0,
        failureRate: 0,
        avgDurationMs: 100,
        totalCost: 0,
        lastObservedAt: null,
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const view = toToolMetadataView(legacy as never);
    expect(view.stats.duration_count).toBe(5);
    expect(view.stats.avg_duration_ms).toBe(100);
  });

  it("takes a duplicated record's metric cells from the store whose record won", () => {
    // Cells were merged per label across stores after the record itself had been de-duplicated,
    // so the view could pair store A's stats with store B's model cell.
    const a = new MemoryStore({ path: ":memory:" });
    const b = new MemoryStore({ path: ":memory:" });
    const record = (store: MemoryStore, count: number, model: string): void => {
      for (let i = 0; i < count; i += 1) {
        store.recordExecution({
          id: `${model}-${i}`,
          toolName: "deploy",
          serverName: "srv",
          timestamp: new Date().toISOString(),
          status: "completed",
          durationMs: 5,
          model,
        });
      }
    };
    try {
      record(a, 1, "local");
      record(b, 2, "cloud");

      const doc = ExtensionController.aggregateViews([a, b]);
      const tool = doc.tools.find((candidate) => candidate.name === "deploy")!;

      expect(tool.stats.invocations).toBe(1);
      expect(tool.metrics?.all?.invocations).toBe(1);
      expect(tool.metrics?.["all model=local"]?.invocations).toBe(1);
      // The discarded store's cells must not be paired with the winning record.
      expect(tool.metrics?.["all model=cloud"]).toBeUndefined();
    } finally {
      a.close();
      b.close();
    }
  });

  it("keeps two (tool, server) pairs whose joined names collide", () => {
    // `${tool}::${server}` is "a::b::c" for both of these, so the second record was silently
    // deduplicated away; the composite key separates the names with a NUL.
    const a = new MemoryStore({ path: ":memory:" });
    const b = new MemoryStore({ path: ":memory:" });
    try {
      a.setAnnotation({ toolName: "a", serverName: "b::c", owner: "first" });
      b.setAnnotation({ toolName: "a::b", serverName: "c", owner: "second" });

      const doc = ExtensionController.aggregateViews([a, b]);
      expect(doc.tools.map((tool) => `${tool.name}@${tool.server}`).sort()).toEqual([
        "a::b@c",
        "a@b::c",
      ]);
    } finally {
      a.close();
      b.close();
    }
  });

  it("renderToolsMetadata wraps tools with version + timestamp", () => {
    store.ensureTool("search_customer", "crm");
    const doc = renderToolsMetadata(store.allTools(), SPEC_VERSION);
    expect(doc.version).toBe(SPEC_VERSION);
    expect(doc.tools).toHaveLength(1);
    expect(doc.generated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("toYaml is stable and round-trips", () => {
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    const doc = renderToolsMetadata(store.allTools(), SPEC_VERSION);
    const text = toYaml(doc);
    expect(text).toContain("name: deploy_service");
    expect(text).toContain("risk: high");
    // Re-rendering the same store yields identical tool projection (ignoring the
    // render timestamp and etag, which are intentionally regenerated each call).
    const stripVolatile = (s: string) =>
      s.replace(/generated_at:.*\n/, "").replace(/etag:.*\n/, "");
    expect(stripVolatile(toYaml(renderToolsMetadata(store.allTools(), SPEC_VERSION)))).toBe(
      stripVolatile(text),
    );
  });

  it("controller exposes the spec-compliant resource URI", () => {
    const controller = new ExtensionController({ memory: store });
    expect(controller.resourceUri()).toBe("dev.adaptivemcp://tools-metadata");
  });

  it("controller.sync derives the view and resourceText matches the YAML", () => {
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    const controller = new ExtensionController({ memory: store });
    const doc = controller.sync();
    expect(doc.tools).toHaveLength(1);
    expect(controller.resourceText()).toContain("name: deploy_service");
  });

  it("controller.annotate writes into the store and re-syncs", () => {
    store.ensureTool("deploy_service", "srv");
    const controller = new ExtensionController({ memory: store });
    controller.annotate("deploy_service", { toolName: "deploy_service", risk: "high" });
    expect(store.getTool("deploy_service")?.annotation.risk).toBe("high");
    expect(controller.resourceText()).toContain("risk: high");
  });

  it("renderToolsMetadata emits a stable etag over its content", () => {
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    const doc = renderToolsMetadata(store.allTools(), SPEC_VERSION);
    expect(doc.etag).toMatch(/^[0-9a-f]{40}$/);
    // Same content (ignoring generated_at) yields the same etag.
    const doc2 = renderToolsMetadata(store.allTools(), SPEC_VERSION);
    expect(doc2.etag).toBe(doc.etag);
  });

  it("toDocument serializes YAML by default and JSON on request", () => {
    store.ensureTool("deploy_service", "srv");
    const doc = renderToolsMetadata(store.allTools(), SPEC_VERSION);
    expect(toDocument(doc, "application/yaml")).toContain("name: deploy_service");
    const json = toDocument(doc, "application/json");
    expect(json).toContain('"name": "deploy_service"');
    expect(JSON.parse(json).etag).toBe(doc.etag);
  });

  it("controller exposes the report_observation tool definition", () => {
    const controller = new ExtensionController({ memory: store });
    const tool = controller.reportObservationTool();
    expect(tool.name).toBe("report_observation");
    const properties = tool.inputSchema.properties as Record<string, { type: string }>;
    expect(properties.tool?.type).toBe("string");
    expect(tool.inputSchema.required).toContain("tool");
    expect(tool.inputSchema.required).toContain("status");
    expect(tool.inputSchema.required).toContain("timestamp");
    expect(properties.client_id).toBeDefined();
  });

  it("reportObservation folds a valid report and updates stats", () => {
    store.ensureTool("deploy_service", "srv");
    const controller = new ExtensionController({ memory: store });
    const res = controller.reportObservation({
      tool: "deploy_service",
      status: "failure",
      duration_ms: 1200,
      cost: 0.5,
      timestamp: "2026-07-19T10:00:00Z",
      client_id: "client-a",
    });
    expect(res.accepted).toBe(true);
    const rec = store.getTool("deploy_service")!;
    expect(rec.stats.invocations).toBe(1);
    expect(rec.stats.failures).toBe(1);
    expect(rec.stats.lastObservedAt).toBe("2026-07-19T10:00:00.000Z");
    expect(rec.stats.totalCost).toBe(0.5);
  });

  it("reportObservation drops invalid fields and substitutes bad timestamp", () => {
    store.ensureTool("search_customer", "crm");
    const controller = new ExtensionController({ memory: store });
    const res = controller.reportObservation({
      tool: "search_customer",
      status: "success",
      duration_ms: -5, // invalid → dropped
      cost: -1, // invalid → dropped
      timestamp: "not-a-date", // invalid → now
    });
    expect(res.accepted).toBe(true);
    const rec = store.getTool("search_customer")!;
    expect(rec.stats.invocations).toBe(1);
    expect(rec.stats.totalCost).toBe(0);
    expect(rec.stats.lastObservedAt).not.toBe("not-a-date");
  });

  it("reportObservation is a no-op when foldReports is false", () => {
    store.ensureTool("deploy_service", "srv");
    const controller = new ExtensionController({ memory: store });
    const res = controller.reportObservation({
      tool: "deploy_service",
      status: "success",
      timestamp: "2026-07-19T10:00:00Z",
      foldReports: false,
    });
    expect(res.accepted).toBe(false);
    expect(store.getTool("deploy_service")!.stats.invocations).toBe(0);
  });

  it("ends a cyclic graph walk instead of overflowing the stack", () => {
    // A node that lists an ancestor as its child is malformed but storable; the critical-path
    // walk recursed until `RangeError: Maximum call stack size exceeded` (the analyzer's twin
    // has the `onPath` guard this copy lacked).
    store.recordExecutionNode(
      node({ id: "a", toolName: "alpha", sessionId: "s1", durationMs: 1, childrenIds: ["b"] }),
    );
    store.recordExecutionNode(
      node({
        id: "b",
        toolName: "beta",
        sessionId: "s1",
        parentId: "a",
        durationMs: 1,
        childrenIds: ["a"],
      }),
    );
    const controller = new ExtensionController({ memory: store });

    const doc = JSON.parse(
      controller.graphInsightsResourceText("s1", "application/json") as string,
    ) as { critical_path: string[]; total_nodes: number };

    expect(doc.critical_path).toEqual(["alpha", "beta"]);
    expect(doc.total_nodes).toBe(2);
  });

  describe("graph resource ETags (Phase 9.3)", () => {
    it.each([
      [
        "executionGraphResourceText",
        (c: ExtensionController) => c.executionGraphResourceText("s1", "application/json"),
      ],
      [
        "workflowGraphResourceText",
        (c: ExtensionController) => c.workflowGraphResourceText("wf1", "application/json"),
      ],
      [
        "graphInsightsResourceText",
        (c: ExtensionController) => c.graphInsightsResourceText("s1", "application/json"),
      ],
    ] as const)("%s computes a real, stable etag for unchanged data", (_name, call) => {
      store.recordExecutionNode(node({ id: "root", workflowId: "wf1" }));
      const controller = new ExtensionController({ memory: store });

      const first = call(controller);
      const second = call(controller);
      if (typeof first !== "string" || typeof second !== "string")
        throw new Error("expected documents");

      const etagA = (JSON.parse(first) as { etag: string }).etag;
      const etagB = (JSON.parse(second) as { etag: string }).etag;
      expect(etagA).toBeTruthy();
      expect(etagA).toBe(etagB);
    });

    it.each([
      [
        "executionGraphResourceText",
        (c: ExtensionController, opts: { ifNoneMatch?: string }) =>
          c.executionGraphResourceText("s1", "application/json", opts),
      ],
      [
        "workflowGraphResourceText",
        (c: ExtensionController, opts: { ifNoneMatch?: string }) =>
          c.workflowGraphResourceText("wf1", "application/json", opts),
      ],
      [
        "graphInsightsResourceText",
        (c: ExtensionController, opts: { ifNoneMatch?: string }) =>
          c.graphInsightsResourceText("s1", "application/json", opts),
      ],
    ] as const)(
      "%s returns notModified when ifNoneMatch matches, full doc when stale",
      (_name, call) => {
        store.recordExecutionNode(node({ id: "root", workflowId: "wf1" }));
        const controller = new ExtensionController({ memory: store });

        const initial = call(controller, {});
        if (typeof initial !== "string") throw new Error("expected a document");
        const etag = (JSON.parse(initial) as { etag: string }).etag;

        const matched = call(controller, { ifNoneMatch: etag });
        expect(matched).toEqual({ notModified: true, etag });

        const stale = call(controller, { ifNoneMatch: "bogus" });
        expect(typeof stale).toBe("string");
      },
    );

    it("execution graph etag changes when a new node is recorded for the session", () => {
      store.recordExecutionNode(node({ id: "root", workflowId: "wf1" }));
      const controller = new ExtensionController({ memory: store });
      const before = controller.executionGraphResourceText("s1", "application/json") as string;
      const etagBefore = (JSON.parse(before) as { etag: string }).etag;

      store.recordExecutionNode(node({ id: "child", parentId: "root", workflowId: "wf1" }));
      const after = controller.executionGraphResourceText("s1", "application/json") as string;
      const etagAfter = (JSON.parse(after) as { etag: string }).etag;

      expect(etagAfter).not.toBe(etagBefore);
    });

    it("counts only an all-completed session as a workflow success", () => {
      // A session is one execution. `success_rate` used to count any session without a
      // *failed* node, so a run still in progress (root/child `started`) and one the host
      // cancelled were both reported as successes.
      store.recordExecutionNode(
        node({ id: "done-root", sessionId: "s1", workflowId: "wf1", durationMs: 10 }),
      );
      store.recordExecutionNode(
        node({ id: "done-child", sessionId: "s1", parentId: "done-root", workflowId: "wf1" }),
      );
      store.recordExecutionNode(
        node({ id: "run-root", sessionId: "s2", workflowId: "wf1", status: "started" }),
      );
      store.recordExecutionNode(
        node({
          id: "run-child",
          sessionId: "s2",
          parentId: "run-root",
          workflowId: "wf1",
          status: "started",
        }),
      );
      store.recordExecutionNode(
        node({ id: "cancel-root", sessionId: "s3", workflowId: "wf1", status: "cancelled" }),
      );
      store.recordExecutionNode(
        node({ id: "fail-root", sessionId: "s4", workflowId: "wf1", status: "failed" }),
      );
      const controller = new ExtensionController({ memory: store });

      const doc = JSON.parse(
        controller.workflowGraphResourceText("wf1", "application/json") as string,
      ) as { total_executions: number; success_rate: number };

      expect(doc.total_executions).toBe(4);
      expect(doc.success_rate).toBeCloseTo(0.25);
    });

    it("averages a run's duration over its nodes", () => {
      // The root is the orchestrator and carried no duration, so the document reported 0 ms for a
      // run whose child took 1000 ms; a run that measured nothing is skipped, not counted as 0.
      for (const run of ["dur-a", "dur-b"]) {
        store.recordExecutionNode(
          node({
            id: `${run}-root`,
            sessionId: run,
            workflowId: "wf-dur",
            toolName: "plan",
            childrenIds: [`${run}-child`],
          }),
        );
        store.recordExecutionNode(
          node({
            id: `${run}-child`,
            sessionId: run,
            workflowId: "wf-dur",
            parentId: `${run}-root`,
            toolName: "work",
            durationMs: 1000,
          }),
        );
      }
      store.recordExecutionNode(
        node({
          id: "dur-c-root",
          sessionId: "dur-c",
          workflowId: "wf-dur",
          toolName: "plan",
          childrenIds: ["dur-c-child"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "dur-c-child",
          sessionId: "dur-c",
          workflowId: "wf-dur",
          parentId: "dur-c-root",
          toolName: "work",
        }),
      );
      const controller = new ExtensionController({ memory: store });

      const doc = JSON.parse(
        controller.workflowGraphResourceText("wf-dur", "application/json") as string,
      ) as { total_executions: number; avg_duration_ms: number };

      expect(doc.total_executions).toBe(3);
      expect(doc.avg_duration_ms).toBe(1000);
    });

    it("reports the patterns and the critical-path tools, not two empty lists", () => {
      // Both fields are part of the document and were hard-coded `[]`, so a workflow graph never
      // carried what the analyzer already derives from the same nodes.
      for (const run of ["run-a", "run-b"]) {
        store.recordExecutionNode(
          node({
            id: `${run}-root`,
            sessionId: run,
            workflowId: "wf2",
            toolName: "plan",
            durationMs: 5,
            childrenIds: [`${run}-child`],
          }),
        );
        store.recordExecutionNode(
          node({
            id: `${run}-child`,
            sessionId: run,
            workflowId: "wf2",
            parentId: `${run}-root`,
            toolName: "work",
            durationMs: 1000,
          }),
        );
      }
      const controller = new ExtensionController({ memory: store });

      const doc = JSON.parse(
        controller.workflowGraphResourceText("wf2", "application/json") as string,
      ) as {
        common_patterns: Array<{
          pattern: string;
          frequency: number;
          avg_duration_ms: number;
          success_rate: number;
        }>;
        critical_path: Array<{ tool: string; avg_duration_ms: number; frequency: number }>;
      };

      expect(doc.common_patterns).toEqual([
        {
          pattern: "plan -> work",
          frequency: 1,
          avg_duration_ms: 1005,
          success_rate: 1,
        },
      ]);
      // Every run's critical path is plan -> work; the slower tool sorts first.
      expect(doc.critical_path).toEqual([
        { tool: "work", avg_duration_ms: 1000, frequency: 1 },
        { tool: "plan", avg_duration_ms: 5, frequency: 1 },
      ]);
    });
  });

  describe("execution graph pagination (Phase 11.1)", () => {
    function seedChainOfNodes(count: number): void {
      let parentId: string | undefined;
      for (let i = 0; i < count; i++) {
        const id = `n${i}`;
        store.recordExecutionNode(
          node({
            id,
            parentId,
            workflowId: "wf1",
            timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString(),
            childrenIds: [],
          }),
        );
        if (parentId) {
          const parent = store.getExecutionNode(parentId)!;
          store.updateChildrenIds(parentId, [...parent.childrenIds, id]);
        }
        parentId = id;
      }
    }

    it("returns at most pageSize nodes and a next_cursor when more remain", () => {
      seedChainOfNodes(5);
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", { pageSize: 2 }) as string,
      );

      expect(doc.nodes.map((n: { id: string }) => n.id)).toEqual(["n0", "n1"]);
      expect(doc.next_cursor).toBe("n1");
    });

    it("resumes from a cursor and omits next_cursor on the last page", () => {
      seedChainOfNodes(5);
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", {
          cursor: "n2",
          pageSize: 2,
        }) as string,
      );

      expect(doc.nodes.map((n: { id: string }) => n.id)).toEqual(["n3", "n4"]);
      expect(doc.next_cursor).toBeUndefined();
    });

    it("falls back to the first page for an unknown/stale cursor", () => {
      seedChainOfNodes(3);
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", {
          cursor: "does-not-exist",
          pageSize: 2,
        }) as string,
      );

      expect(doc.nodes.map((n: { id: string }) => n.id)).toEqual(["n0", "n1"]);
    });

    it("always returns every edge, regardless of the current node page", () => {
      seedChainOfNodes(5);
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", { pageSize: 2 }) as string,
      );

      expect(doc.edges).toHaveLength(4); // 5 nodes chained -> 4 edges, all present despite a 2-node page
    });

    it("defaults to a full page (pageSize 50) when no pagination options are given", () => {
      seedChainOfNodes(3);
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json") as string,
      );

      expect(doc.nodes).toHaveLength(3);
      expect(doc.next_cursor).toBeUndefined();
    });

    it("changes the etag when only next_cursor appears", () => {
      // A second, disconnected root adds no node to page one and no edge, so the page content is
      // unchanged while `next_cursor` appears. Without it in the etag a conditional read answered
      // notModified, and the client never learned there was another page.
      store.recordExecutionNode(
        node({
          id: "a",
          workflowId: "wf1",
          timestamp: new Date(2026, 0, 1, 0, 0, 0).toISOString(),
        }),
      );
      const controller = new ExtensionController({ memory: store });
      const first = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", { pageSize: 1 }) as string,
      );
      expect(first.next_cursor).toBeUndefined();

      store.recordExecutionNode(
        node({
          id: "b",
          workflowId: "wf1",
          timestamp: new Date(2026, 0, 1, 0, 0, 1).toISOString(),
        }),
      );
      const conditional = controller.executionGraphResourceText("s1", "application/json", {
        pageSize: 1,
        ifNoneMatch: first.etag,
      });

      expect(conditional).not.toEqual({ notModified: true, etag: first.etag });
      expect(JSON.parse(conditional as string).next_cursor).toBe("a");
    });

    it("refuses a page size that would silently return the wrong page", () => {
      // `0` and `NaN` slice an empty page and report no cursor — an empty graph the client
      // cannot continue from. A negative size is worse: `slice(start, start - 1)` counts from
      // the end, so the page depends on how many nodes exist.
      seedChainOfNodes(3);
      const controller = new ExtensionController({ memory: store });

      for (const pageSize of [0, -1, Number.NaN, 1.5]) {
        expect(() =>
          controller.executionGraphResourceText("s1", "application/json", { pageSize }),
        ).toThrow(`pageSize must be a positive whole number, got ${String(pageSize)}`);
      }
    });

    it("walks every node exactly once across pages", () => {
      seedChainOfNodes(5);
      const controller = new ExtensionController({ memory: store });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const doc = JSON.parse(
          controller.executionGraphResourceText("s1", "application/json", {
            pageSize: 2,
            ...(cursor ? { cursor } : {}),
          }) as string,
        );
        seen.push(...doc.nodes.map((n: { id: string }) => n.id));
        cursor = doc.next_cursor;
      } while (cursor);

      expect(seen).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    });

    it("treats the etag as page-scoped, not graph-scoped", () => {
      // The etag covers the nodes of *this* page, so a client that sends page 1's etag while
      // asking for page 2 must get page 2 — a graph-wide etag would answer "notModified" and
      // the client would silently keep the wrong page.
      seedChainOfNodes(5);
      const controller = new ExtensionController({ memory: store });
      const first = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json", { pageSize: 2 }) as string,
      );

      const samePage = controller.executionGraphResourceText("s1", "application/json", {
        pageSize: 2,
        ifNoneMatch: first.etag,
      });
      expect(samePage).toEqual({ notModified: true, etag: first.etag });

      const second = controller.executionGraphResourceText("s1", "application/json", {
        pageSize: 2,
        cursor: first.next_cursor,
        ifNoneMatch: first.etag,
      });
      expect(typeof second).toBe("string");
      expect(JSON.parse(second as string).nodes.map((n: { id: string }) => n.id)).toEqual([
        "n2",
        "n3",
      ]);
    });
  });

  it("builds every graph document from a store that cannot list root nodes", () => {
    // The documents need `getNodesBySession` only (roots come from `parentId`), but the
    // capability check also required `getRootNodes` — so a store that could answer the query
    // returned an empty insights document and the "tracking not enabled" placeholders.
    store.recordExecutionNode(
      node({
        id: "g-root",
        sessionId: "g1",
        toolName: "root",
        durationMs: 10,
        childrenIds: ["g-child"],
      }),
    );
    store.recordExecutionNode(
      node({
        id: "g-child",
        sessionId: "g1",
        parentId: "g-root",
        toolName: "child",
        durationMs: 5,
      }),
    );
    const withoutRoots = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "getRootNodes") return undefined;
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as MemoryStore;
    const controller = new ExtensionController({ memory: withoutRoots });

    const insights = JSON.parse(
      controller.graphInsightsResourceText("g1", "application/json") as string,
    ) as { total_nodes: number };
    expect(insights.total_nodes).toBe(2);

    const graph = JSON.parse(
      controller.executionGraphResourceText("g1", "application/json") as string,
    ) as { nodes: Array<{ id: string }> };
    expect(graph.nodes.map((entry) => entry.id)).toEqual(["g-root", "g-child"]);

    // Mermaid ids are tokens (`-` becomes `_`); DOT keeps the id in a quoted string.
    expect(controller.executionGraphMermaidResourceText("g1")).toContain("g_child");
    expect(controller.executionGraphDotResourceText("g1")).toContain('"g-child"');
  });

  describe("graph documents after retention pruning", () => {
    function seedPrunedBranch(): void {
      // `a` stays; its children are older and pruned. The store does not rewrite `a.childrenIds`
      // (pruning is documented as best-effort), so the documents must filter.
      store.recordExecutionNode(
        node({
          id: "a",
          workflowId: "wf1",
          timestamp: new Date().toISOString(),
          childrenIds: ["b", "c"],
        }),
      );
      for (const id of ["b", "c"]) {
        store.recordExecutionNode(
          node({
            id,
            workflowId: "wf1",
            parentId: "a",
            timestamp: new Date(Date.now() - 60_000).toISOString(),
          }),
        );
      }
      store.pruneExecutionNodes(30_000);
      expect(store.getNodesBySession("s1").map((n) => n.id)).toEqual(["a"]);
    }

    it("does not count pruned children in the insights fan-out", () => {
      seedPrunedBranch();
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.graphInsightsResourceText("s1", "application/json") as string,
      ) as { total_nodes: number; max_fan_out: number; parallelizable_nodes: string[] };

      expect(doc.total_nodes).toBe(1);
      expect(doc.max_fan_out).toBe(0);
      expect(doc.parallelizable_nodes).toEqual([]);
    });

    it("does not emit edges to pruned nodes", () => {
      seedPrunedBranch();
      const controller = new ExtensionController({ memory: store });
      const doc = JSON.parse(
        controller.executionGraphResourceText("s1", "application/json") as string,
      ) as {
        nodes: Array<{ id: string; children: string[] }>;
        edges: Array<{ from: string; to: string }>;
      };

      expect(doc.nodes.map((n) => n.id)).toEqual(["a"]);
      expect(doc.nodes[0]?.children).toEqual([]);
      expect(doc.edges).toEqual([]);
    });
  });

  describe("execution graph DOT export (Phase 12.2)", () => {
    it("returns a minimal placeholder digraph when graph tracking is not enabled", () => {
      const controller = new ExtensionController({ memory: {} as never });
      const dot = controller.executionGraphDotResourceText("s1");
      expect(dot).toContain("digraph execution_graph {");
      expect(dot).toContain("Graph tracking not enabled");
    });

    it("returns a minimal placeholder digraph for an unknown session", () => {
      const controller = new ExtensionController({ memory: store });
      const dot = controller.executionGraphDotResourceText("nope");
      expect(dot).toContain("digraph execution_graph {");
      expect(dot).toContain("Session not found");
    });

    it("emits a quoted, labeled node per execution node and an edge per parent-child link", () => {
      store.recordExecutionNode(
        node({
          id: "root",
          toolName: "deploy",
          durationMs: 100,
          status: "completed",
          childrenIds: ["a"],
        }),
      );
      store.recordExecutionNode(
        node({
          id: "a",
          parentId: "root",
          toolName: "k8s.apply",
          status: "failed",
          childrenIds: [],
        }),
      );
      const controller = new ExtensionController({ memory: store });

      const dot = controller.executionGraphDotResourceText("s1");
      expect(dot).toContain(
        '"root" [label="deploy\\n100ms", style=filled, fillcolor="#ccffcc", color="#00ff00"];',
      );
      expect(dot).toContain(
        '"a" [label="k8s.apply\\n0ms", style=filled, fillcolor="#ffcccc", color="#ff0000"];',
      );
      expect(dot).toContain('"root" -> "a";');
      expect(dot.trim().startsWith("digraph execution_graph {")).toBe(true);
      expect(dot.trim().endsWith("}")).toBe(true);
    });

    it("styles a cancelled node as finished, not as still running", () => {
      // Only failed/completed were distinguished, so a cancelled run (finished by decision) was
      // drawn in the same yellow as a node that is still in flight.
      store.recordExecutionNode(node({ id: "c1", status: "cancelled" }));
      store.recordExecutionNode(node({ id: "r1", status: "started" }));
      const controller = new ExtensionController({ memory: store });

      const mermaid = controller.executionGraphMermaidResourceText("s1");
      expect(mermaid).toContain('c1["tool\\n0ms"]:::cancelled');
      expect(mermaid).toContain("classDef cancelled fill:#e5e7eb,stroke:#6b7280;");
      expect(mermaid).toContain('r1["tool\\n0ms"]:::running');

      const dot = controller.executionGraphDotResourceText("s1");
      expect(dot).toContain(
        '"c1" [label="tool\\n0ms", style=filled, fillcolor="#e5e7eb", color="#6b7280"];',
      );
      expect(dot).toContain(
        '"r1" [label="tool\\n0ms", style=filled, fillcolor="#ffffcc", color="#ffaa00"];',
      );
    });

    it("escapes a tool name and id in both diagram exports", () => {
      // A tool name is not diagram syntax: `"`/`]`/a newline used to close the label early and
      // put `subgraph evil` on its own line in Mermaid, and break the DOT attribute list.
      store.recordExecutionNode(
        node({
          id: 'a"b',
          toolName: 'say "hi"]\nsubgraph evil\\ok',
          durationMs: 5,
          childrenIds: ["c-1"],
        }),
      );
      store.recordExecutionNode(node({ id: "c-1", parentId: 'a"b', status: "failed" }));
      const controller = new ExtensionController({ memory: store });

      const mermaid = controller.executionGraphMermaidResourceText("s1");
      expect(mermaid.split("\n").some((line) => line.trimStart().startsWith("subgraph evil"))).toBe(
        false,
      );
      expect(mermaid).toContain("say #quot;hi#quot;");
      expect(mermaid).toContain("a_b --> c_1");

      const dot = controller.executionGraphDotResourceText("s1");
      expect(dot).toContain('"a\\"b" [label=');
      expect(dot).toContain('label="say \\"hi\\"] subgraph evil\\\\ok\\n5ms"');
      expect(dot.split("\n").some((line) => line.trimStart().startsWith("subgraph evil"))).toBe(
        false,
      );
    });

    it("exposes the /dot resource URI alongside the /mermaid one", () => {
      const controller = new ExtensionController({ memory: store });
      expect(controller.executionGraphDotResourceUri("s1")).toBe(
        "dev.adaptivemcp://execution-graph/s1/dot",
      );
      expect(controller.executionGraphMermaidResourceUri("s1")).toBe(
        "dev.adaptivemcp://execution-graph/s1/mermaid",
      );
    });
  });
});
