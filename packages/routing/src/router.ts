import type { ModelStats, Store, ToolRecord } from "@adaptivemcp/spec";
import type { GraphAnalyzer } from "@adaptivemcp/graph-analysis";

export type WorkflowPosition = "critical_path" | "leaf" | "normal";

export interface NodeRouting {
  nodeId: string;
  toolName: string;
  position: WorkflowPosition;
  recommendedModel: ModelOption;
  rationale: string;
}

export interface ModelOption {
  id: string;
  /** Relative cost weight per call (1 = baseline). */
  costWeight: number;
  /** Relative latency weight per call (1 = baseline). */
  latencyWeight: number;
}

export interface BudgetPolicy {
  /**
   * Soft budget per tool, in the same currency unit as recorded cost. `0` allows no spend, so the
   * first cent warns; a tool that has spent nothing is never "over budget". A negative limit is
   * not a budget and is ignored.
   */
  perToolLimit?: number;
  /** Soft budget per server, with the same zero/negative rule as `perToolLimit`. */
  perServerLimit?: number;
  /**
   * The unit the limits are in, e.g. `"EUR"`. Recorded costs carry their own currency per event,
   * so without this the published view had to guess ("USD") and could label a EUR budget as USD.
   * Optional for compatibility: an undeclared policy emits no currency in the recommendation, and
   * a reader keeps its historical default.
   */
  currency?: string;
}

export interface RoutingOptions {
  memory: Store;
  /** Candidate models, cheapest first by default. */
  models?: ModelOption[];
  /** Per-tool / per-server cost budgets. */
  budget?: BudgetPolicy;
  /** Minimum invocations before routing trusts observed stats. */
  minInvocations?: number;
  /**
   * Minimum calls a *model* must have on a tool before its record is used to
   * prefer it (default 5). Below that, the static cost/latency heuristic decides.
   */
  minModelInvocations?: number;
}

/**
 * Turns observed stats + insights into concrete routing decisions:
 *
 *  - model selection: pick the cheapest model that still meets the observed
 *    latency/failure profile of the tool;
 *  - budget guardrails: warn (as a recommendation) when a tool or server is
 *    approaching or over its cost budget.
 *
 * Both outcomes are written into the store as `recommendation` entries of type
 * `model` and `routing` respectively, so the YAML view surfaces them.
 */
export class Router {
  private memory: Store;
  private models: ModelOption[];
  private budget: BudgetPolicy;
  private minInvocations: number;
  private minModelInvocations: number;

  constructor(options: RoutingOptions) {
    this.memory = options.memory;
    this.models = options.models ?? [
      { id: "gpt-5-mini", costWeight: 1, latencyWeight: 1 },
      { id: "gpt-5", costWeight: 4, latencyWeight: 0.6 },
    ];
    this.budget = options.budget ?? {};
    this.minInvocations = options.minInvocations ?? 10;
    this.minModelInvocations = options.minModelInvocations ?? 5;
  }

  /** Evaluate every known tool and persist routing recommendations. */
  routeAll(): void {
    for (const record of this.memory.allTools()) {
      this.routeTool(record.toolName, record.serverName);
    }
  }

