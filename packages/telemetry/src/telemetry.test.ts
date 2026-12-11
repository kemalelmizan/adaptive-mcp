import { describe, it, expect } from "vitest";
import {
  InMemoryTelemetryStore,
  MemoryBackedTelemetryStore,
  TelemetryRecorder,
  computeToolStats,
} from "./index.js";
import { MemoryStore } from "@adaptivemcp/memory";

describe("@adaptivemcp/telemetry", () => {
  it("records and queries events by tool", () => {
    const store = new InMemoryTelemetryStore();
    const rec = new TelemetryRecorder({ store });
    rec.complete({ toolName: "search_customer" }, { durationMs: 12 });
    rec.fail({ toolName: "search_customer" }, { message: "timeout" });

    expect(store.byTool("search_customer")).toHaveLength(2);
    const stats = computeToolStats(store, "search_customer");
    expect(stats.invocations).toBe(2);
    expect(stats.failures).toBe(1);
    expect(stats.failureRate).toBeCloseTo(0.5);
  });

  it("counts a start+complete pair as one call", () => {
    // `start()` logs a progress marker. Counting it as an invocation reported two calls for one
    // — and halved the failure rate of a tool that failed.
    const store = new InMemoryTelemetryStore();
    const rec = new TelemetryRecorder({ store });
    rec.start({ toolName: "search_customer" });
    rec.complete({ toolName: "search_customer" }, { durationMs: 12 });

    expect(store.byTool("search_customer")).toHaveLength(2); // both stay in the log
    const stats = computeToolStats(store, "search_customer");
    expect(stats.invocations).toBe(1);
    expect(stats.avgDurationMs).toBe(12);
  });

  it("keeps a started event out of the durable store's stats", () => {
    const memory = new MemoryStore({ path: ":memory:" });
    try {
      const rec = new TelemetryRecorder({ store: new MemoryBackedTelemetryStore(memory) });
      rec.start({ toolName: "search_customer", serverName: "srv", sessionId: "s1" });
      rec.fail(
        { toolName: "search_customer", serverName: "srv", sessionId: "s1" },
        { message: "timeout" },
      );

      const stats = memory.getTool("search_customer", "srv")?.stats;
      expect(stats?.invocations).toBe(1);
      expect(stats?.failures).toBe(1);
      expect(stats?.failureRate).toBe(1);
    } finally {
      memory.close();
    }
  });
});
