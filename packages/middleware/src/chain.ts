import type { Store } from "@adaptivemcp/spec";
import type { CallResult, Middleware, MiddlewareContext, PlannedCall } from "./middleware.js";

export interface MiddlewareChainOptions {
  store: Store;
  toolName: string;
  serverName?: string;
}

/**
 * Holds an ordered list of `Middleware` and runs their hooks around a single
 * tool execution (doubts.md §12c / D2 / D5).
 *
 * Ordering (decided, D5): `beforeCall` runs in registration order; `afterCall`
 * and `onError` run in reverse registration order, so the last-registered
 * middleware observes the final output first. `init` runs once, lazily, before the
 * first hook. `contributeView` is collected in registration order into a
 * `{ [name]: fragment }` map.
 *
 * The chain is intentionally transport-agnostic: it does not execute the tool
 * itself. The caller (AdaptiveRuntime or ThinClient) owns execution and calls
 * `runBefore` / `runAfter` / `runError` around it.
 */
export class MiddlewareChain {
  private middlewares: Middleware[] = [];
  private store: Store;
  private toolName: string;
  private serverName?: string;
  /** Middlewares whose `init` has been started (at most once each). */
  private initialized = new Set<Middleware>();
  /** Serializes `init` runs so two hooks cannot overlap one middleware's setup. */
  private initQueue: Promise<void> = Promise.resolve();
  /** The first `init` failure, re-thrown by every later hook. */
  private initFailure: { error: unknown } | undefined;

  constructor(options: MiddlewareChainOptions) {
    this.store = options.store;
    this.toolName = options.toolName;
    this.serverName = options.serverName;
  }

  /**
   * Register a middleware. Returns `this` for chaining (D2: explicit `use()`).
   *
   * Names are the keys of the derived view, so a duplicate would silently replace the
   * earlier middleware's fragment; it is rejected here instead (`HeadroomMiddleware`,
   * for one, hard-codes `name = "headroom"`, so two compressors are easy to register).
   */
  use(mw: Middleware): this {
    if (this.middlewares.some((registered) => registered.name === mw.name)) {
      throw new Error(
        `Duplicate middleware name "${mw.name}": names key the derived view, so each middleware in a chain needs its own`,
      );
    }
    this.middlewares.push(mw);
    return this;
  }

  /** The registered middleware names, in order. */
  names(): string[] {
    return this.middlewares.map((m) => m.name);
  }

  /**
   * The context for a hook. When a call is in hand it is the only source of the active pair:
   * `AdaptiveRuntime` builds one chain with `toolName: ""` and reuses it for every call, so the
   * constructor values made `ctx.toolName` empty in `beforeCall`/`afterCall` while the contract
   * says it mirrors the active call. Passed in rather than stored, so two calls in flight cannot
   * race on the field.
   */
  private ctx(call?: PlannedCall): MiddlewareContext {
    return {
      store: this.store,
      toolName: call ? call.toolName : this.toolName,
      serverName: call ? call.serverName : this.serverName,
    };
  }

  /**
   * Run every `init` hook that has not run yet, in registration order.
   *
   * `init` is asynchronous and the chain's synchronous entry points (`use`,
   * `contributeView`) cannot await it, so the chain initializes **lazily before the
   * first hook** instead of pretending registration is enough — nothing used to call
   * this at all, so a middleware that loads an allowlist in `init` ran with no
   * allowlist. Idempotent, serialized, and incremental: a middleware registered
   * after the first call is initialized before its own first hook.
   *
   * A throwing `init` fails the hook that triggered it and is remembered, so later
   * hooks fail with the same error instead of running against half-set-up state.
   */
  initAll(): Promise<void> {
    if (this.initFailure) return Promise.reject(this.initFailure.error);
    const run = async (): Promise<void> => {
      for (const mw of this.middlewares) {
        if (this.initialized.has(mw)) continue;
        // Marked before awaiting: a second hook that arrives meanwhile must not run it
        // again, and the queue is what keeps the *other* middlewares' setup ordered.
        this.initialized.add(mw);
        try {
          await mw.init?.(this.ctx());
        } catch (error) {
          this.initFailure = { error };
          throw error;
        }
      }
    };
    const next = this.initQueue.then(run, run);
    this.initQueue = next.catch(() => {});
    return next;
  }

  /** Run `beforeCall` in registration order, after any pending `init`. */
  async runBefore(call: PlannedCall): Promise<void> {
    await this.initAll();
    const ctx = this.ctx(call);
    for (const mw of this.middlewares) {
      await mw.beforeCall?.(call, ctx);
    }
  }

  /** Run `afterCall` in reverse registration order, after any pending `init`. */
  async runAfter(result: CallResult, call: PlannedCall): Promise<void> {
    await this.initAll();
    const ctx = this.ctx(call);
    for (let i = this.middlewares.length - 1; i >= 0; i--) {
      await this.middlewares[i]!.afterCall?.(result, call, ctx);
    }
  }

  /** Run `onError` in reverse registration order, after any pending `init`. */
  async runError(err: unknown, call: PlannedCall): Promise<void> {
    await this.initAll();
    const ctx = this.ctx(call);
    for (let i = this.middlewares.length - 1; i >= 0; i--) {
      await this.middlewares[i]!.onError?.(err, call, ctx);
    }
  }

  /**
   * Collect every middleware's `contributeView` fragment into a single map
   * keyed by middleware name. Fragments that are `undefined` are omitted.
   */
  contributeView(): Record<string, unknown> {
    const ctx = this.ctx();
    const out: Record<string, unknown> = {};
    for (const mw of this.middlewares) {
      const fragment = mw.contributeView?.(ctx);
      if (fragment !== undefined) {
        out[mw.name] = fragment;
      }
    }
    return out;
  }
}
