import { describe, it, expect } from "vitest";
import { MemoryStore } from "@adaptivemcp/memory";
import { MiddlewareChain } from "./chain.js";
import { HeadroomMiddleware } from "./headroom.js";
import type { Compressor } from "./compressor.js";
import type { Middleware, PlannedCall } from "./middleware.js";

const store = new MemoryStore({ path: ":memory:" });

function makeChain(): MiddlewareChain {
  return new MiddlewareChain({ store, toolName: "run_shell_command", serverName: "srv" });
}

describe("@adaptivemcp/middleware chain", () => {
  it("runs beforeCall in registration order and afterCall in reverse", async () => {
    const order: string[] = [];
    const a: Middleware = {
      name: "a",
      beforeCall: (c) => {
        order.push(`a:before:${c.input}`);
      },
      afterCall: (_r, c) => {
        order.push(`a:after:${c.output}`);
      },
    };
    const b: Middleware = {
      name: "b",
      beforeCall: (c) => {
        order.push(`b:before:${c.input}`);
      },
      afterCall: (_r, c) => {
        order.push(`b:after:${c.output}`);
      },
    };
    const chain = makeChain().use(a).use(b);
    const call: PlannedCall = { toolName: "run_shell_command", input: "in" };
    await chain.runBefore(call);
    call.output = "out";
    await chain.runAfter({ ok: true }, call);
    expect(order).toEqual(["a:before:in", "b:before:in", "b:after:out", "a:after:out"]);
  });

  it("gives each hook the active call's tool and server", async () => {
    // The runtime builds one chain with `toolName: ""` and reuses it, so the constructor pair is
    // not the active one: the contract says `ctx.toolName`/`serverName` mirror the call.
    const seen: string[] = [];
    const observer: Middleware = {
      name: "observer",
      beforeCall: (_c, ctx) => {
        seen.push(`before ${ctx.toolName}@${ctx.serverName}`);
      },
      afterCall: (_r, _c, ctx) => {
        seen.push(`after ${ctx.toolName}@${ctx.serverName}`);
      },
      onError: (_e, _c, ctx) => {
        seen.push(`error ${ctx.toolName}@${ctx.serverName}`);
      },
    };
    const chain = new MiddlewareChain({ store, toolName: "" }).use(observer);
    const call: PlannedCall = { toolName: "read_file", serverName: "fs", input: {} };

    await chain.runBefore(call);
    await chain.runAfter({ ok: true }, call);
    await chain.runError(new Error("boom"), {
      toolName: "write_file",
      serverName: "fs2",
      input: {},
    });

    expect(seen).toEqual(["before read_file@fs", "after read_file@fs", "error write_file@fs2"]);
  });

  it("collects contributeView fragments keyed by name", async () => {
    const chain = makeChain().use({ name: "x", contributeView: () => ({ ok: 1 }) });
    expect(chain.contributeView()).toEqual({ x: { ok: 1 } });
  });

  it("HeadroomMiddleware compresses string output and surfaces hash", async () => {
    const compressor: Compressor = {
      compress: async (content) => ({
        compressed: `<compressed ${content.length}>`,
        hash: "h123",
        savingsPercent: 50,
      }),
    };
    const mw = new HeadroomMiddleware({ compressor });
    const call: PlannedCall = { toolName: "run_shell_command", input: {}, output: "a".repeat(100) };
    await mw.afterCall({ ok: true }, call, { store, toolName: "run_shell_command" });
    expect(call.output).toBe("<compressed 100>");
    expect(mw.contributeView()).toEqual({ hash: "h123", savingsPercent: 50 });
  });

  it("HeadroomMiddleware passes through original output on compressor failure (D9)", async () => {
    const compressor: Compressor = {
      compress: async () => {
        throw new Error("down");
      },
    };
    const mw = new HeadroomMiddleware({ compressor });
    const call: PlannedCall = { toolName: "run_shell_command", input: {}, output: "original" };
    await mw.afterCall({ ok: true }, call, { store, toolName: "run_shell_command" });
    expect(call.output).toBe("original");
    expect(mw.contributeView()).toEqual({ error: "down" });
  });

  it("HeadroomMiddleware skips non-string output", async () => {
    const compressor: Compressor = {
      compress: async () => {
        throw new Error("should not run");
      },
    };
    const mw = new HeadroomMiddleware({ compressor });
    const call: PlannedCall = { toolName: "t", input: {}, output: { json: true } };
    await mw.afterCall({ ok: true }, call, { store, toolName: "t" });
    expect(call.output).toEqual({ json: true });
    expect(mw.contributeView()).toEqual({ skipped: true });
  });
});

describe("the chain's error hook", () => {
  it("runs onError in reverse registration order", async () => {
    // D5: beforeCall in registration order, afterCall/onError in reverse.
    const seen: string[] = [];
    const store = new MemoryStore({ path: ":memory:" });
    try {
      const chain = new MiddlewareChain({ store, toolName: "t" });
      chain.use({ name: "first", onError: () => void seen.push("first") });
      chain.use({ name: "second", onError: () => void seen.push("second") });

      await chain.runError(new Error("boom"), { toolName: "t", input: {} });

      expect(seen).toEqual(["second", "first"]);
    } finally {
      store.close();
    }
  });
});
