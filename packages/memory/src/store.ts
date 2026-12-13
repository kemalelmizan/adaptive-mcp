import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { DatabaseSyncOptions } from "node:sqlite";
import type {
  ActionStep,
  Annotation,
  Insight,
  MetricCell,
  MetricDimensions,
  ModelStats,
  ContextEvent,
  ContextStat,
  ContextEdge,
  ContextRelation,
  ContextLifecycle,
  ContextLifecycleState,
  PlanStep,
  Recommendation,
  RecommendationType,
  StepFilter,
  StepRecord,
  Store,
  Task,
  TaskFilter,
  TaskPatch,
  TaskStatus,
  ToolExecutionEvent,
  ToolRecord,
  ToolStats,
  ExecutionNode,
  Suspension,
  SuspensionKind,
  SuspensionResolution,
  SuspensionStatus,
} from "@adaptivemcp/spec";
import { runMigrations } from "./migrations.js";

/**
 * `node:sqlite` is a builtin, but younger than most bundlers' builtin lists, so
 * a bare `import "node:sqlite"` is mis-resolved when this package is consumed as
 * a dependency (Vite/Rollup try to resolve it as the package `sqlite`). Load it
 * via `createRequire` at runtime instead, with a type-only import for the types.
 */
type DatabaseSync = import("node:sqlite").DatabaseSync;
const { DatabaseSync: DatabaseSyncCtor } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

export interface MemoryStorePragmaOptions {
  journalMode?: string;
  synchronous?: string;
  busyTimeoutMs?: number;
}

export interface MemoryStoreOptions {
  /** Path to the SQLite database file. Use ":memory:" for an in-memory store. */
  path?: string;
  dbOptions?: DatabaseSyncOptions;
  /**
   * PRAGMA overrides. `journalMode` is ignored for `:memory:` stores, since
   * WAL requires a file on disk. Defaults: journalMode "WAL", synchronous
   * "NORMAL", busyTimeoutMs 5000. `foreign_keys` is always enabled.
   */
  pragmas?: MemoryStorePragmaOptions;
  /** When set, `recordExecutionNode` opportunistically prunes nodes older than `maxAgeMs`. */
  retention?: { maxAgeMs: number };
  /**
   * Cardinality guardrail for metric cells: cap the number of distinct `model`
   * dimensions per tool; new models past the cap fold into a single `other`
   * bucket. Defaults to 8.
   */
  metricCardinality?: { maxModelsPerTool?: number };
}

const DEFAULT_PRAGMAS: Required<MemoryStorePragmaOptions> = {
  journalMode: "WAL",
  synchronous: "NORMAL",
  busyTimeoutMs: 5000,
};

/** Opportunistic pruning is throttled to at most once per this interval, to avoid a DELETE scan on every write. */
const RETENTION_CHECK_INTERVAL_MS = 60 * 60 * 1000;

interface ToolRow {
  tool_name: string;
  server_name: string;
  annotation: string;
  insights: string;
  recommendations: string;
  stats: string;
  updated_at: string;
}

interface ExecutionNodeRow {
  id: string;
  tool_name: string;
  server_name: string | null;
  session_id: string;
  workflow_id: string | null;
  parent_id: string | null;
  children_ids: string;
  timestamp: string;
  duration_ms: number | null;
  status: string;
  input: string | null;
  output: string | null;
  error: string | null;
  model: string | null;
  cost: string | null;
  metadata: string | null;
}

/**
 * `server_name` is part of the primary key, not just a stored column: two
 * different MCP servers may expose a tool with the same name, and keying on
 * `tool_name` alone would let one server's record silently overwrite the
 * other's. It defaults to `''` (rather than being nullable) because SQLite
 * treats every NULL as distinct in a UNIQUE/PRIMARY KEY index, which would
 * defeat the composite key for the common case where the server is unknown.
 */
const UNKNOWN_SERVER = "";

/**
 * Reserved metric-cell scope for context loads. It is not a tool and never gets a
 * `tools` record; the cells live beside tool cells so one store, one fold.
 */
export const CONTEXT_SCOPE = "context";

/**
 * SQLite-backed store for Adaptive MCP.
 *
 * All tool metadata — annotations, learned insights, recommendations, and raw
 * stats — is persisted here. The YAML tools-metadata view is a *derived*
 * projection of this store, never the source of truth.
 */
export class MemoryStore implements Store {
  private db: DatabaseSync;
  private readonly isMemory: boolean;
  private readonly retention?: { maxAgeMs: number };
  private readonly maxModelsPerTool: number;
  private lastPrunedAt = 0;

