import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { GraphAnalyzer } from "@adaptivemcp/graph-analysis";
import { SPEC_VERSION, TOOLS_METADATA_RESOURCE_URI, buildExecutionGraph } from "@adaptivemcp/spec";
import type { MemoryStore } from "@adaptivemcp/memory";
import type { Annotation, Store, ExecutionNode, ToolRecord } from "@adaptivemcp/spec";
import {
  renderToolsMetadata,
  groupMetricCells,
  toolMetricKey,
  toDocument,
  toYaml,
  computeEtag,
  type ToolsMetadataDocument,
  type ToolMetricView,
  type ExecutionGraphDocument,
  type WorkflowGraphDocument,
  type GraphInsightsDocument,
} from "./view.js";

/** Returned by conditional-read resource methods when `ifNoneMatch` matches the current etag. */
export interface NotModified {
  notModified: true;
  etag: string;
}

export interface ResourceReadOptions {
  /** When this matches the document's current etag, the method returns `{ notModified: true }` instead of the full document. */
  ifNoneMatch?: string;
}

export interface PaginatedResourceReadOptions extends ResourceReadOptions {
  /** Opaque cursor from a previous read's `next_cursor` (the last node's id on that page). Nodes are returned strictly after it. An unknown/stale cursor falls back to the first page rather than erroring. */
  cursor?: string;
  /** Max nodes per page. Defaults to 50. */
  pageSize?: number;
}

export interface ExtensionControllerOptions {
  memory: Store;
  /** Where to write the derived YAML view. If omitted, only the in-memory doc is produced. */
  yamlPath?: string;
}

/**
 * The Adaptive MCP extension controller.
 *
 * Responsibilities:
 *  - derive the tools-metadata view from the Store (the persistence boundary);
 *  - write it to disk (so out-of-band MCP clients can read it);
 *  - expose it as an MCP resource (`dev.adaptivemcp/tools-metadata`), serving
 *    both YAML and JSON via content negotiation.
 *  - expose execution graph resources for workflow intelligence.
 *
 * The controller never treats the view as the source of truth. Any change to
 * tool metadata flows: event -> Store -> view.
 */
/** The default node page when a client names none. */
const DEFAULT_GRAPH_PAGE_SIZE = 50;

/**
 * A client's `pageSize`, or the default.
 *
 * It has to be a positive whole number: `0` and `NaN` slice an empty page and report no
 * `next_cursor`, so the client silently receives an empty graph; a negative size is worse,
 * because `Array.slice(start, start - 1)` counts from the end — the "page" depends on how
 * many nodes exist.
 */
/** Collapse whitespace so a name cannot end a line inside a diagram label. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Mermaid node ids are tokens: anything else would end the id or the statement. */
function mermaidId(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9_]/g, "_");
  return clean.length > 0 ? clean : "_";
}

/** A Mermaid label is delimiter-sensitive: quote it, and escape the quote. */
function mermaidLabel(text: string): string {
  return `"${oneLine(text).replace(/"/g, "#quot;")}"`;
}

/** A DOT quoted string: escape the backslash, the quote, and a real newline. */
function dotQuote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
}

function pageSizeFrom(raw: number | undefined): number {
  const size = raw ?? DEFAULT_GRAPH_PAGE_SIZE;
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`pageSize must be a positive whole number, got ${String(raw)}`);
  }
  return size;
}

export class ExtensionController {
  private memory: Store;
  private yamlPath?: string;
  /**
   * Global middleware contributions (D3: the YAML `middleware` map). Set by the
   * runtime via `setMiddlewareView` so `contributeView` results from the
   * registered `MiddlewareChain` surface in `tools-metadata.yaml`. Keyed by
   * middleware name (e.g. "headroom" -> { hash, savingsPercent }).
   */
  private middlewareView?: Record<string, unknown>;

  constructor(options: ExtensionControllerOptions) {
    this.memory = options.memory;
    this.yamlPath = options.yamlPath;
  }

  /** Provide the aggregated middleware `contributeView` map for the YAML view. */
  setMiddlewareView(view?: Record<string, unknown>): void {
    this.middlewareView = view;
  }

  /** Recompute the view from the store and (optionally) persist it as YAML. */
  sync(): ToolsMetadataDocument {
    const doc = renderToolsMetadata(
      this.memory.allTools(),
      SPEC_VERSION,
      this.middlewareView,
      this.metricsView(),
    );
    if (this.yamlPath) {
      mkdirSync(dirname(this.yamlPath), { recursive: true });
      writeFileSync(this.yamlPath, toYaml(doc), "utf8");
    }
    return doc;
  }

