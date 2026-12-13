import type { Insight, Store, ToolRecord, ExecutionNode } from "@adaptivemcp/spec";
import { MemoryStore } from "@adaptivemcp/memory";
import { GraphAnalyzer } from "@adaptivemcp/graph-analysis";

export interface EvaluationOptions {
  memory: Store;
  /** Failure rate above which an insight is emitted. */
  failureRateThreshold?: number;
  /** Minimum invocations before evaluating. */
  minInvocations?: number;
  /**
   * Average output tokens above which a `context_cost_high` insight is emitted
   * (only when a real token source exists). Default 2000.
   */
  contextCostThreshold?: number;
}

/**
 * Workflow insights that assert a condition about the session just evaluated. Like the
 * per-tool verdicts, they are withdrawn when the latest session does not show them; the
 * measurements (`workflow_duration_ms`, `workflow_cost`) are overwritten instead.
 */
const WORKFLOW_VERDICTS = [
  "workflow_failure_rate",
  "critical_path_bottleneck",
  "workflow_fan_out",
  "repetition_detected",
] as const;

/**
 * Turns accumulated telemetry into learned insights.
 *
 * This is the "evaluate -> remember" step of the adaptation loop: it reads the
 * store stats and writes derived Insights back into the MemoryStore.
 */
export class Evaluator {
  private memory: Store;
  private failureRateThreshold: number;
  private minInvocations: number;
  private contextCostThreshold: number;

  constructor(options: EvaluationOptions) {
    this.memory = options.memory;
    this.failureRateThreshold = options.failureRateThreshold ?? 0.1;
    this.minInvocations = options.minInvocations ?? 10;
    this.contextCostThreshold = options.contextCostThreshold ?? 2000;
  }

  /** Evaluate a single tool and persist any derived insights. */
  evaluateTool(toolName: string, serverName?: string): Insight[] {
    const record = this.memory.getTool(toolName, serverName);
    if (!record) return [];
    return this.evaluateRecord(record);
  }

  /** Evaluate every known tool. */
  evaluateAll(): Insight[] {
    return this.memory.allTools().flatMap((r) => this.evaluateRecord(r));
  }

  /** Evaluate a workflow session and persist workflow-level insights. */
  evaluateWorkflow(sessionId: string): Insight[] {
    // This requires the memory store to have graph methods
    // We'll check if the store has the graph methods
    const graphStore = this.memory as Store & {
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
      getRootNodes?: (sessionId: string) => ExecutionNode[];
    };

    if (!graphStore.getNodesBySession || !graphStore.getRootNodes) {
      return []; // Graph tracking not enabled
    }

    const nodes = graphStore.getNodesBySession(sessionId);
    if (nodes.length === 0) return [];

    const insights: Insight[] = [];
    const now = new Date().toISOString();

    // Find root node
    const roots = graphStore.getRootNodes(sessionId);
    if (roots.length === 0) return [];

    const root = roots[0];
    if (!root) return [];
    const workflowId = root.workflowId ?? "unknown";

    // Calculate workflow-level stats. The run's duration is the sum of its nodes — the rule the
    // workflow stats, the workflow document, the pattern stats and the forecast all use — because
    // the root is often an orchestrator carrying no duration of its own. Root-only reported 0 ms
    // for a 750 ms run.
    const totalDuration = nodes.reduce((sum, node) => sum + (node.durationMs ?? 0), 0);
    const totalCost = nodes.reduce((sum, n) => sum + (n.cost?.amount ?? 0), 0);
    const failureCount = nodes.filter((n) => n.status === "failed").length;

    // Workflow duration insight
    insights.push({
      toolName: workflowId,
      serverName: root?.serverName,
      key: "workflow_duration_ms",
      value: totalDuration,
      confidence: 0.8,
      source: "evaluation",
      observedAt: now,
      sampleSize: 1,
    });

    // Workflow cost insight
    insights.push({
      toolName: workflowId,
      serverName: root?.serverName,
      key: "workflow_cost",
      value: totalCost,
      confidence: 0.8,
      source: "evaluation",
      observedAt: now,
      sampleSize: 1,
    });

    // Workflow failure rate insight
    if (failureCount > 0) {
      insights.push({
        toolName: workflowId,
        serverName: root?.serverName,
        key: "workflow_failure_rate",
        value: failureCount / nodes.length,
        confidence: 0.8,
        source: "evaluation",
        observedAt: now,
        sampleSize: nodes.length,
      });
    }

    // Critical path insight (using graph analyzer would be better, but we can do basic)
    const criticalPath = this.findCriticalPath(nodes);
    if (criticalPath.length > 0) {
      let bottleneckTool: ExecutionNode | undefined = criticalPath[0];
      for (const node of criticalPath) {
        if ((node.durationMs ?? 0) > (bottleneckTool?.durationMs ?? 0)) {
          bottleneckTool = node;
        }
      }

      if (bottleneckTool && bottleneckTool.durationMs && bottleneckTool.durationMs > 1000) {
        insights.push({
          toolName: workflowId,
          serverName: root?.serverName,
          key: "critical_path_bottleneck",
          value: bottleneckTool.toolName,
          confidence: 0.7,
          source: "evaluation",
          observedAt: now,
          sampleSize: 1,
        });
      }
    }

    // Fan-out insight
    const maxFanOut = Math.max(...nodes.map((n) => n.childrenIds.length));
    if (maxFanOut > 1) {
      insights.push({
        toolName: workflowId,
        serverName: root.serverName,
        key: "workflow_fan_out",
        value: maxFanOut,
        confidence: 0.7,
        source: "evaluation",
        observedAt: now,
        sampleSize: 1,
      });
    }

    // Repeated tool sequences (doom-loop detection, ROADMAP 6d)
    const repetition = this.detectRepetition(nodes, workflowId);
    insights.push(...repetition);

    // A workflow-level verdict describes the session just evaluated, and the keys are per
    // workflow: withdraw all four, then write back the ones this session asserts. Otherwise an
    // earlier session's failure, bottleneck or repetition stood for ever while the measurements
    // beside it (`workflow_duration_ms`, `workflow_cost`) moved on.
    for (const key of WORKFLOW_VERDICTS) {
      this.memory.clearInsight(workflowId, key, root.serverName);
    }

    // Persist all insights
    for (const insight of insights) {
      this.memory.addInsight(insight);
    }

    return insights;
  }

