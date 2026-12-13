import type { Store, Recommendation, ToolResultClassifier } from "@adaptivemcp/spec";
import type { ApprovalDecision } from "@adaptivemcp/approval";
import type { RetryPolicy } from "@adaptivemcp/orchestration";
import {
  MiddlewareChain,
  type Middleware,
  type PlannedCall,
  type CallResult,
} from "@adaptivemcp/middleware";
import type { SamplingAdvisor } from "@adaptivemcp/routing";
import { GraphTrackingMiddleware } from "./graph-middleware.js";

/**
 * What a `ToolHandler` is told about the call it is executing, alongside the
 * input. The important field is `credentials`: an auth-injecting middleware
 * (see `OAuthMiddleware`) resolves a token in `beforeCall` and puts it here, so
 * the transport can actually put it on the wire. Without this hand-off the
 * middleware's work would be dead: `PlannedCall.credentials` never reaches the
 * handler that owns the connection.
 */
export interface ToolHandlerCallContext {
  toolName: string;
  serverName?: string;
  /** Credentials resolved by an auth-injecting middleware. */
  credentials?: Record<string, unknown>;
}

export interface ToolHandler {
  (
    input: unknown,
    context?: ToolHandlerCallContext,
  ): Promise<{ ok: boolean; error?: string; output?: unknown }>;
}

/**
 * The approval seam: anything that answers allow / deny / require_confirmation.
 *
 * Structural on purpose — the option used to name the concrete `ApprovalGate` class, which made
 * a host's own gate (or a test double) a type error even though the client only ever calls this
 * one method.
 */
export interface ApprovalGateLike {
  gate(toolName: string, serverName?: string): ApprovalDecision;
}

export interface ThinClientOptions {
  memory: Store;
  /** The approval gate used before each tool call. */
  gate: ApprovalGateLike;
  /**
   * Called when the gate returns `require_confirmation`. Return true to proceed.
   * In a real client this would prompt a human; here it is injectable.
   *
   * **When omitted, a confirmation is denied** (fail closed) — a host opts in to
   * auto-approval explicitly. A permissive default here silently ran the exact
   * tools a policy asked a human about.
   */
  requestApproval?: (toolName: string) => boolean | Promise<boolean>;
  /** Default retry policy if none is suggested for a tool. */
  defaultRetry?: RetryPolicy;
  /**
   * Optional result classifier. Some servers report logical failures in-band
   * (e.g. a JSON envelope with `status: "error"`) rather than via the MCP
   * `isError` flag, so the transport's `ok` can be optimistic. A classifier
   * runs on each attempt *before* the outcome is recorded, so a corrected
   * failure is counted as such and can trigger the retry policy. See
   * `envelopeClassifier` for the common envelope shape.
   */
  classifyResult?: ToolResultClassifier;
  /** Middleware registered up-front (D2: explicit `use()`). */
  middleware?: Middleware[];
  /** Optional graph tracking middleware for execution graph intelligence. */
  graphTracking?: GraphTrackingMiddleware;
  /**
   * Optional sampling-parameter advisor. When set, ThinClient recomputes the
   * `sampling` recommendation for this tool immediately after this call's
   * telemetry is recorded (i.e. using stats that include *this* call), then —
   * if `onSamplingRecommendation` is also set — invokes it.
   *
   * This is advisory-only: ThinClient never makes an LLM call itself. The
   * host must read the payload from the hook (or from the recommendation in
   * the store / tools-metadata.yaml) and pass it into its own next
   * completion request for it to have any effect.
   */
  samplingAdvisor?: SamplingAdvisor;
  /**
   * Called after `run()` records this call's telemetry and (if
   * `samplingAdvisor` is set) recomputes the `sampling` recommendation —
   * representing "here is the suggested sampling config for your next LLM
   * turn involving this tool." Not called when `samplingAdvisor` is unset or
   * produces no recommendation, or when the call was denied/blocked before
   * execution.
   */
  onSamplingRecommendation?: (
    rec: Recommendation,
    ctx: { toolName: string; serverName?: string },
  ) => void | Promise<void>;
}

/**
 * A minimal client-side execution loop.
 *
 * The thin client is intentionally small: it owns the *execution lifecycle* and
 * the *middleware hooks* (approval gate + retry), but delegates all learning to
 * the other packages. For each planned tool call it:
 *
 *   1. asks the `ApprovalGate` whether the call may proceed (enforcement hook);
 *   2. if allowed/confirmed, executes with a retry policy derived from the
 *      store `workflow` recommendation (or the default);
 *   3. records the outcome into the store via the caller-supplied recorder.
 *
 * It does NOT implement MCP transport — that remains the official SDK's job. It
 * is the "operational machinery" that runs on the client side.
 */