  /** Read the current view without writing to disk. */
  view(): ToolsMetadataDocument {
    return renderToolsMetadata(
      this.memory.allTools(),
      SPEC_VERSION,
      this.middlewareView,
      this.metricsView(),
    );
  }

  /** Metric cells grouped for the view, when the backing store provides them. */
  private metricsView(): Record<string, Record<string, ToolMetricView>> | undefined {
    const cells = this.memory.metricCells?.();
    return cells && cells.length > 0 ? groupMetricCells(cells) : undefined;
  }

  /** MCP resource URI for the derived tools-metadata view (`dev.adaptivemcp://tools-metadata`). */
  resourceUri(): string {
    return TOOLS_METADATA_RESOURCE_URI;
  }

  /** Serialize the view in the requested MIME type (YAML default, or JSON). */
  resourceText(mimeType = "application/yaml"): string {
    return toDocument(this.view(), mimeType);
  }

  /**
   * Get the execution graph for a session as an MCP resource.
   * URI: `dev.adaptivemcp://execution-graph/{sessionId}`
   */
  executionGraphResourceUri(sessionId: string): string {
    return `dev.adaptivemcp://execution-graph/${sessionId}`;
  }

  /**
   * Get the execution graph for a session in the requested format.
   *
   * Paginated over `nodes` (a session's node count is unbounded over a long
   * enough run): pass `cursor` (a previous read's `next_cursor`) and/or
   * `pageSize` in `options`. Edges are always returned in full regardless of
   * the current node page — filtering them by page membership would silently
   * disconnect the graph, and a client couldn't tell "no edge" from "edge
   * hidden by pagination."
   */
  executionGraphResourceText(
    sessionId: string,
    mimeType = "application/yaml",
    options: PaginatedResourceReadOptions = {},
  ): string | NotModified {
    const doc = this.buildExecutionGraphDocument(sessionId, options);
    if (options.ifNoneMatch && options.ifNoneMatch === doc.etag) {
      return { notModified: true, etag: doc.etag };
    }
    return toDocument(doc, mimeType);
  }

  private buildExecutionGraphDocument(
    sessionId: string,
    pagination: { cursor?: string; pageSize?: number } = {},
  ): ExecutionGraphDocument {
    const graphStore = this.memory as Store & {
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
    };

    // `getRootNodes` is not used here (the roots come from `parentId`): requiring it emptied the
    // document for a store that can answer the query this document is built from.
    const allNodes = graphStore.getNodesBySession ? graphStore.getNodesBySession(sessionId) : [];

    const pageSize = pageSizeFrom(pagination.pageSize);
    let startIndex = 0;
    if (pagination.cursor) {
      const cursorIndex = allNodes.findIndex((n) => n.id === pagination.cursor);
      startIndex = cursorIndex === -1 ? 0 : cursorIndex + 1;
    }
    const pageNodes = allNodes.slice(startIndex, startIndex + pageSize);
    const hasMore = startIndex + pageNodes.length < allNodes.length;
    const nextCursor = hasMore ? pageNodes[pageNodes.length - 1]?.id : undefined;

    const doc = buildExecutionGraph(pageNodes, { version: SPEC_VERSION, sessionId, nextCursor });
    // Edges reflect the full graph, not just this page (see docstring above) — but only nodes the
    // store still has. Retention pruning deletes a node without rewriting the surviving rows'
    // `childrenIds`, so an unfiltered edge pointed at a node the document does not contain.
    const nodeIds = new Set(allNodes.map((n) => n.id));
    const childrenOf = (node: ExecutionNode): string[] =>
      node.childrenIds.filter((childId) => nodeIds.has(childId));
    doc.edges = allNodes.flatMap((n) =>
      childrenOf(n).map((childId) => ({ from: n.id, to: childId })),
    );
    doc.nodes = doc.nodes.map((rendered) => ({
      ...rendered,
      children: (rendered.children ?? []).filter((childId) => nodeIds.has(childId)),
    }));

    doc.etag = computeEtag({
      version: doc.version,
      session_id: doc.session_id,
      workflow_id: doc.workflow_id,
      nodes: doc.nodes,
      edges: doc.edges,
      // `next_cursor` is part of the document a client reads: a new disconnected root adds no
      // node to this page and no edge, so without it the etag stayed the same while a next page
      // appeared — a conditional read answered "not modified" and the client never followed on.
      next_cursor: doc.next_cursor,
    });
    return doc;
  }