  constructor(options: MemoryStoreOptions = {}) {
    const path = options.path ?? ":memory:";
    this.isMemory = path === ":memory:";
    this.retention = options.retention;
    this.maxModelsPerTool = options.metricCardinality?.maxModelsPerTool ?? 8;
    try {
      this.db = new DatabaseSyncCtor(path, options.dbOptions ?? {});

      const pragmas = { ...DEFAULT_PRAGMAS, ...options.pragmas };
      if (!this.isMemory) {
        this.db.exec(`PRAGMA journal_mode = ${pragmas.journalMode}`);
      }
      this.db.exec(`PRAGMA synchronous = ${pragmas.synchronous}`);
      this.db.exec(`PRAGMA foreign_keys = ON`);
      this.db.exec(`PRAGMA busy_timeout = ${pragmas.busyTimeoutMs}`);

      runMigrations(this.db);
    } catch (error) {
      // `node:sqlite` says "unable to open database file" or "file is not a database" and
      // stops there, so a host opening a store at startup cannot tell which path it was —
      // and the second error only surfaces at the first statement, not at `open`.
      throw new Error(
        `could not open the memory store at "${path}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Ensure a tool record exists, seeding it with an empty annotation.
   *
   * - When `serverName` is omitted, reuses whatever record already exists for
   *   that `toolName` (any server) rather than creating a second,
   *   disconnected row — callers that don't know the server shouldn't
   *   fragment a tool they've already ensured elsewhere with a known server.
   * - When `serverName` is given but no exact match exists, "claims" an
   *   unclaimed record (one created by a serverName-less caller, e.g. a human
   *   annotation set before any execution was observed) instead of
   *   fragmenting it into a second row — the first time a server becomes
   *   known for a tool, its prior annotation/insights/recommendations carry
   *   forward onto that server's row.
   */
  ensureTool(toolName: string, serverName?: string): ToolRecord {
    const existing = this.getTool(toolName, serverName);
    if (existing) return existing;

    if (serverName !== undefined) {
      const unclaimed = this.getTool(toolName, UNKNOWN_SERVER);
      if (unclaimed) return this.claimServer(unclaimed, serverName);
    }

    const now = new Date().toISOString();
    const record: ToolRecord = {
      toolName,
      serverName,
      annotation: { toolName, serverName },
      insights: [],
      recommendations: [],
      stats: emptyStats(),
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO tools (tool_name, server_name, annotation, insights, recommendations, stats, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        toolName,
        serverName ?? UNKNOWN_SERVER,
        JSON.stringify(record.annotation),
        JSON.stringify(record.insights),
        JSON.stringify(record.recommendations),
        JSON.stringify(record.stats),
        now,
      );
    return record;
  }

  /** Reassign an unclaimed row's `server_name` in place once it's learned. */
  private claimServer(record: ToolRecord, serverName: string): ToolRecord {
    const updated: ToolRecord = {
      ...record,
      serverName,
      annotation: { ...record.annotation, serverName },
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE tools SET server_name = ?, annotation = ?, updated_at = ? WHERE tool_name = ? AND server_name = ?`,
      )
      .run(
        serverName,
        JSON.stringify(updated.annotation),
        updated.updatedAt,
        record.toolName,
        UNKNOWN_SERVER,
      );
    return updated;
  }

  /**
   * Read a single tool record. When `serverName` is given, looks up the exact
   * `(toolName, serverName)` row. Otherwise falls back to the most recently
   * updated row with that `toolName` — correct as long as the name isn't
   * shared across servers, ambiguous (but non-crashing) if it is.
   */
  getTool(toolName: string, serverName?: string): ToolRecord | undefined {
    const row =
      serverName !== undefined
        ? (this.db
            .prepare(`SELECT * FROM tools WHERE tool_name = ? AND server_name = ?`)
            .get(toolName, serverName) as unknown as ToolRow | undefined)
        : (this.db
            .prepare(`SELECT * FROM tools WHERE tool_name = ? ORDER BY updated_at DESC LIMIT 1`)
            .get(toolName) as unknown as ToolRow | undefined);
    return row ? deserialize(row) : undefined;
  }

  allTools(): ToolRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM tools ORDER BY tool_name, server_name`)
      .all() as unknown as ToolRow[];
    return rows.map(deserialize);
  }

  /** Persist a human-written annotation (the static metadata layer). */
  setAnnotation(annotation: Annotation): ToolRecord {
    const record = this.ensureTool(annotation.toolName, annotation.serverName);
    const updated: ToolRecord = {
      ...record,
      annotation: { ...record.annotation, ...annotation },
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    return updated;
  }

  /** Record a learned insight derived from observed behavior. */
  addInsight(insight: Insight): ToolRecord {
    const record = this.ensureTool(insight.toolName, insight.serverName);
    const insights = [...record.insights.filter((i) => i.key !== insight.key), insight];
    const updated: ToolRecord = {
      ...record,
      insights,
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    return updated;
  }

  /**
   * Remove one learned insight by key; a no-op when the key is absent (the
   * record is returned unchanged, so a read-only evaluation does not churn
   * `updatedAt`).
   */
  clearInsight(toolName: string, key: string, serverName?: string): ToolRecord {
    const record = this.ensureTool(toolName, serverName);
    const insights = record.insights.filter((i) => i.key !== key);
    if (insights.length === record.insights.length) return record;
    const updated: ToolRecord = {
      ...record,
      insights,
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    return updated;
  }

  /** Store a suggested adaptation. */
  addRecommendation(rec: Recommendation): ToolRecord {
    const record = this.ensureTool(rec.toolName, rec.serverName);
    const updated: ToolRecord = {
      ...record,
      recommendations: [...record.recommendations, rec],
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    return updated;
  }

  /**
   * Remove all recommendations of a given type for a tool. Used by the routing,
   * orchestration, and approval packages so each adaptation pass recomputes its
   * own recommendations instead of appending duplicates on every observation.
   */
  clearRecommendations(
    toolName: string,
    type: RecommendationType,
    serverName?: string,
  ): ToolRecord {
    const record = this.ensureTool(toolName, serverName);
    const updated: ToolRecord = {
      ...record,
      recommendations: record.recommendations.filter((r) => r.type !== type),
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    return updated;
  }

  /** Fold a tool execution event into the persisted stats. */
  recordExecution(event: ToolExecutionEvent): ToolRecord {
    const record = this.ensureTool(event.toolName, event.serverName);
    const stats = foldEvent(record.stats, event);
    const updated: ToolRecord = {
      ...record,
      serverName: record.serverName ?? event.serverName,
      stats,
      updatedAt: new Date().toISOString(),
    };
    this.write(updated);
    this.foldMetricCells(event);
    return updated;
  }

  /**
   * Read pre-aggregated metric cells (bounded dimensional rollups). This is the
   * durable, queryable metadata layer that replaces a raw events table.
   */
  metricCells(options: { toolName?: string; serverName?: string } = {}): MetricCell[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.toolName !== undefined) {
      clauses.push("tool_name = ?");
      params.push(options.toolName);
    }
    if (options.serverName !== undefined) {
      clauses.push("server_name = ?");
      params.push(options.serverName);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM metric_cells${where} ORDER BY tool_name, server_name, dims_key`)
      .all(...params) as unknown as MetricCellRow[];
    return rows.map(deserializeMetricCell);
  }

  /**
   * Per-model performance for a tool, read from its per-model metric cells.
   *
   * Without a `serverName`, the same tool name across servers is summed. That is
   * the honest reading of "this tool" when the store was not told which server —
   * unlike `getTool`, which resolves the ambiguity by recency.
   */
  modelStats(toolName: string, serverName?: string): ModelStats[] {
    return modelStatsFromCells(
      this.metricCells(serverName === undefined ? { toolName } : { toolName, serverName }),
    );
  }

  /**
   * Record one context load. It folds into a metric cell under the reserved
   * `context` scope: a bounded counter update, and no `tools` row — a context item
   * is not a tool and must not appear in the tool view.
   */
  recordContext(event: ContextEvent): void {
    const now = event.timestamp ?? new Date().toISOString();
    const dimensions: MetricDimensions = {
      contextItem: event.item,
      contextKind: event.kind,
    };
    const key = dimsKey(dimensions);
    const existing = this.readMetricCell(CONTEXT_SCOPE, CONTEXT_SCOPE, "all", key);
    const synthetic: ToolExecutionEvent = {
      id: event.id ?? randomUUID(),
      toolName: CONTEXT_SCOPE,
      serverName: CONTEXT_SCOPE,
      sessionId: event.sessionId,
      timestamp: now,
      status: "completed",
      cost: event.tokens !== undefined ? { inputTokens: event.tokens } : undefined,
      metadata: event.reason !== undefined ? { reason: event.reason } : undefined,
    };
    this.writeMetricCell(foldMetricCell(existing, synthetic, dimensions, "all", now), key);
  }

  /** Per-item load counts and estimated cost, most-loaded first. */
  contextStats(): ContextStat[] {
    return this.metricCells({ toolName: CONTEXT_SCOPE, serverName: CONTEXT_SCOPE })
      .filter((cell) => cell.window === "all" && cell.dimensions.contextItem !== undefined)
      .map((cell) => ({
        item: cell.dimensions.contextItem!,
        kind: cell.dimensions.contextKind ?? "unknown",
        loads: cell.invocations,
        tokens: cell.tokenInSum,
        lastSeen: cell.lastSeen,
      }))
      .sort((a, b) => b.loads - a.loads || a.item.localeCompare(b.item));
  }

  /**
   * Record one dependency edge between context items. Idempotent per relation: the
   * same `(from, to, relation)` replaces itself rather than piling up, so a host can
   * re-derive its edges on every startup without growing the table.
   */
  recordContextEdge(edge: ContextEdge): void {
    const relation = edge.relation ?? "requires";
    // Pointer order is meaningful: a document lists what to read first. An explicit
    // ordinal wins; otherwise append, so a host recording in declaration order needs to
    // think about nothing. Re-recording the same edge replaces it in place.
    const ordinal =
      edge.ordinal ??
      (
        this.db
          .prepare(`SELECT MAX(ordinal) AS max FROM context_edges WHERE from_item = ?`)
          .get(edge.from) as { max: number | null } | undefined
      )?.max ??
      -1;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO context_edges
           (from_item, to_item, relation, ordinal, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        edge.from,
        edge.to,
        relation,
        edge.ordinal ?? ordinal + 1,
        edge.reason ?? null,
        edge.createdAt ?? new Date().toISOString(),
      );
  }

  /** Every recorded edge, or those leaving one item, in a stable order. */
  contextEdges(from?: string): ContextEdge[] {
    // Order by what the host declared, not by the target's name: a host following these
    // edges must follow them in the order the document listed them.
    const rows = (from === undefined
      ? this.db
          .prepare(`SELECT * FROM context_edges ORDER BY from_item, relation, ordinal, to_item`)
          .all()
      : this.db
          .prepare(
            `SELECT * FROM context_edges WHERE from_item = ? ORDER BY relation, ordinal, to_item`,
          )
          .all(from)) as unknown as Array<{
      from_item: string;
      to_item: string;
      relation: string;
      ordinal: number;
      reason: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      from: row.from_item,
      to: row.to_item,
      relation: row.relation as ContextRelation,
      ordinal: row.ordinal,
      ...(row.reason !== null ? { reason: row.reason } : {}),
      createdAt: row.created_at,
    }));
  }

  /**
   * Write the retention record for a context item. Idempotent by `item`: the record is
   * the current decision, not a history, so a sweep can rewrite it without the table
   * growing. Eviction is `DELETE`, which the host does through its own policy.
   */
  setContextLifecycle(record: ContextLifecycle): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO context_lifecycle
         (item, kind, state, pinned, expires_at, archived_at, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.item,
        record.kind,
        record.state,
        record.pinned ? 1 : 0,
        record.expiresAt ?? null,
        record.archivedAt ?? null,
        record.reason ?? null,
        record.updatedAt,
      );
  }

  /** The retention record for one item, if any. */
  contextLifecycle(item: string): ContextLifecycle | undefined {
    const row = this.db
      .prepare(`SELECT * FROM context_lifecycle WHERE item = ?`)
      .get(item) as unknown as LifecycleRow | undefined;
    return row ? lifecycleFromRow(row) : undefined;
  }

  /** Retention records, optionally filtered by state, in item order. */
  contextLifecycles(options: { state?: ContextLifecycleState } = {}): ContextLifecycle[] {
    const rows = (options.state === undefined
      ? this.db.prepare(`SELECT * FROM context_lifecycle ORDER BY item`).all()
      : this.db
          .prepare(`SELECT * FROM context_lifecycle WHERE state = ? ORDER BY item`)
          .all(options.state)) as unknown as LifecycleRow[];
    return rows.map(lifecycleFromRow);
  }

  /** Pre-aggregate an event into the bounded set of metric cells it belongs to. */
  private foldMetricCells(event: ToolExecutionEvent): void {
    const now = event.timestamp ?? new Date().toISOString();
    const model =
      event.model !== undefined
        ? this.capModel(event.toolName, event.serverName ?? UNKNOWN_SERVER, event.model)
        : undefined;
    for (const dimensions of cellDimensionsFor(event, model)) {
      const key = dimsKey(dimensions);
      // The overall `{}` cell also gets an hourly window (for drift); dimensioned
      // cells keep only the lifetime aggregate to bound write amplification.
      const windows = Object.keys(dimensions).length === 0 ? ["all", windowKey(now)] : ["all"];
      for (const window of windows) {
        const existing = this.readMetricCell(
          event.toolName,
          event.serverName ?? UNKNOWN_SERVER,
          window,
          key,
        );
        this.writeMetricCell(foldMetricCell(existing, event, dimensions, window, now), key);
      }
    }
  }

  /**
   * Cardinality guardrail: fold new models past the per-tool cap into a single
   * `other` bucket. Existing models and the bucket itself always pass through.
   */
  private capModel(toolName: string, serverName: string, model: string): string {
    if (model === "other") return model;
    const rows = this.db
      .prepare(
        `SELECT dims FROM metric_cells WHERE tool_name = ? AND server_name = ? AND window = 'all'`,
      )
      .all(toolName, serverName) as unknown as { dims: string }[];
    const models = new Set<string>();
    for (const row of rows) {
      const dims = JSON.parse(row.dims) as MetricDimensions;
      if (dims.model) models.add(dims.model);
    }
    if (models.has(model) || models.size < this.maxModelsPerTool) return model;
    return "other";
  }

  private readMetricCell(
    toolName: string,
    serverName: string,
    window: string,
    dimsKeyValue: string,
  ): MetricCell | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM metric_cells WHERE tool_name = ? AND server_name = ? AND window = ? AND dims_key = ?`,
      )
      .get(toolName, serverName, window, dimsKeyValue) as unknown as MetricCellRow | undefined;
    return row ? deserializeMetricCell(row) : undefined;
  }

  private writeMetricCell(cell: MetricCell, dimsKeyValue: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO metric_cells (
           tool_name, server_name, window, dims_key, dims,
           invocations, failures, attempts, error_codes,
           duration_sum, duration_count, duration_hist,
           token_in_sum, token_out_sum, token_count, cost_sum,
           ewma_failure_rate, ewma_duration_ms, first_seen, last_seen, exemplars
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cell.toolName,
        cell.serverName ?? UNKNOWN_SERVER,
        cell.window,
        dimsKeyValue,
        JSON.stringify(cell.dimensions),
        cell.invocations,
        cell.failures,
        cell.attempts,
        JSON.stringify(cell.errorCodes),
        cell.durationSum,
        cell.durationCount,
        JSON.stringify(cell.durationHistogram),
        cell.tokenInSum,
        cell.tokenOutSum,
        cell.tokenCount,
        cell.costSum,
        cell.ewmaFailureRate ?? null,
        cell.ewmaDurationMs ?? null,
        cell.firstSeen,
        cell.lastSeen,
        JSON.stringify(cell.exemplars),
      );
  }

  /** `server_name` is part of the primary key, so it's matched in WHERE, not reassigned in SET. */
  private write(record: ToolRecord): void {
    this.db
      .prepare(
        `UPDATE tools
         SET annotation = ?, insights = ?, recommendations = ?, stats = ?, updated_at = ?
         WHERE tool_name = ? AND server_name = ?`,
      )
      .run(
        JSON.stringify(record.annotation),
        JSON.stringify(record.insights),
        JSON.stringify(record.recommendations),
        JSON.stringify(record.stats),
        record.updatedAt,
        record.toolName,
        record.serverName ?? UNKNOWN_SERVER,
      );
  }

  /** Record an execution node in the graph. */
  recordExecutionNode(node: ExecutionNode): ExecutionNode {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO execution_nodes (id, tool_name, server_name, session_id, workflow_id, parent_id, children_ids, timestamp, duration_ms, status, input, output, error, model, cost, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.id,
        node.toolName,
        node.serverName ?? null,
        node.sessionId,
        node.workflowId ?? null,
        node.parentId ?? null,
        JSON.stringify(node.childrenIds ?? []),
        node.timestamp,
        node.durationMs ?? null,
        node.status,
        node.input ? JSON.stringify(node.input) : null,
        node.output ? JSON.stringify(node.output) : null,
        node.error ? JSON.stringify(node.error) : null,
        node.model ?? null,
        node.cost ? JSON.stringify(node.cost) : null,
        node.metadata ? JSON.stringify(node.metadata) : null,
      );
    this.maybeOpportunisticPrune();
    return node;
  }

  /**
   * Delete execution nodes older than `olderThanMs`. Does not cascade-clean
   * dangling `parent_id`/`children_ids` references left on surviving rows —
   * acceptable for a best-effort retention pass; callers relying on strict
   * graph integrity should prune with generous windows.
   */
  pruneExecutionNodes(olderThanMs: number, now: number = Date.now()): { deleted: number } {
    const cutoff = new Date(now - olderThanMs).toISOString();
    const result = this.db.prepare(`DELETE FROM execution_nodes WHERE timestamp < ?`).run(cutoff);
    this.lastPrunedAt = now;
    return { deleted: Number(result.changes) };
  }

  private maybeOpportunisticPrune(): void {
    if (!this.retention) return;
    const now = Date.now();
    if (now - this.lastPrunedAt < RETENTION_CHECK_INTERVAL_MS) return;
    this.pruneExecutionNodes(this.retention.maxAgeMs, now);
    this.pruneMetricCells(this.retention.maxAgeMs, now);
  }

  /** Delete hourly (non-`all`) metric cells older than `olderThanMs`; `all` is kept. */
  pruneMetricCells(olderThanMs: number, now: number = Date.now()): { deleted: number } {
    const cutoff = new Date(now - olderThanMs).toISOString();
    const result = this.db
      .prepare(`DELETE FROM metric_cells WHERE window != 'all' AND last_seen < ?`)
      .run(cutoff);
    return { deleted: Number(result.changes) };
  }

  /** Get an execution node by ID. */
  getExecutionNode(id: string): ExecutionNode | undefined {
    const row = this.db.prepare(`SELECT * FROM execution_nodes WHERE id = ?`).get(id) as unknown as
      ExecutionNodeRow | undefined;
    return row ? deserializeExecutionNode(row) : undefined;
  }

  /** Get all nodes for a session. */
  getNodesBySession(sessionId: string): ExecutionNode[] {
    const rows = this.db
      .prepare(`SELECT * FROM execution_nodes WHERE session_id = ? ORDER BY timestamp`)
      .all(sessionId) as unknown as ExecutionNodeRow[];
    return rows.map(deserializeExecutionNode);
  }

  /** Get all nodes for a workflow (across sessions). */
  getNodesByWorkflow(workflowId: string): ExecutionNode[] {
    const rows = this.db
      .prepare(`SELECT * FROM execution_nodes WHERE workflow_id = ? ORDER BY timestamp`)
      .all(workflowId) as unknown as ExecutionNodeRow[];
    return rows.map(deserializeExecutionNode);
  }

  /** Get every distinct workflow ID that has at least one recorded execution node. */
  getWorkflowIds(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT workflow_id FROM execution_nodes WHERE workflow_id IS NOT NULL`)
      .all() as unknown as { workflow_id: string }[];
    return rows.map((r) => r.workflow_id);
  }

  /** Get every distinct session ID that has at least one recorded execution node. */
  getSessionIds(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT session_id FROM execution_nodes`)
      .all() as unknown as { session_id: string }[];
    return rows.map((r) => r.session_id);
  }

  /** Get children of a node. */
  getChildren(parentId: string): ExecutionNode[] {
    const parent = this.getExecutionNode(parentId);
    if (!parent) return [];
    const childIds = parent.childrenIds;
    if (childIds.length === 0) return [];
    const placeholders = childIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM execution_nodes WHERE id IN (${placeholders})`)
      .all(...childIds) as unknown as ExecutionNodeRow[];
    return rows.map(deserializeExecutionNode);
  }

  /** Get parent of a node. */
  getParent(childId: string): ExecutionNode | undefined {
    const child = this.getExecutionNode(childId);
    if (!child || !child.parentId) return undefined;
    return this.getExecutionNode(child.parentId);
  }

  /** Get root nodes (no parent) for a session. */
  getRootNodes(sessionId: string): ExecutionNode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_nodes WHERE session_id = ? AND parent_id IS NULL ORDER BY timestamp`,
      )
      .all(sessionId) as unknown as ExecutionNodeRow[];
    return rows.map(deserializeExecutionNode);
  }

  /** Get leaf nodes (no children) for a session. */
  getLeafNodes(sessionId: string): ExecutionNode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM execution_nodes WHERE session_id = ? AND children_ids = '[]' ORDER BY timestamp`,
      )
      .all(sessionId) as unknown as ExecutionNodeRow[];
    return rows.map(deserializeExecutionNode);
  }

  /** Update children IDs of a parent node. */
  updateChildrenIds(parentId: string, childrenIds: string[]): void {
    this.db
      .prepare(`UPDATE execution_nodes SET children_ids = ? WHERE id = ?`)
      .run(JSON.stringify(childrenIds), parentId);
  }
  // Suspensions — the durable half of pause/resume (ADR-004). The host owns the
  // policy; this only stores and resolves what the host decided to pause on.

  /** Persist a suspension (a run paused awaiting a human). */
  recordSuspension(suspension: Suspension): Suspension {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO suspensions (id, session_id, kind, question, response_schema, resume_state, status, answer, reason, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        suspension.id,
        suspension.sessionId,
        suspension.kind,
        suspension.question,
        suspension.responseSchema ? JSON.stringify(suspension.responseSchema) : null,
        suspension.resumeState ? JSON.stringify(suspension.resumeState) : null,
        suspension.status,
        suspension.answer === undefined ? null : JSON.stringify(suspension.answer),
        suspension.reason ?? null,
        suspension.createdAt,
        suspension.resolvedAt ?? null,
      );
    return suspension;
  }

  /** Read one suspension by id. */
  getSuspension(id: string): Suspension | undefined {
    const row = this.db.prepare(`SELECT * FROM suspensions WHERE id = ?`).get(id) as unknown as
      SuspensionRow | undefined;
    return row ? deserializeSuspension(row) : undefined;
  }

  /** Every suspension for a session, newest first; filtered by status when given. */
  getSuspensions(sessionId: string, status?: SuspensionStatus): Suspension[] {
    const rows = (status
      ? this.db
          .prepare(
            `SELECT * FROM suspensions WHERE session_id = ? AND status = ? ORDER BY created_at DESC`,
          )
          .all(sessionId, status)
      : this.db
          .prepare(`SELECT * FROM suspensions WHERE session_id = ? ORDER BY created_at DESC`)
          .all(sessionId)) as unknown as SuspensionRow[];
    return rows.map(deserializeSuspension);
  }

  /**
   * Resolve a suspension — with an answer, or with the reason it was not
   * answered. Idempotent: an already-resolved record is returned unchanged, so a
   * replayed resume cannot overwrite the first answer.
   */
  resolveSuspension(id: string, resolution: SuspensionResolution): Suspension | undefined {
    const existing = this.getSuspension(id);
    if (!existing) return undefined;
    if (existing.status !== "pending") return existing;
    return this.recordSuspension({
      ...existing,
      status: resolution.status,
      answer: resolution.status === "answered" ? resolution.answer : existing.answer,
      reason: resolution.reason ?? existing.reason,
      resolvedAt: new Date().toISOString(),
    });
  }

  // Tasks + typed memory steps — the durable half of ADR-004's shared task list
  // and planning steps. The coordinator and the planning pass are the host's;
  // this stores what they decided.

  /** Persist a task (an upsert), replacing its dependency list. */
  recordTask(task: Task): Task {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tasks (id, session_id, title, description, status, assignee, parent_id, result, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.sessionId,
        task.title,
        task.description ?? null,
        task.status,
        task.assignee ?? null,
        task.parentId ?? null,
        task.result ?? null,
        task.notes ?? null,
        task.createdAt,
        task.updatedAt ?? null,
      );
    this.db.prepare(`DELETE FROM task_dependencies WHERE task_id = ?`).run(task.id);
    const insertDependency = this.db.prepare(
      `INSERT OR REPLACE INTO task_dependencies (task_id, depends_on, ord) VALUES (?, ?, ?)`,
    );
    task.dependencies.forEach((dependsOn, ord) => insertDependency.run(task.id, dependsOn, ord));
    return task;
  }

  /** Read one task by id. */
  getTask(id: string): Task | undefined {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as unknown as
      TaskRow | undefined;
    return row ? this.tasksFromRows([row])[0] : undefined;
  }

  /** A session's tasks, oldest first; filtered when given. */
  getTasks(sessionId: string, filter: TaskFilter = {}): Task[] {
    const clauses = ["session_id = ?"];
    const params: string[] = [sessionId];
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.assignee) {
      clauses.push("assignee = ?");
      params.push(filter.assignee);
    }
    if (filter.parentId) {
      clauses.push("parent_id = ?");
      params.push(filter.parentId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`)
      .all(...params) as unknown as TaskRow[];
    return this.tasksFromRows(rows);
  }

  /** Merge a partial update into a task and stamp `updatedAt`. */
  updateTask(id: string, patch: TaskPatch): Task | undefined {
    const existing = this.getTask(id);
    if (!existing) return undefined;
    // Transitions are deliberately not policed here: a host may skip states
    // (`pending` → `cancelled`), reopen one, or assign and complete in one step.
    return this.recordTask({ ...existing, ...patch, updatedAt: new Date().toISOString() });
  }

  /**
   * `pending` tasks whose every dependency is `completed`, oldest first. A
   * dependency id that matches no task counts as unmet — a typo must fail
   * closed, not silently start work.
   */
  readyTasks(sessionId: string): Task[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         WHERE t.session_id = ?
           AND t.status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM task_dependencies d
             LEFT JOIN tasks dep ON dep.id = d.depends_on
             WHERE d.task_id = t.id AND (dep.id IS NULL OR dep.status <> 'completed')
           )
         ORDER BY t.created_at ASC, t.id ASC`,
      )
      .all(sessionId) as unknown as TaskRow[];
    return this.tasksFromRows(rows);
  }

  /** Append a typed memory step — an action or a plan. */
  recordStep<T extends ActionStep | PlanStep>(step: T): T {
    // `step.kind` cannot narrow a generic `T`, so the check is made explicit.
    const action = step.kind === "action" ? (step as ActionStep) : undefined;
    const plan = step.kind === "plan" ? (step as PlanStep) : undefined;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO steps (id, session_id, kind, summary, tool_name, error, duration_ms, correlation_id, plan, reasoning, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        step.id,
        step.sessionId,
        step.kind,
        action?.summary ?? null,
        action?.toolName ?? null,
        action?.error ?? null,
        action?.durationMs ?? null,
        action?.correlationId ?? null,
        plan ? JSON.stringify(plan.steps) : null,
        plan?.reasoning ?? null,
        step.createdAt,
      );
    return step;
  }

  /** Read one step by id. */
  getStep(id: string): StepRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM steps WHERE id = ?`).get(id) as unknown as
      StepRow | undefined;
    return row ? deserializeStep(row) : undefined;
  }

  /**
   * A session's history in order: tasks, action steps and plan steps merged,
   * oldest first. Ties break on id so the order is stable across reads.
   */
  getSteps(sessionId: string, filter: StepFilter = {}): StepRecord[] {
    const records: StepRecord[] = [];
    if (filter.kind === undefined || filter.kind === "task") {
      records.push(...this.getTasks(sessionId));
    }
    if (filter.kind === undefined || filter.kind !== "task") {
      const kind = filter.kind;
      const rows = (kind
        ? this.db
            .prepare(
              `SELECT * FROM steps WHERE session_id = ? AND kind = ? ORDER BY created_at ASC, id ASC`,
            )
            .all(sessionId, kind)
        : this.db
            .prepare(`SELECT * FROM steps WHERE session_id = ? ORDER BY created_at ASC, id ASC`)
            .all(sessionId)) as unknown as StepRow[];
      records.push(...rows.map(deserializeStep));
    }
    return records.sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1,
    );
  }

  /** Load the dependency lists for a batch of tasks in one query. */
  private taskDependencies(taskIds: string[]): Map<string, string[]> {
    const byTask = new Map<string, string[]>();
    if (taskIds.length === 0) return byTask;
    const placeholders = taskIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT task_id, depends_on FROM task_dependencies WHERE task_id IN (${placeholders}) ORDER BY task_id ASC, ord ASC`,
      )
      .all(...taskIds) as unknown as { task_id: string; depends_on: string }[];
    for (const row of rows) {
      byTask.set(row.task_id, [...(byTask.get(row.task_id) ?? []), row.depends_on]);
    }
    return byTask;
  }

  private tasksFromRows(rows: TaskRow[]): Task[] {
    const dependencies = this.taskDependencies(rows.map((row) => row.id));
    return rows.map((row) => taskFromRow(row, dependencies.get(row.id) ?? []));
  }
}