  /** Evaluate a single tool, writing `model` + `routing` recommendations. */
  routeTool(toolName: string, serverName?: string): void {
    const record = this.memory.getTool(toolName, serverName);
    if (!record) return;

    // Budgets are about money, not sample size. `minInvocations` exists because the model
    // heuristics need observations; a few very expensive calls are exactly what a budget must
    // catch, and gating this behind the sample floor meant $3.00 against a $1.00 limit produced
    // no warning until the tenth call.
    this.memory.clearRecommendations(toolName, "routing", serverName);
    for (const rec of this.checkBudget(record)) {
      this.memory.addRecommendation(rec);
    }

    if (record.stats.invocations < this.minInvocations) return;

    this.memory.clearRecommendations(toolName, "model", serverName);

    // Evidence first: a model that has actually served this tool without failing is
    // better evidence than a static cost weight. Only when no model has enough
    // samples does the heuristic decide.
    const observed = this.observedModel(toolName, serverName);
    const model = observed ? undefined : this.selectModel(record);
    if (observed) {
      const avg =
        observed.avgDurationMs === null ? "unknown" : `${Math.round(observed.avgDurationMs)}ms`;
      this.memory.addRecommendation({
        toolName,
        serverName,
        type: "model",
        payload: { model: observed.model },
        rationale:
          `Observed on this tool: ${observed.invocations} calls with ${observed.model}, ` +
          `${(observed.failureRate * 100).toFixed(0)}% failed, avg ${avg} — the best record ` +
          `among models with enough samples.`,
        confidence: confidenceFor(observed.invocations),
        generatedAt: new Date().toISOString(),
      });
    } else if (model) {
      const avg = Math.round(record.stats.avgDurationMs ?? 0);
      const rationale =
        avg >= 500
          ? `Lowest-latency model for slow tool (avg ${avg}ms, failure rate ${record.stats.failureRate.toFixed(2)}); trades cost for speed.`
          : `Cheapest model for fast tool (avg ${avg}ms, failure rate ${record.stats.failureRate.toFixed(2)}).`;
      this.memory.addRecommendation({
        toolName,
        serverName,
        type: "model",
        payload: { model: model.id },
        rationale,
        confidence: confidenceFor(record.stats.invocations),
        generatedAt: new Date().toISOString(),
      });
    }
  }

  /**
   * Route by a node's position in a *specific* execution's graph — critical
   * path nodes get the lowest-latency model, leaves get the cheapest,
   * everything else keeps the current default (cheapest available) model.
   * This is deliberately a pure, computed-on-read result (like
   * `GraphAnalyzer` itself), never persisted via `addRecommendation`:
   * workflow position is per-session, but the `Recommendation` store is
   * keyed per-tool, so persisting it would either need a schema change or
   * produce misleading facts that don't generalize across the same tool's
   * other sessions.
   */
  routeByPosition(sessionId: string, analyzer: GraphAnalyzer): NodeRouting[] {
    const sessionNodes = this.memory.getNodesBySession?.(sessionId) ?? [];
    if (sessionNodes.length === 0) return [];
    // No models means no advice: the "cheapest" and "lowest-latency" picks would both be
    // undefined, and a node with `recommendedModel: undefined` violates the return type.
    if (this.models.length === 0) return [];

    const criticalPathIds = new Set(analyzer.getCriticalPath(sessionId).path.map((n) => n.id));
    const cheapest = [...this.models].sort((a, b) => a.costWeight - b.costWeight)[0];
    const lowestLatency = [...this.models].sort((a, b) => a.latencyWeight - b.latencyWeight)[0];

    return sessionNodes.map((node) => {
      const isLeaf = node.childrenIds.length === 0;
      const position: WorkflowPosition = criticalPathIds.has(node.id)
        ? "critical_path"
        : isLeaf
          ? "leaf"
          : "normal";
      const recommendedModel = (
        position === "critical_path" ? (lowestLatency ?? cheapest) : (cheapest ?? lowestLatency)
      ) as ModelOption;
      const rationale =
        position === "critical_path"
          ? `On the critical path for this run; lowest-latency model to avoid compounding the end-to-end delay.`
          : position === "leaf"
            ? `Leaf node for this run; cheapest model since it doesn't block downstream work.`
            : `Not on the critical path or a leaf for this run; default model.`;
      return {
        nodeId: node.id,
        toolName: node.toolName,
        position,
        recommendedModel,
        rationale,
      };
    });
  }