  /**
   * Get the execution graph as Mermaid diagram.
   * URI: `dev.adaptivemcp://execution-graph/{sessionId}/mermaid`
   */
  executionGraphMermaidResourceUri(sessionId: string): string {
    return `dev.adaptivemcp://execution-graph/${sessionId}/mermaid`;
  }

  /** Get the execution graph as Mermaid diagram text. */
  executionGraphMermaidResourceText(sessionId: string): string {
    const graphStore = this.memory as Store & {
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
    };

    if (!graphStore.getNodesBySession) {
      return "graph TD\n  A[Graph tracking not enabled]";
    }

    const nodes = graphStore.getNodesBySession(sessionId);
    if (nodes.length === 0) {
      return "graph TD\n  A[Session not found]";
    }

    let mermaid = "graph TD\n";

    // Add nodes. A tool name is not Mermaid syntax: quoting the label and escaping the quote
    // keeps `]`/`"`/a newline from ending the statement (or opening a `subgraph`).
    for (const node of nodes) {
      const label = `${node.toolName}\\n${node.durationMs ?? 0}ms`;
      const status =
        node.status === "failed"
          ? ":::failed"
          : node.status === "completed"
            ? ":::completed"
            : node.status === "cancelled"
              ? ":::cancelled"
              : ":::running";
      mermaid += `  ${mermaidId(node.id)}[${mermaidLabel(label)}]${status}\n`;
    }

    // Add edges
    for (const node of nodes) {
      for (const childId of node.childrenIds) {
        mermaid += `  ${mermaidId(node.id)} --> ${mermaidId(childId)}\n`;
      }
    }

    // Add styles
    mermaid += "  classDef failed fill:#ffcccc,stroke:#ff0000;\n";
    mermaid += "  classDef completed fill:#ccffcc,stroke:#00ff00;\n";
    mermaid += "  classDef running fill:#ffffcc,stroke:#ffaa00;\n";
    // A cancelled run finished by decision: it was drawn as `running` (yellow), i.e. still in
    // flight, because only failed/completed were distinguished.
    mermaid += "  classDef cancelled fill:#e5e7eb,stroke:#6b7280;\n";

    return mermaid;
  }

  /**
   * Get the execution graph as a GraphViz DOT diagram, alongside Mermaid.
   * URI: `dev.adaptivemcp://execution-graph/{sessionId}/dot`
   */
  executionGraphDotResourceUri(sessionId: string): string {
    return `dev.adaptivemcp://execution-graph/${sessionId}/dot`;
  }

  /**
   * Get the execution graph as GraphViz DOT text. Unpaginated, like the
   * Mermaid export — a diagram export should show the whole graph, unlike
   * the paginated JSON/YAML data resource (`executionGraphResourceText`).
   * Uses quoted node identifiers rather than Mermaid's hyphen-stripping
   * hack, since DOT allows arbitrary characters in quoted identifiers.
   */
  executionGraphDotResourceText(sessionId: string): string {
    const graphStore = this.memory as Store & {
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
    };

    if (!graphStore.getNodesBySession) {
      return 'digraph execution_graph {\n  "not_enabled" [label="Graph tracking not enabled"];\n}\n';
    }

    const nodes = graphStore.getNodesBySession(sessionId);
    if (nodes.length === 0) {
      return 'digraph execution_graph {\n  "not_found" [label="Session not found"];\n}\n';
    }

    const colorFor = (status: string): { fill: string; stroke: string } =>
      status === "failed"
        ? { fill: "#ffcccc", stroke: "#ff0000" }
        : status === "completed"
          ? { fill: "#ccffcc", stroke: "#00ff00" }
          : status === "cancelled"
            ? { fill: "#e5e7eb", stroke: "#6b7280" }
            : { fill: "#ffffcc", stroke: "#ffaa00" };

    let dot = "digraph execution_graph {\n  rankdir=TB;\n";

    for (const node of nodes) {
      // A real newline, escaped by `dotQuote`: the label's own line break and any newline in a
      // tool name become the same DOT escape, so a quote/backslash cannot end the string.
      const label = `${oneLine(node.toolName)}\n${node.durationMs ?? 0}ms`;
      const { fill, stroke } = colorFor(node.status);
      dot += `  ${dotQuote(node.id)} [label=${dotQuote(label)}, style=filled, fillcolor="${fill}", color="${stroke}"];\n`;
    }

    for (const node of nodes) {
      for (const childId of node.childrenIds) {
        dot += `  ${dotQuote(node.id)} -> ${dotQuote(childId)};\n`;
      }
    }

    dot += "}\n";
    return dot;
  }