interface TaskRow {
  id: string;
  session_id: string;
  title: string;
  description: string | null;
  status: string;
  assignee: string | null;
  parent_id: string | null;
  result: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string | null;
}

interface StepRow {
  id: string;
  session_id: string;
  kind: string;
  summary: string | null;
  tool_name: string | null;
  error: string | null;
  duration_ms: number | null;
  correlation_id: string | null;
  plan: string | null;
  reasoning: string | null;
  created_at: string;
}

function taskFromRow(row: TaskRow, dependencies: string[]): Task {
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: "task",
    title: row.title,
    description: row.description ?? undefined,
    status: row.status as TaskStatus,
    assignee: row.assignee ?? undefined,
    dependencies,
    parentId: row.parent_id ?? undefined,
    result: row.result ?? undefined,
    notes: row.notes ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? undefined,
  };
}

/**
 * One row of `steps` as its record. Anything that is not a plan is read back as
 * an action step — the column is written only by `recordStep`, so an unexpected
 * `kind` means a foreign writer, and losing the step is worse than mislabelling
 * it.
 */
function deserializeStep(row: StepRow): StepRecord {
  if (row.kind === "plan") {
    return {
      id: row.id,
      sessionId: row.session_id,
      kind: "plan",
      steps: row.plan ? (JSON.parse(row.plan) as string[]) : [],
      reasoning: row.reasoning ?? undefined,
      createdAt: row.created_at,
    };
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: "action",
    summary: row.summary ?? "",
    toolName: row.tool_name ?? undefined,
    error: row.error ?? undefined,
    durationMs: row.duration_ms ?? undefined,
    correlationId: row.correlation_id ?? undefined,
    createdAt: row.created_at,
  };
}

