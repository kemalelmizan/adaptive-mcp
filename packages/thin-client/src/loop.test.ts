import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import { ApprovalGate } from "@adaptivemcp/approval";
import { Orchestrator } from "@adaptivemcp/orchestration";
import { SamplingAdvisor } from "@adaptivemcp/routing";
import { ThinClient } from "./loop.js";
import { GraphTrackingMiddleware } from "./graph-middleware.js";
import { envelopeClassifier } from "./envelope-classifier.js";
import type { Middleware, PlannedCall } from "@adaptivemcp/middleware";
import type { Recommendation, ToolExecutionEvent } from "@adaptivemcp/spec";

function record(store: MemoryStore, toolName: string, failRate: number, calls: number): void {
  store.ensureTool(toolName, "srv");
  for (let i = 0; i < calls; i++) {
    const event: ToolExecutionEvent = {
      id: `${toolName}-${i}`,
      toolName,
      serverName: "srv",
      timestamp: new Date().toISOString(),
      durationMs: 1000,
      status: i < calls * failRate ? "failed" : "completed",
      cost: { amount: 0.01, currency: "USD" },
    };
    store.recordExecution(event);
  }
}

describe("@adaptivemcp/thin-client", () => {
  let store: MemoryStore;
  let gate: ApprovalGate;
  let client: ThinClient;

  beforeEach(() => {
    store = new MemoryStore({ path: ":memory:" });
    gate = new ApprovalGate({ memory: store });
  });

  afterEach(() => store.close());

  it("executes an allowed tool and records success", async () => {
    record(store, "search_customer", 0, 40);
    client = new ThinClient({ memory: store, gate });
    let recorded: { ok: boolean; error?: string; output?: unknown } | undefined;
    const res = await client.run(
      "search_customer",
      async () => ({ ok: true, output: "result" }),
      {},
      (ok, error, output) => {
        recorded = { ok, error, output };
      },
    );
    expect(res.decision).toBe("allow");
    expect(res.executed).toBe(true);
    expect(recorded?.ok).toBe(true);
    expect(recorded?.output).toBe("result");
  });

  it("blocks denied tools without executing", async () => {
    record(store, "deploy_service", 0, 40);
    gate = new ApprovalGate({ memory: store, policy: { denyTools: ["deploy_service"] } });
    client = new ThinClient({ memory: store, gate });
    let called = false;
    const res = await client.run(
      "deploy_service",
      async () => {
        called = true;
        return { ok: true };
      },
      {},
      () => {},
    );
    expect(res.decision).toBe("deny");
    expect(res.executed).toBe(false);
    expect(called).toBe(false);
  });

  it("denies a confirmation when no approver is configured (fail closed)", async () => {
    // A permissive default here used to run the exact tools a policy asked a
    // human about — in a non-interactive host with nobody to ask.
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    client = new ThinClient({ memory: store, gate });
    let called = false;
    const res = await client.run(
      "deploy_service",
      async () => {
        called = true;
        return { ok: true };
      },
      {},
      () => {},
    );
    expect(res.decision).toBe("require_confirmation");
    expect(res.executed).toBe(false);
    expect(called).toBe(false);
  });

  it("respects a rejected confirmation", async () => {
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    client = new ThinClient({ memory: store, gate, requestApproval: () => false });
    let called = false;
    const res = await client.run(
      "deploy_service",
      async () => {
        called = true;
        return { ok: true };
      },
      {},
      () => {},
    );
    expect(res.decision).toBe("require_confirmation");
    expect(res.executed).toBe(false);
    expect(called).toBe(false);
  });

  it("does not report a declined confirmation as a tool failure", async () => {
    // `deny` never calls the recorder, and a declined approval now matches it: the tool did
    // not run, so `ok: false` here would count as a failure and feed the gate's own
    // flaky-threshold rule — a decline would make the tool look flakier, asking for more
    // confirmations.
    store.ensureTool("deploy_service", "srv");
    store.setAnnotation({ toolName: "deploy_service", risk: "high" });
    client = new ThinClient({ memory: store, gate, requestApproval: () => false });
    const recorded: Array<{ ok: boolean; error?: string }> = [];
    const res = await client.run(
      "deploy_service",
      async () => ({ ok: true }),
      {},
      (ok, error) => recorded.push({ ok, error }),
    );

    expect(res.executed).toBe(false);
    expect(recorded).toEqual([]);
  });

  it("fails closed when the gate returns a decision outside the union", async () => {
    // The gate is a policy seam: a JavaScript caller, or a decision read from configuration,
    // can return something the type does not describe. Anything that is not an explicit
    // `allow` must not execute.
    let called = false;
    const odd = {
      gate: () => "confirm" as unknown as ReturnType<ApprovalGate["gate"]>,
    };
    client = new ThinClient({ memory: store, gate: odd });
    const res = await client.run(
      "deploy_service",
      async () => {
        called = true;
        return { ok: true };
      },
      {},
      () => {},
    );

    expect(called).toBe(false);
    expect(res.executed).toBe(false);
  });

  it("runs onError when the handler throws, and still propagates the error", async () => {
    // `Middleware.onError` is documented as "runs after a thrown execution error". Nothing
    // called the chain's `runError`, so a transport that throws skipped every host hook.
    store.ensureTool("search_customer", "srv");
    const hooks: string[] = [];
    client = new ThinClient({
      memory: store,
      gate,
      middleware: [
        {
          name: "probe",
          afterCall: () => {
            hooks.push("afterCall");
          },
          onError: (error) => {
            hooks.push(`onError:${(error as Error).message}`);
          },
        },
      ],
    });

    await expect(
      client.run(
        "search_customer",
        async () => {
          throw new Error("transport exploded");
        },
        {},
        () => {},
      ),
    ).rejects.toThrow("transport exploded");
    expect(hooks).toEqual(["onError:transport exploded"]);
  });

  it("ignores a malformed retry recommendation instead of skipping the tool", async () => {
    // The recommendation is store data. A `retry` object without `maxAttempts` made the loop
    // compute NaN attempts, so the handler never ran and the call was recorded as a failure
    // ("no attempt") — which then fed the very failure rate the orchestrator reads.
    store.ensureTool("search_customer", "srv");
    store.addRecommendation({
      toolName: "search_customer",
      serverName: "srv",
      type: "workflow",
      payload: { retry: { enabled: true } },
      rationale: "hand-edited row",
      confidence: 0.9,
      generatedAt: new Date().toISOString(),
    });
    const recorded: Array<[boolean, string | undefined]> = [];
    let called = 0;
    client = new ThinClient({ memory: store, gate });

    const result = await client.run(
      "search_customer",
      async () => {
        called += 1;
        return { ok: true, output: "fine" };
      },
      {},
      (ok, error) => recorded.push([ok, error]),
    );

    expect(called).toBe(1);
    expect(result).toMatchObject({ executed: true, output: "fine", attempts: 1 });
    expect(recorded).toEqual([[true, undefined]]);
  });

  it("never runs zero attempts for a policy below the floor", async () => {
    // Even if a caller passes a malformed policy straight to `run`, one attempt is the floor:
    // "zero attempts" is a silent skip reported as a failure.
    store.ensureTool("search_customer", "srv");
    client = new ThinClient({
      memory: store,
      gate,
      defaultRetry: { enabled: true, maxAttempts: 0, baseDelayMs: 0 },
    });
    let called = 0;

    const result = await client.run(
      "search_customer",
      async () => {
        called += 1;
        return { ok: true, output: "fine" };
      },
      {},
      () => {},
    );

    expect(called).toBe(1);
    expect(result.executed).toBe(true);
  });

  it("fails the graph node when the handler throws", async () => {
    // The node is created by `beforeCall`, and only a non-throwing result failed it, so a thrown
    // transport left the node `started` forever: the session read as still in progress and the
    // workflow rule could never count it either way.
    store.ensureTool("search_customer", "srv");
    const graph = new GraphTrackingMiddleware(store, { sessionId: "graph-throw" });
    client = new ThinClient({
      memory: store,
      gate,
      graphTracking: graph,
      defaultRetry: { maxAttempts: 1, baseDelayMs: 0, enabled: false },
    });

    await expect(
      client.run(
        "search_customer",
        async () => {
          throw new Error("transport exploded");
        },
        {},
        () => {},
      ),
    ).rejects.toThrow("transport exploded");

    const nodes = store.getNodesBySession("graph-throw");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.status).toBe("failed");
    expect(nodes[0]?.error?.message).toBe("transport exploded");
  });

  it("runs onError when a beforeCall hook throws, without executing the tool", async () => {
    store.ensureTool("search_customer", "srv");
    const hooks: string[] = [];
    let called = false;
    client = new ThinClient({
      memory: store,
      gate,
      middleware: [
        {
          name: "probe",
          beforeCall: () => {
            throw new Error("token refresh failed");
          },
          onError: (error) => {
            hooks.push(`onError:${(error as Error).message}`);
          },
        },
      ],
    });

    await expect(
      client.run(
        "search_customer",
        async () => {
          called = true;
          return { ok: true };
        },
        {},
        () => {},
      ),
    ).rejects.toThrow("token refresh failed");
    expect(called).toBe(false);
    expect(hooks).toEqual(["onError:token refresh failed"]);
  });

  it("retries using the store-derived policy", async () => {
    record(store, "deploy_service", 0.3, 40);
    new Orchestrator({ memory: store }).planTool("deploy_service");
    // The learned failure rate makes the gate ask for confirmation; this test is
    // about the retry policy, so it approves explicitly (the default is deny).
    client = new ThinClient({ memory: store, gate, requestApproval: () => true });
    let attempts = 0;
    const res = await client.run(
      "deploy_service",
      async () => {
        attempts++;
        return attempts < 3 ? { ok: false, error: "flaky" } : { ok: true };
      },
      {},
      () => {},
    );
    expect(res.executed).toBe(true);
    expect(attempts).toBe(3);
    expect(res.attempts).toBe(3);
  });

  it("runs registered middleware around the call (D2/D5)", async () => {
    record(store, "search_customer", 0, 40);
    const seen: string[] = [];
    const upper: Middleware = {
      name: "upper",
      afterCall: (_r, call: PlannedCall) => {
        seen.push("after");
        if (typeof call.output === "string") call.output = call.output.toUpperCase();
      },
    };
    client = new ThinClient({ memory: store, gate, middleware: [upper] });
    const res = await client.run(
      "search_customer",
      async () => ({ ok: true, output: "hello" }),
      {},
      () => {},
    );
    expect(res.output).toBe("HELLO");
    expect(seen).toEqual(["after"]);
  });

  it("hands middleware-resolved credentials to the handler", async () => {
    record(store, "search_customer", 0, 40);
    const auth: Middleware = {
      name: "auth",
      beforeCall: (call: PlannedCall) => {
        call.credentials = { ...(call.credentials ?? {}), authorization: "Bearer tok-1" };
      },
    };
    client = new ThinClient({ memory: store, gate, middleware: [auth] });

    const contexts: Array<{
      toolName?: string;
      serverName?: string;
      credentials?: Record<string, unknown>;
    }> = [];
    const res = await client.run(
      "search_customer",
      async (_input, context) => {
        contexts.push({
          toolName: context?.toolName,
          serverName: context?.serverName,
          credentials: context?.credentials,
        });
        return { ok: true, output: context?.credentials?.authorization };
      },
      {},
      () => {},
      "srv",
    );

    // The token the middleware resolved is what the transport would put on the wire.
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.toolName).toBe("search_customer");
    expect(contexts[0]?.serverName).toBe("srv");
    expect(res.output).toBe("Bearer tok-1");
  });

  describe("sampling recommendations", () => {
    function recordTelemetry(
      toolName: string,
      serverName: string | undefined,
      ok: boolean,
      error?: string,
    ): void {
      store.recordExecution({
        id: `${toolName}-${Math.random()}`,
        toolName,
        serverName,
        timestamp: new Date().toISOString(),
        durationMs: 100,
        status: ok ? "completed" : "failed",
        error: error ? { message: error } : undefined,
      });
    }

    it("does not invoke onSamplingRecommendation when samplingAdvisor is unset", async () => {
      record(store, "search_customer", 0, 40);
      const seen: Recommendation[] = [];
      client = new ThinClient({
        memory: store,
        gate,
        onSamplingRecommendation: (rec) => void seen.push(rec),
      });
      await client.run(
        "search_customer",
        async () => ({ ok: true, output: "result" }),
        {},
        (ok, error) => recordTelemetry("search_customer", "srv", ok, error),
        "srv",
      );
      expect(seen).toHaveLength(0);
    });

    it("does not invoke the hook while the failure rate stays below threshold", async () => {
      record(store, "search_customer", 0, 40);
      const advisor = new SamplingAdvisor({ memory: store });
      const seen: Recommendation[] = [];
      client = new ThinClient({
        memory: store,
        gate,
        samplingAdvisor: advisor,
        onSamplingRecommendation: (rec) => void seen.push(rec),
      });
      await client.run(
        "search_customer",
        async () => ({ ok: true, output: "result" }),
        {},
        (ok, error) => recordTelemetry("search_customer", "srv", ok, error),
        "srv",
      );
      expect(seen).toHaveLength(0);
    });

    it("invokes the hook with the current sampling recommendation once the failure rate crosses the threshold", async () => {
      // 6/40 = 0.15, already above the default moderate threshold (0.1).
      record(store, "flaky_tool", 0.15, 40);
      const advisor = new SamplingAdvisor({ memory: store });
      const seen: Recommendation[] = [];
      client = new ThinClient({
        memory: store,
        gate,
        samplingAdvisor: advisor,
        onSamplingRecommendation: (rec, ctx) => void seen.push({ ...rec, toolName: ctx.toolName }),
      });
      await client.run(
        "flaky_tool",
        async () => ({ ok: true, output: "result" }),
        {},
        (ok, error) => recordTelemetry("flaky_tool", "srv", ok, error),
        "srv",
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]?.payload).toEqual({ temperature: 0.4, topP: 0.7 });
    });

    it("reflects this call's own outcome, not stale pre-call stats", async () => {
      // 9 prior successful calls: below minInvocations (10), so advise() would
      // be a no-op if computed now. The 10th call below is what pushes this
      // tool over both minInvocations and the failure-rate threshold at once.
      record(store, "regression_tool", 0, 9);
      const advisor = new SamplingAdvisor({ memory: store });
      expect(advisor.advise("regression_tool", "srv")).toBeUndefined();

      const seen: Recommendation[] = [];
      client = new ThinClient({
        memory: store,
        gate,
        samplingAdvisor: advisor,
        onSamplingRecommendation: (rec) => void seen.push(rec),
      });
      await client.run(
        "regression_tool",
        async () => ({ ok: false, error: "boom" }),
        {},
        (ok, error) => recordTelemetry("regression_tool", "srv", ok, error),
        "srv",
      );

      expect(seen).toHaveLength(1);
      expect(seen[0]?.payload).toEqual({ temperature: 0.4, topP: 0.7 });
      expect(store.getTool("regression_tool", "srv")?.stats.invocations).toBe(10);
    });

    it("does not invoke the hook on a denied call", async () => {
      record(store, "deploy_service", 0, 40);
      gate = new ApprovalGate({ memory: store, policy: { denyTools: ["deploy_service"] } });
      const advisor = new SamplingAdvisor({ memory: store });
      const seen: Recommendation[] = [];
      client = new ThinClient({
        memory: store,
        gate,
        samplingAdvisor: advisor,
        onSamplingRecommendation: (rec) => void seen.push(rec),
      });
      const res = await client.run(
        "deploy_service",
        async () => ({ ok: true }),
        {},
        (ok, error) => recordTelemetry("deploy_service", "srv", ok, error),
        "srv",
      );
      expect(res.decision).toBe("deny");
      expect(seen).toHaveLength(0);
    });

    it("awaits an async onSamplingRecommendation before run() resolves", async () => {
      record(store, "flaky_tool", 0.15, 40);
      const advisor = new SamplingAdvisor({ memory: store });
      let settled = false;
      client = new ThinClient({
        memory: store,
        gate,
        samplingAdvisor: advisor,
        onSamplingRecommendation: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          settled = true;
        },
      });
      await client.run(
        "flaky_tool",
        async () => ({ ok: true, output: "result" }),
        {},
        (ok, error) => recordTelemetry("flaky_tool", "srv", ok, error),
        "srv",
      );
      expect(settled).toBe(true);
    });
  });

  describe("result classification", () => {
    it("reclassifies an in-band error envelope as a recorded failure", async () => {
      store.ensureTool("qc_tool", "qc");
      client = new ThinClient({ memory: store, gate, classifyResult: envelopeClassifier() });
      let recorded: { ok: boolean; error?: string } | undefined;
      const res = await client.run(
        "qc_tool",
        async () => ({ ok: true, output: { status: "error", error: "POLICY_DENIED" } }),
        {},
        (ok, error) => {
          recorded = { ok, error };
        },
        "qc",
      );
      expect(res.executed).toBe(true);
      expect(recorded?.ok).toBe(false);
      expect(recorded?.error).toBe("POLICY_DENIED");
    });

    it("retries a reclassified in-band failure", async () => {
      store.ensureTool("qc_tool", "qc");
      client = new ThinClient({
        memory: store,
        gate,
        classifyResult: envelopeClassifier(),
        defaultRetry: { maxAttempts: 2, baseDelayMs: 0, enabled: true },
      });
      let calls = 0;
      let recorded: { ok: boolean } | undefined;
      const res = await client.run(
        "qc_tool",
        async () => {
          calls += 1;
          return calls === 1
            ? { ok: true, output: { status: "error", error: "TRANSIENT" } }
            : { ok: true, output: { status: "ok", data: {} } };
        },
        {},
        (ok) => {
          recorded = { ok };
        },
        "qc",
      );
      expect(calls).toBe(2);
      expect(res.attempts).toBe(2);
      expect(recorded?.ok).toBe(true);
    });
  });
});