  /**
   * Get workflow graph (aggregated across sessions).
   * URI: `dev.adaptivemcp://workflow-graph/{workflowId}`
   */
  workflowGraphResourceUri(workflowId: string): string {
    return `dev.adaptivemcp://workflow-graph/${workflowId}`;
  }

  /** Get the workflow graph in the requested format. */
  workflowGraphResourceText(
    workflowId: string,
    mimeType = "application/yaml",
    options: ResourceReadOptions = {},
  ): string | NotModified {
    const doc = this.buildWorkflowGraphDocument(workflowId);
    if (options.ifNoneMatch && options.ifNoneMatch === doc.etag) {
      return { notModified: true, etag: doc.etag };
    }
    return toDocument(doc, mimeType);
  }

  private buildWorkflowGraphDocument(workflowId: string): WorkflowGraphDocument {
    const graphStore = this.memory as Store & {
      getNodesByWorkflow?: (workflowId: string) => ExecutionNode[];
    };

    const nodes = graphStore.getNodesByWorkflow ? graphStore.getNodesByWorkflow(workflowId) : [];

    // Group by session
    const sessions = new Map<string, ExecutionNode[]>();
    for (const node of nodes) {
      const sessionNodes = sessions.get(node.sessionId) ?? [];
      sessionNodes.push(node);
      sessions.set(node.sessionId, sessionNodes);
    }

    // Calculate aggregated stats. The run's duration is the sum of its nodes — the rule the
    // forecast and the pattern stats use — and a run that measured nothing is skipped rather than
    // averaged in as 0. Root-only reported 0 ms for a run whose orchestrator root is untimed.
    const sessionCount = sessions.size;
    const runDurations: number[] = [];
    let totalCost = 0;
    let successCount = 0;

    for (const [, sessionNodes] of sessions) {
      const root = sessionNodes.find((n) => !n.parentId);
      if (root) {
        if (sessionNodes.some((n) => n.durationMs !== undefined)) {
          runDurations.push(sessionNodes.reduce((sum, n) => sum + (n.durationMs ?? 0), 0));
        }
        totalCost += sessionNodes.reduce((sum, n) => sum + (n.cost?.amount ?? 0), 0);
        // A session is one execution, and it succeeded only when every node completed. A run
        // still in progress (`started`) or one the host cancelled was counted as a success as
        // long as no node had *failed*.
        if (sessionNodes.every((n) => n.status === "completed")) successCount++;
      }
    }

    const total_executions = sessionCount;
    const success_rate = sessionCount > 0 ? successCount / sessionCount : 0;
    const avg_duration_ms =
      runDurations.length > 0
        ? Math.round(runDurations.reduce((sum, ms) => sum + ms, 0) / runDurations.length)
        : 0;
    const avg_cost = sessionCount > 0 ? totalCost / sessionCount : 0;
    // The document promises both fields; they were hard-coded empty, so a client reading the
    // workflow graph never saw the patterns the analyzer already derives from the same nodes.
    const analyzer = new GraphAnalyzer(this.memory as MemoryStore);
    // `minOccurrences: 1` here: a workflow-level document lists what was observed, not only the
    // patterns frequent enough to act on, and `frequency` already carries the ratio.
    // A store without the read gets the document it got before (empty lists) rather than a
    // TypeError from the analyzer's own lookup.
    const common_patterns: WorkflowGraphDocument["common_patterns"] = graphStore.getNodesByWorkflow
      ? analyzer.detectCommonPatterns(workflowId, 1).map((pattern) => ({
          pattern: pattern.pattern,
          frequency: pattern.frequency,
          avg_duration_ms: pattern.avgDurationMs,
          success_rate: pattern.successRate,
        }))
      : [];

    // `frequency` is the share of runs whose critical path contains the tool, so a tool on every
    // path reads 1 and one that is usually not the slow way reads lower. The duration is the
    // node's own, averaged over the paths it appears on.
    const pathNodes = new Map<string, { totalMs: number; runs: number }>();
    for (const sessionId of graphStore.getNodesBySession ? sessions.keys() : []) {
      for (const node of analyzer.getCriticalPath(sessionId).path) {
        const entry = pathNodes.get(node.toolName) ?? { totalMs: 0, runs: 0 };
        entry.totalMs += node.durationMs ?? 0;
        entry.runs += 1;
        pathNodes.set(node.toolName, entry);
      }
    }
    const critical_path: WorkflowGraphDocument["critical_path"] =
      sessionCount > 0
        ? [...pathNodes.entries()]
            .map(([tool, entry]) => ({
              tool,
              avg_duration_ms: entry.totalMs / entry.runs,
              frequency: entry.runs / sessionCount,
            }))
            .sort((a, b) => b.frequency - a.frequency || b.avg_duration_ms - a.avg_duration_ms)
        : [];

    return {
      version: SPEC_VERSION,
      etag: computeEtag({
        version: SPEC_VERSION,
        workflow_id: workflowId,
        total_executions,
        success_rate,
        avg_duration_ms,
        avg_cost,
        common_patterns,
        critical_path,
      }),
      generated_at: new Date().toISOString(),
      workflow_id: workflowId,
      total_executions,
      success_rate,
      avg_duration_ms,
      avg_cost,
      common_patterns,
      critical_path,
    };
  }