export class ThinClient {
  private memory: Store;
  private gate: ApprovalGateLike;
  private requestApproval: (toolName: string) => boolean | Promise<boolean>;
  private defaultRetry: RetryPolicy;
  private classifyResult?: ToolResultClassifier;
  private chain: MiddlewareChain;
  private graphTracking?: GraphTrackingMiddleware;
  private samplingAdvisor?: SamplingAdvisor;
  private onSamplingRecommendation?: (
    rec: Recommendation,
    ctx: { toolName: string; serverName?: string },
  ) => void | Promise<void>;

  constructor(options: ThinClientOptions) {
    this.memory = options.memory;
    this.gate = options.gate;
    this.requestApproval = options.requestApproval ?? (() => false);
    this.defaultRetry = options.defaultRetry ?? {
      maxAttempts: 1,
      baseDelayMs: 0,
      enabled: false,
    };
    this.classifyResult = options.classifyResult;
    this.chain = new MiddlewareChain({ store: this.memory, toolName: "" });
    for (const mw of options.middleware ?? []) {
      this.chain.use(mw);
    }
    this.graphTracking = options.graphTracking;
    this.samplingAdvisor = options.samplingAdvisor;
    this.onSamplingRecommendation = options.onSamplingRecommendation;
  }

  /**
   * Register middleware (D2: explicit `use()` API). Returns `this` for chaining.
   */
  use(mw: Middleware): this {
    this.chain.use(mw);
    return this;
  }