  /**
   * Evaluate every workflow that has graph data: runs `evaluateWorkflow` for
   * each session, then aggregates *across* sessions of the same workflow
   * (the actual multi-session learning) by delegating to
   * `GraphAnalyzer.getWorkflowStats`, which already computes `commonPatterns`
   * across all of a workflow's sessions. This only activates when the store
   * is a real `MemoryStore` (graph tracking + graph-analysis both require it).
   */
  evaluateAllWorkflows(): Insight[] {
    const graphStore = this.memory as Store & {
      getWorkflowIds?: () => string[];
      getNodesByWorkflow?: (workflowId: string) => ExecutionNode[];
    };

    const insights: Insight[] = [];

    if (graphStore.getWorkflowIds && graphStore.getNodesByWorkflow) {
      for (const workflowId of graphStore.getWorkflowIds()) {
        const nodes = graphStore.getNodesByWorkflow(workflowId);
        const sessionIds = [...new Set(nodes.map((n) => n.sessionId))];
        for (const sessionId of sessionIds) {
          insights.push(...this.evaluateWorkflow(sessionId));
        }
        insights.push(...this.evaluateWorkflowPatterns(workflowId));
      }
    }

    // Session-scoped co-occurrence is independent of workflow ids.
    insights.push(...this.evaluateCooccurrence());
    return insights;
  }

  /**
   * Which tools appear together within the same session (AGENTS.md: "which tools
   * naturally cluster together?"). Emits a `tool_cooccurrence` insight per tool
   * with its most frequent partners; session-scoped, so it needs graph tracking.
   */
  evaluateCooccurrence(
    options: { minSessions?: number; minTogether?: number; topN?: number } = {},
  ): Insight[] {
    const graphStore = this.memory as Store & {
      getSessionIds?: () => string[];
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
    };
    if (!graphStore.getSessionIds || !graphStore.getNodesBySession) return [];

    const minSessions = options.minSessions ?? 2;
    const minTogether = options.minTogether ?? 2;
    const topN = options.topN ?? 3;

    const sessionsByTool = new Map<string, number>();
    const partnersByTool = new Map<string, Map<string, number>>();

    for (const sessionId of graphStore.getSessionIds()) {
      const tools = [...new Set(graphStore.getNodesBySession(sessionId).map((n) => n.toolName))];
      for (const tool of tools) sessionsByTool.set(tool, (sessionsByTool.get(tool) ?? 0) + 1);
      for (const a of tools) {
        const partners = partnersByTool.get(a) ?? new Map<string, number>();
        for (const b of tools) {
          if (a !== b) partners.set(b, (partners.get(b) ?? 0) + 1);
        }
        partnersByTool.set(a, partners);
      }
    }

    const insights: Insight[] = [];
    const observedAt = new Date().toISOString();
    const emitted = new Set<string>();
    for (const [tool, sessions] of sessionsByTool) {
      if (sessions < minSessions) continue;
      const partners = [...(partnersByTool.get(tool) ?? new Map<string, number>()).entries()]
        .filter(([, count]) => count >= minTogether)
        .map(([partner, count]) => ({
          tool: partner,
          sessions: count,
          support: Number((count / sessions).toFixed(4)),
        }))
        .sort((a, b) => b.sessions - a.sessions)
        .slice(0, topN);
      if (partners.length === 0) continue;

      const insight: Insight = {
        toolName: tool,
        key: "tool_cooccurrence",
        value: partners,
        confidence: Number(Math.min(0.95, 0.5 + sessions / 20).toFixed(2)),
        source: "evaluation",
        observedAt,
        sampleSize: sessions,
      };
      emitted.add(tool);
      this.memory.addInsight(insight);
      insights.push(insight);
    }
    // The insight describes the sessions that still exist. Retention prunes execution nodes, so a
    // tool can stop qualifying without anything else changing; leaving the earlier insight in place
    // kept publishing partners from deleted sessions.
    for (const record of this.memory.allTools()) {
      if (!emitted.has(record.toolName)) {
        this.memory.clearInsight(record.toolName, "tool_cooccurrence", record.serverName);
      }
    }
    return insights;
  }