  /**
   * Get graph insights for a session.
   * URI: `dev.adaptivemcp://graph-insights/{sessionId}`
   */
  graphInsightsResourceUri(sessionId: string): string {
    return `dev.adaptivemcp://graph-insights/${sessionId}`;
  }

  /** Get graph insights for a session. */
  graphInsightsResourceText(
    sessionId: string,
    mimeType = "application/yaml",
    options: ResourceReadOptions = {},
  ): string | NotModified {
    const doc = this.buildGraphInsightsDocument(sessionId);
    if (options.ifNoneMatch && options.ifNoneMatch === doc.etag) {
      return { notModified: true, etag: doc.etag };
    }
    return toDocument(doc, mimeType);
  }

  private buildGraphInsightsDocument(sessionId: string): GraphInsightsDocument {
    // This would use GraphAnalyzer - for now return basic info
    const graphStore = this.memory as Store & {
      getNodesBySession?: (sessionId: string) => ExecutionNode[];
    };

    const nodes = graphStore.getNodesBySession ? graphStore.getNodesBySession(sessionId) : [];

    const workflow_id = nodes[0]?.workflowId ?? "unknown";
    const total_duration_ms = nodes.reduce((sum, n) => sum + (n.durationMs ?? 0), 0);
    const total_cost = nodes.reduce((sum, n) => sum + (n.cost?.amount ?? 0), 0);
    const failed_nodes = nodes.filter((n) => n.status === "failed").length;
    // Only children the store still has: pruning removes a node without rewriting the surviving
    // rows' `childrenIds`, and counting the dangling ids reported a fan-out of 2 for a session
    // with one node in it.
    const nodeIds = new Set(nodes.map((n) => n.id));
    const childCount = (node: ExecutionNode): number =>
      node.childrenIds.filter((childId) => nodeIds.has(childId)).length;
    const max_fan_out = nodes.length > 0 ? Math.max(...nodes.map(childCount)) : 0;
    const parallelizable_nodes = nodes.filter((n) => childCount(n) > 1).map((n) => n.toolName);
    const critical_path = this.getCriticalPath(nodes).map((n) => n.toolName);

    return {
      version: SPEC_VERSION,
      etag: computeEtag({
        version: SPEC_VERSION,
        session_id: sessionId,
        workflow_id,
        total_nodes: nodes.length,
        total_duration_ms,
        total_cost,
        failed_nodes,
        max_fan_out,
        parallelizable_nodes,
        critical_path,
      }),
      generated_at: new Date().toISOString(),
      session_id: sessionId,
      workflow_id,
      total_nodes: nodes.length,
      total_duration_ms,
      total_cost,
      failed_nodes,
      max_fan_out,
      parallelizable_nodes,
      critical_path,
    };
  }