  /** Choose the cheapest model whose latency weight is acceptable for the tool. */
  /**
   * The model with the best record on this tool, when one has enough samples.
   * Reliability first (failure rate), then latency, then cost: a model that fails
   * less is worth waiting for, and among equals the cheaper one wins.
   */
  private observedModel(toolName: string, serverName?: string): ModelStats | undefined {
    const stats = this.memory.modelStats?.(toolName, serverName) ?? [];
    const candidates = stats.filter((entry) => entry.invocations >= this.minModelInvocations);
    if (candidates.length === 0) return undefined;
    candidates.sort(
      (a, b) =>
        a.failureRate - b.failureRate ||
        (a.avgDurationMs ?? Number.POSITIVE_INFINITY) -
          (b.avgDurationMs ?? Number.POSITIVE_INFINITY) ||
        a.totalCost - b.totalCost,
    );
    return candidates[0];
  }

  private selectModel(record: ToolRecord): ModelOption | undefined {
    const avg = record.stats.avgDurationMs ?? 0;
    // Fast tools (<500ms) can use the cheapest model; slower tools may need a
    // more capable (lower-latency) one. This is a simple, explainable heuristic.
    const allowExpensive = avg >= 500;
    const affordable = this.models.filter((m) => allowExpensive || m.costWeight <= 1);
    // "Cheapest" means the cheapest model that exists. A catalog whose cheapest model costs
    // more than baseline matched nothing here and produced no recommendation at all.
    const candidates = affordable.length > 0 ? affordable : [...this.models];
    candidates.sort((a, b) =>
      allowExpensive ? a.latencyWeight - b.latencyWeight : a.costWeight - b.costWeight,
    );
    return candidates[0];
  }

  /**
   * Budget warnings, one per configured limit that is approached or exceeded.
   *
   * `perServerLimit` was declared and documented ("warn ... when a tool *or server* is
   * approaching or over its cost budget") but read by nothing, so a server organised as
   * many cheap tools could overspend silently. A tool with no server name is not part of
   * any server's budget.
   */
  private checkBudget(record: ToolRecord): ToolRecord["recommendations"] {
    const out: ToolRecord["recommendations"] = [];
    // `spent > 0` is what makes a zero limit mean "no spend": the 80% test alone marked a tool
    // with `spent: 0` over a `limit: 0` as over budget, i.e. every never-run tool warned. A
    // negative limit is not a budget and is ignored.
    const perToolLimit = this.budget.perToolLimit;
    const toolSpent = record.stats.totalCost;
    if (
      perToolLimit != null &&
      perToolLimit >= 0 &&
      toolSpent > 0 &&
      toolSpent >= perToolLimit * 0.8
    ) {
      out.push(this.budgetRecommendation(record, "perToolLimit", perToolLimit, toolSpent));
    }
    const perServerLimit = this.budget.perServerLimit;
    if (perServerLimit != null && perServerLimit >= 0 && record.serverName !== undefined) {
      const spent = this.memory
        .allTools()
        .filter((other) => other.serverName === record.serverName)
        .reduce((sum, other) => sum + other.stats.totalCost, 0);
      if (spent > 0 && spent >= perServerLimit * 0.8) {
        out.push(this.budgetRecommendation(record, "perServerLimit", perServerLimit, spent));
      }
    }
    return out;
  }

  private budgetRecommendation(
    record: ToolRecord,
    field: "perToolLimit" | "perServerLimit",
    limit: number,
    spent: number,
  ): ToolRecord["recommendations"][number] {
    const over = spent >= limit;
    const subject = field === "perToolLimit" ? "Tool" : "Server";
    return {
      toolName: record.toolName,
      serverName: record.serverName,
      type: "routing",
      payload: {
        [field]: limit,
        spent: Number(spent.toFixed(4)),
        status: over ? "over_budget" : "approaching_budget",
        ...(this.budget.currency ? { currency: this.budget.currency } : {}),
      },
      rationale: over
        ? `${subject} has spent ${spent.toFixed(2)} (limit ${limit}). Consider throttling.`
        : `${subject} is at ${(spent / limit).toFixed(0)}% of its cost budget.`,
      confidence: confidenceFor(record.stats.invocations),
      generatedAt: new Date().toISOString(),
    };
  }
}

function confidenceFor(sampleSize: number): number {
  return Number(Math.min(0.95, 0.5 + sampleSize / 200).toFixed(2));
}