  /**
   * Cross-session pattern learning for a workflow: delegates to
   * `GraphAnalyzer.getWorkflowStats`, which already aggregates
   * `commonPatterns` across every session of the workflow, and persists the
   * most frequent pattern as a workflow-level insight.
   */
  private evaluateWorkflowPatterns(workflowId: string): Insight[] {
    if (!(this.memory instanceof MemoryStore)) return [];

    const analyzer = new GraphAnalyzer(this.memory);
    const stats = analyzer.getWorkflowStats(workflowId);
    if (stats.commonPatterns.length === 0) return [];

    const topPattern = stats.commonPatterns[0]!;
    const insight: Insight = {
      toolName: workflowId,
      key: "workflow_common_pattern",
      value: topPattern,
      confidence: 0.7,
      source: "evaluation",
      observedAt: new Date().toISOString(),
      sampleSize: stats.totalExecutions,
    };
    this.memory.addInsight(insight);
    return [insight];
  }

  /**
   * Detect repeated tool call sequences (the `repetition_detected` insight).
   * Runs as part of `evaluateWorkflow`, so it is also exercised by
   * `evaluateAllWorkflows`. Attributed to the workflow id, matching the other
   * workflow-level insights (`workflow_duration_ms` etc.).
   */
  private detectRepetition(nodes: ExecutionNode[], workflowId: string): Insight[] {
    const insights: Insight[] = [];
    const now = new Date().toISOString();

    // Build tool sequence from the graph (topological order)
    const sequence = this.getToolSequence(nodes);
    if (sequence.length < 4) return insights; // Need at least 4 tools for a pattern

    // Look for repeated subsequences of length 2-4
    for (let patternLen = 2; patternLen <= 4; patternLen++) {
      const patterns = new Map<string, { count: number; positions: number[] }>();

      for (let i = 0; i <= sequence.length - patternLen; i++) {
        const pattern = sequence.slice(i, i + patternLen).join(" -> ");
        const existing = patterns.get(pattern) ?? { count: 0, positions: [] };
        existing.count++;
        existing.positions.push(i);
        patterns.set(pattern, existing);
      }

      for (const [pattern, data] of patterns) {
        if (data.count >= 3) {
          // Repeated at least 3 times
          insights.push({
            toolName: workflowId,
            serverName: nodes[0]?.serverName,
            key: "repetition_detected",
            value: { pattern, count: data.count, length: patternLen },
            confidence: 0.7,
            source: "evaluation",
            observedAt: now,
            sampleSize: data.count,
          });
        }
      }
    }

    return insights;
  }

  /** Get tool sequence from graph nodes (topological order) */
  private getToolSequence(nodes: ExecutionNode[]): string[] {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const roots = nodes.filter((n) => !n.parentId);
    const sequence: string[] = [];
    const visited = new Set<string>();

    function dfs(nodeId: string) {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);

      const node = nodeMap.get(nodeId);
      if (!node) return;

      sequence.push(node.toolName);
      for (const childId of node.childrenIds) {
        dfs(childId);
      }
    }

    for (const root of roots) {
      dfs(root.id);
    }