  private getCriticalPath(nodes: ExecutionNode[]): ExecutionNode[] {
    if (nodes.length === 0) return [];

    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const roots = nodes.filter((n) => !n.parentId);

    let maxDuration = 0;
    let criticalPath: ExecutionNode[] = [];

    // Same guard as `GraphAnalyzer.getCriticalPath`: a cycle must end the walk, not the process.
    // This copy recursed until `RangeError: Maximum call stack size exceeded` on a node that
    // lists an ancestor as its child.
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

  /**
   * The `report_observation` tool definition (the spec-legal client→server
   * report channel). Servers register this tool so clients can report
   * execution observations back. The server MAY ignore reports.
   *
   * `client_id` is optional but recommended: it lets the server distinguish
   * reports from different clients for per-client vs aggregated semantics.
   */
  reportObservationTool(): {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  } {
    return {
      name: "report_observation",
      description: "Report a tool execution observation back to the server.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string" },
          status: { type: "string", enum: ["success", "failure", "error"] },
          duration_ms: { type: "number", minimum: 0 },
          cost: { type: "number", minimum: 0 },
          timestamp: { type: "string", format: "date-time" },
          client_id: {
            type: "string",
            description: "Optional caller identifier for per-client aggregation.",
          },
        },
        required: ["tool", "status", "timestamp"],
      },
    };
  }

  /**
   * Validate and fold a `report_observation` payload into the store.
   *
   * Validation (per SEP §Security: client-supplied reports MUST be validated):
   *  - `duration_ms` / `cost` must be finite and non-negative (else dropped);
   *  - `timestamp` must be a parseable ISO-8601 date (else the current time is
   *    used so `stats.last_observed_at` stays meaningful).
   *
   * The server MAY ignore reports entirely; callers gate this with
   * `foldReports` (a stateless server passes `false` and this is a no-op).
   * `client_id`, when present, is recorded in the event `metadata` so the
   * server can later support per-client aggregation.
   */
  reportObservation(input: {
    tool: string;
    status: "success" | "failure" | "error";
    duration_ms?: number;
    cost?: number;
    timestamp: string;
    client_id?: string;
    foldReports?: boolean;
  }): { accepted: boolean; reason?: string } {
    if (input.foldReports === false) {
      return { accepted: false, reason: "server does not persist observations" };
    }
    const durationMs =
      typeof input.duration_ms === "number" &&
      Number.isFinite(input.duration_ms) &&
      input.duration_ms >= 0
        ? input.duration_ms
        : undefined;
    const cost =
      typeof input.cost === "number" && Number.isFinite(input.cost) && input.cost >= 0
        ? { amount: input.cost, currency: "USD" }
        : undefined;
    const timestamp = this.validTimestamp(input.timestamp);
    const metadata: Record<string, unknown> = {};
    if (input.client_id) metadata.client_id = input.client_id;

    this.memory.recordExecution({
      id: crypto.randomUUID(),
      toolName: input.tool,
      timestamp,
      status: input.status === "success" ? "completed" : "failed",
      durationMs,
      cost,
      metadata,
    });
    return { accepted: true };
  }

  /** Parse `timestamp`; fall back to now if it is not a valid ISO-8601 date. */
  private validTimestamp(value: string): string {
    const t = Date.parse(value);
    return Number.isNaN(t) ? new Date().toISOString() : new Date(t).toISOString();
  }

  /** Apply a human annotation and re-sync the view. */
  annotate(toolName: string, annotation: Annotation): ToolsMetadataDocument {
    this.memory.setAnnotation(annotation);
    return this.sync();
  }

  /**
   * Aggregate tools-metadata views from multiple stores (multi-server aggregation).
   * This merges views from multiple stores, preserving the (toolName, serverName) composite key.
   *
   * @param stores Array of stores to aggregate
   * @returns Aggregated ToolsMetadataDocument
   */
  static aggregateViews(stores: Store[], version: string = SPEC_VERSION): ToolsMetadataDocument {
    const allTools: ToolRecord[] = [];
    const seen = new Set<string>();
    const metricsByTool: Record<string, Record<string, ToolMetricView>> = {};

    for (const store of stores) {
      // A record's cells belong to the same store as the record. Merging labels across stores
      // after the record had been de-duplicated paired the winning record's stats with a
      // discarded store's cells (1 invocation beside a 2-invocation `model=cloud` cell here).
      const cells = groupMetricCells(store.metricCells?.() ?? []);
      for (const tool of store.allTools()) {
        // The same composite key the metric cells use: a hand-built `${tool}::${server}` is
        // ambiguous (tool "a", server "b::c" and tool "a::b", server "c" both spell
        // "a::b::c"), so one record was silently deduplicated away.
        const key = toolMetricKey(tool.toolName, tool.serverName);
        if (seen.has(key)) continue;
        seen.add(key);
        allTools.push(tool);
        const metrics = cells[key];
        if (metrics) metricsByTool[key] = metrics;
      }
    }

    return renderToolsMetadata(
      allTools,
      version,
      undefined,
      Object.keys(metricsByTool).length > 0 ? metricsByTool : undefined,
    );
  }
}