  /**
   * Plan + execute a single tool call through the approval gate, middleware
   * chain, and retry loop. Returns the decision, whether the tool ran, and the
   * (possibly middleware-transformed) output.
   */
  async run(
    toolName: string,
    handler: ToolHandler,
    input: unknown,
    record: (ok: boolean, error?: string, output?: unknown) => void,
    serverName?: string,
  ): Promise<{
    decision: ApprovalDecision;
    executed: boolean;
    output?: unknown;
    attempts?: number;
  }> {
    const decision = this.gate.gate(toolName, serverName);
    if (decision === "deny") {
      return { decision, executed: false };
    }
    if (decision === "require_confirmation") {
      if (!(await this.requestApproval(toolName))) {
        // Not a tool failure: the tool never ran, so the caller's recorder must not see one.
        // `deny` already behaves this way, and a recorded failure here would feed the very
        // failure rate the gate uses to ask for confirmation in the first place.
        return { decision, executed: false };
      }
    } else if ((decision as string) !== "allow") {
      // A gate is a policy seam: a JavaScript caller, or a decision read from config, can
      // return something outside the union. Anything that is not an explicit allow fails
      // closed — the alternative is executing a call a policy meant to stop.
      return { decision, executed: false };
    }

    const call: PlannedCall = { toolName, serverName, input };

    // The full beforeCall -> execute -> afterCall/onError sequence runs inside
    // one graph-tracking context fork, so concurrent calls (e.g. via
    // `Promise.all`) each get an isolated parent/child stack instead of
    // corrupting a shared one. See GraphTrackingMiddleware.runInContext.
    const runOnce = async (): Promise<{
      decision: ApprovalDecision;
      executed: boolean;
      output?: unknown;
      attempts?: number;
    }> => {
      // The node this call owns, so a thrown error fails *it* rather than whatever is on top of a
      // host's turn root.
      let graphNodeId: string | undefined;
      try {
        await this.chain.runBefore(call);

        if (this.graphTracking) {
          await this.graphTracking.beforeCall(call);
          graphNodeId = this.graphTracking.getParentId();
        }

        const policy = this.retryPolicyFor(toolName, serverName);
        const result = await this.executeWithRetry(handler, call, policy);
        call.output = result.output;
        await this.chain.runAfter(result, call);

        if (this.graphTracking) {
          const callResult: CallResult = { ok: result.ok, error: result.error };
          if (result.ok) {
            await this.graphTracking.afterCall(callResult, call);
          } else {
            await this.graphTracking.onError(new Error(result.error ?? "Unknown error"));
          }
        }

        record(result.ok, result.error, call.output);

        if (this.samplingAdvisor) {
          const rec = this.samplingAdvisor.advise(toolName, serverName);
          if (rec && this.onSamplingRecommendation) {
            await this.onSamplingRecommendation(rec, { toolName, serverName });
          }
        }

        return { decision, executed: true, output: call.output, attempts: result.attempts };
      } catch (error) {
        // `onError` is documented as "runs after a thrown execution error", and nothing called
        // it: a transport that throws, or a `beforeCall` that cannot refresh a token, skipped
        // every host hook. The hooks observe the error; it still propagates.
        await this.chain.runError(error, call);
        // The graph had the same gap, from the other side: the node was created by `beforeCall`
        // and only a non-throwing result failed it, so a thrown call left a node `started`
        // forever — the session read as still in progress and the workflow rule never counted it
        // as finished either way.
        if (this.graphTracking && graphNodeId) {
          await this.graphTracking.failNode(graphNodeId, {
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    };

    return this.graphTracking ? this.graphTracking.runInContext(runOnce) : runOnce();
  }

  /** Read the suggested retry policy from the store, else fall back to default. */
  private retryPolicyFor(toolName: string, serverName?: string): RetryPolicy {
    const rec = this.memory
      .getTool(toolName, serverName)
      ?.recommendations.find(
        (r) =>
          r.type === "workflow" &&
          r.payload != null &&
          typeof r.payload === "object" &&
          "retry" in r.payload,
      );
    // The recommendation is store data — hand-edited, imported, or written by another version —
    // so its shape is checked before it decides how many times a tool runs. A `retry` object
    // without a usable `maxAttempts` used to produce `Math.max(1, undefined)` = NaN, i.e. **zero
    // attempts**: the handler was never called, the call was recorded as a failure ("no attempt"),
    // and that failure fed the rates the gate and the orchestrator read. Advice that cannot be
    // parsed is no advice; the host's default policy applies.
    const retry = (rec?.payload as { retry?: unknown } | undefined)?.retry;
    return isRetryPolicy(retry) ? retry : this.defaultRetry;
  }

  private async executeWithRetry(
    handler: ToolHandler,
    call: PlannedCall,
    policy: RetryPolicy,
  ): Promise<{ ok: boolean; error?: string; output?: unknown; attempts: number }> {
    // One attempt is the floor even if a caller hands over a malformed policy: "zero attempts"
    // silently skips the tool and reports a failure that never happened.
    const wanted =
      Number.isFinite(policy.maxAttempts) && policy.maxAttempts >= 1
        ? Math.floor(policy.maxAttempts)
        : 1;
    const attempts = policy.enabled ? wanted : 1;
    let last: { ok: boolean; error?: string; output?: unknown } = {
      ok: false,
      error: "no attempt",
    };
    let tried = 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      tried = attempt + 1;
      // Built per attempt: a middleware may mutate credentials between tries,
      // and the handler must see the current values (e.g. a refreshed token).
      last = this.classify(
        await handler(call.input, {
          toolName: call.toolName,
          serverName: call.serverName,
          credentials: call.credentials,
        }),
        call,
      );
      if (last.ok) return { ...last, attempts: tried };
      if (attempt < attempts - 1 && policy.baseDelayMs > 0) {
        await delay(policy.baseDelayMs * 2 ** attempt);
      }
    }
    return { ...last, attempts: tried };
  }

  /** Apply the optional result classifier to one raw attempt outcome. */
  private classify(
    result: { ok: boolean; error?: string; output?: unknown },
    call: PlannedCall,
  ): { ok: boolean; error?: string; output?: unknown } {
    if (!this.classifyResult) return result;
    const patch = this.classifyResult(result, {
      toolName: call.toolName,
      serverName: call.serverName,
    });
    if (!patch) return result;
    return {
      ...result,
      ok: patch.ok ?? result.ok,
      error: patch.error ?? result.error,
    };
  }
}

/** Is this the `RetryPolicy` shape the type promises (and the loop can execute)? */
function isRetryPolicy(value: unknown): value is RetryPolicy {
  if (value === null || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  return (
    typeof policy.enabled === "boolean" &&
    typeof policy.maxAttempts === "number" &&
    Number.isFinite(policy.maxAttempts) &&
    policy.maxAttempts >= 1 &&
    typeof policy.baseDelayMs === "number" &&
    Number.isFinite(policy.baseDelayMs) &&
    policy.baseDelayMs >= 0
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