    return sequence;
  }

  private findCriticalPath(nodes: ExecutionNode[]): ExecutionNode[] {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const roots = nodes.filter((n) => !n.parentId);

    let maxDuration = 0;
    let criticalPath: ExecutionNode[] = [];

    // Same guard as `GraphAnalyzer.getCriticalPath`: a cycle must end the walk, not the process.
    function dfs(
      nodeId: string,
      currentPath: ExecutionNode[],
      currentDuration: number,
      onPath: Set<string>,
    ) {
      if (onPath.has(nodeId)) return;
      const node = nodeMap.get(nodeId);
      if (!node) return;

      const newPath = [...currentPath, node];
      const nodeDuration = node.durationMs ?? 0;
      const newDuration = currentDuration + nodeDuration;

      onPath.add(nodeId);
      const children = node.childrenIds.filter((childId) => !onPath.has(childId));
      if (children.length === 0) {
        if (newDuration > maxDuration) {
          maxDuration = newDuration;
          criticalPath = newPath;
        }
      } else {
        for (const childId of children) {
          dfs(childId, newPath, newDuration, onPath);
        }
      }
      onPath.delete(nodeId);
    }

    for (const root of roots) {
      dfs(root.id, [], 0, new Set());
    }

    return criticalPath;
  }

  private evaluateRecord(record: ToolRecord): Insight[] {
    const { stats } = record;
    if (stats.invocations < this.minInvocations) return [];

    const insights: Insight[] = [];
    const now = new Date().toISOString();
    // Duration insights are computed from the observations that carried a duration
    // (`durationCount`). Reporting `invocations` as their sample claimed support the value never
    // had: 20 untimed reports beside 2 measured calls made a 2-measurement average look like it
    // came from 22. A legacy record has no count; the old fold implied one duration per
    // invocation, so `invocations` is the honest fallback there.
    const timedInvocations = stats.durationCount ?? stats.invocations;

    const failureRateHigh = stats.failureRate >= this.failureRateThreshold;
    if (failureRateHigh) {
      insights.push({
        toolName: record.toolName,
        serverName: record.serverName,
        key: "observed_failure_rate",
        value: Number(stats.failureRate.toFixed(4)),
        confidence: confidenceFor(stats.invocations),
        source: "evaluation",
        observedAt: now,
        sampleSize: stats.invocations,
      });
    }

    if (stats.avgDurationMs != null) {
      insights.push({
        toolName: record.toolName,
        serverName: record.serverName,
        key: "avg_duration_ms",
        value: Math.round(stats.avgDurationMs),
        confidence: confidenceFor(timedInvocations),
        source: "telemetry",
        observedAt: now,
        sampleSize: timedInvocations,
      });
    }

    // Cost drift detection. A drift is a *state*, not an event: while the comparison holds, the
    // baseline is held (so the verdict is re-asserted on each evaluation instead of being absorbed
    // by the next baseline update) and refreshes its `currentAvg`. When the cost comes back within
    // the threshold the verdict is withdrawn and the baseline rebased to the current average.
    let costDrifted = false;
    if (stats.totalCost > 0 && stats.invocations >= this.minInvocations * 2) {
      const avgCost = stats.totalCost / stats.invocations;
      // Check if we have a previous cost baseline in insights
      const costInsight = record.insights.find((i) => i.key === "avg_cost_per_invocation");
      // A baseline of 0 makes the ratio undefined, not infinite: "from 0 to x" is not a
      // percentage change. Without the guard `Infinity` reaches the store, and a JSON column
      // turns it into `null` — an insight that claims a drift but cannot say how much.
      if (costInsight && typeof costInsight.value === "number" && costInsight.value > 0) {
        const drift = (avgCost - costInsight.value) / costInsight.value;
        if (Math.abs(drift) > 0.3) {
          // 30% drift threshold
          costDrifted = true;
          insights.push({
            toolName: record.toolName,
            serverName: record.serverName,
            key: "cost_drift",
            value: {
              drift: Number(drift.toFixed(4)),
              currentAvg: avgCost,
              baseline: costInsight.value,
            },
            confidence: confidenceFor(stats.invocations),
            source: "evaluation",
            observedAt: new Date().toISOString(),
            sampleSize: stats.invocations,
          });
        }
      }
      // Update or create cost baseline — unless the drift is still active, in which case the
      // pre-drift level is the reference the verdict is measured against.
      if (!costDrifted) {
        insights.push({
          toolName: record.toolName,
          serverName: record.serverName,
          key: "avg_cost_per_invocation",
          value: avgCost,
          confidence: confidenceFor(stats.invocations),
          source: "telemetry",
          observedAt: new Date().toISOString(),
          sampleSize: stats.invocations,
        });
      }
    }

    // Latency regression detection
    let latencyRegressed = false;
    if (stats.avgDurationMs != null && stats.invocations >= this.minInvocations * 2) {
      const latencyInsight = record.insights.find((i) => i.key === "avg_duration_ms_baseline");
      // Same guard, and this one is reachable: a sub-millisecond tool records 0ms, so the
      // first baseline is 0 and every later evaluation would divide by it. The
      // `avg_duration_ms` insight still reports the current average.
      if (latencyInsight && typeof latencyInsight.value === "number" && latencyInsight.value > 0) {
        const regression = (stats.avgDurationMs - latencyInsight.value) / latencyInsight.value;
        if (regression > 0.5) {
          // 50% regression threshold
          latencyRegressed = true;
          insights.push({
            toolName: record.toolName,
            serverName: record.serverName,
            key: "latency_regression",
            value: {
              regression: Number(regression.toFixed(4)),
              currentAvg: stats.avgDurationMs,
              baseline: latencyInsight.value,
            },
            confidence: confidenceFor(timedInvocations),
            source: "evaluation",
            observedAt: new Date().toISOString(),
            sampleSize: timedInvocations,
          });
        }
      }
      // Update or create latency baseline — held while the regression is active, for the same
      // reason as the cost baseline.
      if (!latencyRegressed) {
        insights.push({
          toolName: record.toolName,
          serverName: record.serverName,
          key: "avg_duration_ms_baseline",
          value: stats.avgDurationMs,
          confidence: confidenceFor(timedInvocations),
          source: "telemetry",
          observedAt: new Date().toISOString(),
          sampleSize: timedInvocations,
        });
      }
    }

    // Approval friction tracking
    const approvalInsight = record.insights.find((i) => i.key === "approval_friction");
    const approvalRec = record.recommendations.find((r) => r.type === "approval");
    if (
      approvalRec &&
      approvalRec.payload &&
      typeof approvalRec.payload === "object" &&
      "decision" in approvalRec.payload
    ) {
      const decision = approvalRec.payload.decision as string;
      if (decision === "require_confirmation") {
        const frictionCount = (approvalInsight?.value as number) ?? 0;
        insights.push({
          toolName: record.toolName,
          serverName: record.serverName,
          key: "approval_friction",
          value: frictionCount + 1,
          confidence: 0.8,
          source: "evaluation",
          observedAt: new Date().toISOString(),
          sampleSize: 1,
        });
      }
    }

    // Context cost tracking (output tokens): always record the average, and
    // flag a `context_cost_high` when it crosses the threshold, so a host can
    // budget/manage context ("this tool is verbose").
    let contextHigh = false;
    if (stats.avgOutputTokens != null && stats.invocations >= this.minInvocations) {
      insights.push({
        toolName: record.toolName,
        serverName: record.serverName,
        key: "avg_output_tokens",
        value: Math.round(stats.avgOutputTokens),
        confidence: confidenceFor(stats.invocations),
        source: "telemetry",
        observedAt: now,
        sampleSize: stats.invocations,
      });
      if (stats.avgOutputTokens >= this.contextCostThreshold) {
        contextHigh = true;
        insights.push({
          toolName: record.toolName,
          serverName: record.serverName,
          key: "context_cost_high",
          value: Math.round(stats.avgOutputTokens),
          confidence: confidenceFor(stats.invocations),
          source: "evaluation",
          observedAt: now,
          sampleSize: stats.invocations,
        });
      }
    }

    // A record's insights are a last-value-per-key map, so a threshold insight that is only
    // written while the condition holds goes stale the moment the condition fails: the record
    // would keep publishing `latency_regression: +200%` for a tool that is fast again. Withdraw
    // each verdict that is not re-asserted by this evaluation. Measurements (`avg_duration_ms`,
    // `avg_output_tokens`, the baselines) are untouched; they describe the current sample.
    if (!failureRateHigh) {
      this.memory.clearInsight(record.toolName, "observed_failure_rate", record.serverName);
    }
    if (!costDrifted) {
      this.memory.clearInsight(record.toolName, "cost_drift", record.serverName);
    }
    if (!latencyRegressed) {
      this.memory.clearInsight(record.toolName, "latency_regression", record.serverName);
    }
    if (!contextHigh) {
      this.memory.clearInsight(record.toolName, "context_cost_high", record.serverName);
    }

    for (const insight of insights) {
      this.memory.addInsight(insight);
    }
    return insights;
  }
}

function confidenceFor(sampleSize: number): number {
  // Simple saturating confidence: reaches ~0.95 by 100 samples.
  return Number(Math.min(0.95, 0.5 + sampleSize / 200).toFixed(2));
}