interface SuspensionRow {
  id: string;
  session_id: string;
  kind: string;
  question: string;
  response_schema: string | null;
  resume_state: string | null;
  status: string;
  answer: string | null;
  reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

function deserializeSuspension(row: SuspensionRow): Suspension {
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind as SuspensionKind,
    question: row.question,
    responseSchema: row.response_schema
      ? (JSON.parse(row.response_schema) as Record<string, unknown>)
      : undefined,
    resumeState: row.resume_state
      ? (JSON.parse(row.resume_state) as Record<string, unknown>)
      : undefined,
    status: row.status as SuspensionStatus,
    answer: row.answer === null ? undefined : (JSON.parse(row.answer) as unknown),
    reason: row.reason ?? undefined,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

interface LifecycleRow {
  item: string;
  kind: string;
  state: string;
  pinned: number;
  expires_at: string | null;
  archived_at: string | null;
  reason: string | null;
  updated_at: string;
}

/**
 * A row back to the shape. Optional fields stay absent rather than becoming
 * `undefined` keys, so a record read back equals the record written.
 */
function lifecycleFromRow(row: LifecycleRow): ContextLifecycle {
  return {
    item: row.item,
    kind: row.kind,
    state: row.state as ContextLifecycleState,
    ...(row.pinned !== 0 ? { pinned: true } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    ...(row.archived_at !== null ? { archivedAt: row.archived_at } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    updatedAt: row.updated_at,
  };
}

function deserializeExecutionNode(row: ExecutionNodeRow): ExecutionNode {
  return {
    id: row.id,
    toolName: row.tool_name,
    serverName: row.server_name ?? undefined,
    sessionId: row.session_id,
    workflowId: row.workflow_id ?? undefined,
    parentId: row.parent_id ?? undefined,
    childrenIds: JSON.parse(row.children_ids) as string[],
    timestamp: row.timestamp,
    durationMs: row.duration_ms ?? undefined,
    status: row.status as ExecutionNode["status"],
    input: row.input ? JSON.parse(row.input) : undefined,
    output: row.output ? JSON.parse(row.output) : undefined,
    error: row.error ? JSON.parse(row.error) : undefined,
    model: row.model ?? undefined,
    cost: row.cost ? JSON.parse(row.cost) : undefined,
    metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
  };
}

function emptyStats(): ToolStats {
  return {
    invocations: 0,
    failures: 0,
    failureRate: 0,
    avgDurationMs: null,
    durationCount: 0,
    totalCost: 0,
    lastObservedAt: null,
    avgOutputTokens: undefined,
  };
}

function foldEvent(stats: ToolStats, event: ToolExecutionEvent): ToolStats {
  const invocations = stats.invocations + 1;
  const failures = stats.failures + (event.status === "failed" ? 1 : 0);
  const prevAvg = stats.avgDurationMs ?? 0;
  // The mean is over observations that *carry* a duration, not over every invocation.
  // Dividing by `invocations` diluted it whenever a report omitted `duration_ms` (the
  // server-side report accepts it as optional): one untimed call between two 1000 ms calls
  // learned 666 ms. A legacy record has no `durationCount`; the old formula implied one
  // duration per invocation, so its written average stays continuous.
  const previousTimed =
    stats.avgDurationMs == null ? 0 : (stats.durationCount ?? stats.invocations);
  const durationCount = event.durationMs != null ? previousTimed + 1 : previousTimed;
  const avgDurationMs =
    event.durationMs != null
      ? (prevAvg * previousTimed + event.durationMs) / durationCount
      : stats.avgDurationMs;
  const totalCost = stats.totalCost + (event.cost?.amount ?? 0);

  // Track average output tokens for context cost
  const outputTokens = eventTokens(event).outputTokens ?? 0;
  const prevAvgTokens = stats.avgOutputTokens ?? 0;
  const avgOutputTokens = (prevAvgTokens * (invocations - 1) + outputTokens) / invocations;

  return {
    invocations,
    failures,
    failureRate: failures / invocations,
    avgDurationMs,
    durationCount,
    totalCost,
    // "Last observed" is monotonic: a report can arrive out of order (a replayed client report
    // carries its own timestamp, and a completed graph node used to be stamped at its *start*),
    // and overwriting the field moved the derived view's freshness backwards.
    lastObservedAt:
      stats.lastObservedAt === null || event.timestamp > stats.lastObservedAt
        ? event.timestamp
        : stats.lastObservedAt,
    avgOutputTokens,
  };
}

function deserialize(row: ToolRow): ToolRecord {
  return {
    toolName: row.tool_name,
    serverName: row.server_name === UNKNOWN_SERVER ? undefined : row.server_name,
    annotation: JSON.parse(row.annotation) as Annotation,
    insights: JSON.parse(row.insights) as Insight[],
    recommendations: JSON.parse(row.recommendations) as Recommendation[],
    stats: JSON.parse(row.stats) as ToolStats,
    updatedAt: row.updated_at,
  };
}

interface MetricCellRow {
  tool_name: string;
  server_name: string;
  window: string;
  dims_key: string;
  dims: string;
  invocations: number;
  failures: number;
  attempts: number;
  error_codes: string;
  duration_sum: number;
  duration_count: number;
  duration_hist: string;
  token_in_sum: number;
  token_out_sum: number;
  token_count: number;
  cost_sum: number;
  ewma_failure_rate: number | null;
  ewma_duration_ms: number | null;
  first_seen: string | null;
  last_seen: string | null;
  exemplars: string;
}

function deserializeMetricCell(row: MetricCellRow): MetricCell {
  return {
    toolName: row.tool_name,
    serverName: row.server_name === UNKNOWN_SERVER ? undefined : row.server_name,
    window: row.window,
    dimensions: JSON.parse(row.dims) as MetricDimensions,
    invocations: row.invocations,
    failures: row.failures,
    attempts: row.attempts,
    errorCodes: JSON.parse(row.error_codes) as Record<string, number>,
    durationSum: row.duration_sum,
    durationCount: row.duration_count,
    durationHistogram: JSON.parse(row.duration_hist) as number[],
    tokenInSum: row.token_in_sum,
    tokenOutSum: row.token_out_sum,
    tokenCount: row.token_count,
    costSum: row.cost_sum,
    ewmaFailureRate: row.ewma_failure_rate ?? undefined,
    ewmaDurationMs: row.ewma_duration_ms ?? undefined,
    firstSeen: row.first_seen ?? "",
    lastSeen: row.last_seen ?? "",
    exemplars: JSON.parse(row.exemplars) as string[],
  };
}

/** Fixed duration histogram buckets (upper bound in ms); the last bucket is overflow. */
const DURATION_BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000];
const DURATION_BUCKET_COUNT = DURATION_BUCKETS_MS.length + 1;
/** EWMA smoothing factor for recency-weighted failure rate / duration. */
const EWMA_ALPHA = 0.2;
/** How many recent event ids a cell keeps for drill-down. */
const EXEMPLAR_LIMIT = 5;

/** Token usage, preferring the explicit `usage` field and falling back to `cost`. */
function eventTokens(event: ToolExecutionEvent): { inputTokens?: number; outputTokens?: number } {
  if (
    event.usage &&
    (event.usage.inputTokens !== undefined || event.usage.outputTokens !== undefined)
  ) {
    return event.usage;
  }
  return { inputTokens: event.cost?.inputTokens, outputTokens: event.cost?.outputTokens };
}

/** The bounded set of dimension tuples an event contributes to. */
function cellDimensionsFor(event: ToolExecutionEvent, model = event.model): MetricDimensions[] {
  const dims: MetricDimensions[] = [{}];
  if (model) dims.push({ model });
  if (event.decoding) {
    dims.push({
      ...(model ? { model } : {}),
      decodingProfile: event.decoding.profile,
      resolverVersion: event.decoding.resolverVersion,
    });
  }
  return dims;
}

/** Stable key for a dimension tuple (sorted keys). */
function dimsKey(dims: MetricDimensions): string {
  return JSON.stringify(
    Object.keys(dims)
      .sort()
      .map((key) => [key, dims[key]]),
  );
}

/**
 * Read per-model performance out of a tool's metric cells.
 *
 * Only the `{ model }` lifetime cell counts. The `{}` cell has no model, and a
 * `{ model, decodingProfile, … }` cell is a *slice of the same calls*, so adding it
 * would double-count them. The `other` bucket is the cardinality overflow, not a
 * model anyone can choose.
 */
export function modelStatsFromCells(cells: MetricCell[]): ModelStats[] {
  // Cells for the same model can come from different servers when no server was
  // named; they are summed rather than overwritten.
  const byModel = new Map<
    string,
    {
      invocations: number;
      failures: number;
      durationSum: number;
      durationCount: number;
      totalCost: number;
      lastObservedAt: string | null;
    }
  >();
  for (const cell of cells) {
    const model = cell.dimensions.model;
    if (!model || model === "other") continue;
    if (cell.window !== "all") continue;
    if (Object.keys(cell.dimensions).length !== 1) continue;
    const current = byModel.get(model) ?? {
      invocations: 0,
      failures: 0,
      durationSum: 0,
      durationCount: 0,
      totalCost: 0,
      lastObservedAt: null,
    };
    byModel.set(model, {
      invocations: current.invocations + cell.invocations,
      failures: current.failures + cell.failures,
      durationSum: current.durationSum + cell.durationSum,
      durationCount: current.durationCount + cell.durationCount,
      totalCost: current.totalCost + cell.costSum,
      lastObservedAt:
        current.lastObservedAt === null || cell.lastSeen > current.lastObservedAt
          ? cell.lastSeen
          : current.lastObservedAt,
    });
  }
  return [...byModel.entries()]
    .map(([model, sums]) => ({
      model,
      invocations: sums.invocations,
      failures: sums.failures,
      failureRate: sums.invocations > 0 ? sums.failures / sums.invocations : 0,
      avgDurationMs: sums.durationCount > 0 ? sums.durationSum / sums.durationCount : null,
      totalCost: sums.totalCost,
      lastObservedAt: sums.lastObservedAt,
    }))
    .sort((a, b) => a.model.localeCompare(b.model));
}

/** Hourly retention-window key for an ISO timestamp (UTC). */
function windowKey(iso: string): string {
  return `hour:${iso.slice(0, 13)}`;
}

function durationBucketIndex(ms: number): number {
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    if (ms <= DURATION_BUCKETS_MS[i]!) return i;
  }
  return DURATION_BUCKETS_MS.length;
}

/** Fold one event into a metric cell (creating it when absent). */
function foldMetricCell(
  existing: MetricCell | undefined,
  event: ToolExecutionEvent,
  dimensions: MetricDimensions,
  window: string,
  now: string,
): MetricCell {
  const failed = event.status === "failed";
  const failure = failed ? 1 : 0;
  const duration = typeof event.durationMs === "number" ? event.durationMs : undefined;
  const tokens = eventTokens(event);
  const hasTokens = tokens.inputTokens !== undefined || tokens.outputTokens !== undefined;
  const cost = event.cost?.amount;

  const base: MetricCell = existing ?? {
    toolName: event.toolName,
    serverName: event.serverName,
    window,
    dimensions,
    invocations: 0,
    failures: 0,
    attempts: 0,
    errorCodes: {},
    durationSum: 0,
    durationCount: 0,
    durationHistogram: new Array(DURATION_BUCKET_COUNT).fill(0) as number[],
    tokenInSum: 0,
    tokenOutSum: 0,
    tokenCount: 0,
    costSum: 0,
    firstSeen: now,
    lastSeen: now,
    exemplars: [],
  };

  const errorCodes = { ...base.errorCodes };
  if (failed) {
    const code = event.error?.code ?? "unknown";
    errorCodes[code] = (errorCodes[code] ?? 0) + 1;
  }

  const histogram = [...base.durationHistogram];
  while (histogram.length < DURATION_BUCKET_COUNT) histogram.push(0);
  if (duration !== undefined)
    histogram[durationBucketIndex(duration)] = (histogram[durationBucketIndex(duration)] ?? 0) + 1;

  return {
    ...base,
    dimensions,
    invocations: base.invocations + 1,
    failures: base.failures + failure,
    attempts: base.attempts + (event.attempts ?? 1),
    errorCodes,
    durationSum: base.durationSum + (duration ?? 0),
    durationCount: base.durationCount + (duration !== undefined ? 1 : 0),
    durationHistogram: histogram,
    tokenInSum: base.tokenInSum + (tokens.inputTokens ?? 0),
    tokenOutSum: base.tokenOutSum + (tokens.outputTokens ?? 0),
    tokenCount: base.tokenCount + (hasTokens ? 1 : 0),
    costSum: base.costSum + (cost !== undefined && Number.isFinite(cost) ? cost : 0),
    ewmaFailureRate:
      base.ewmaFailureRate === undefined
        ? failure
        : base.ewmaFailureRate + EWMA_ALPHA * (failure - base.ewmaFailureRate),
    ewmaDurationMs:
      duration === undefined
        ? base.ewmaDurationMs
        : base.ewmaDurationMs === undefined
          ? duration
          : base.ewmaDurationMs + EWMA_ALPHA * (duration - base.ewmaDurationMs),
    lastSeen: now,
    exemplars: [...base.exemplars, event.id].slice(-EXEMPLAR_LIMIT),
  };
}
