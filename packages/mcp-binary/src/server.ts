import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";

/**
 * A single CLI subcommand exposed as an MCP tool.
 *
 * The wrapper shells out to `<command> <subcommand> [args...]` and returns the
 * combined stdout/stderr as the tool result. This is the **only** place in
 * Adaptive MCP permitted to spawn processes (doubts.md §12b / D10) — it is the
 * sanctioned shell-out layer that lets binaries like rtk become chainable MCP
 * servers instead of living at the host layer or shelling out inside core.
 */
export interface BinaryToolSpec {
  /** MCP tool name, e.g. `rtk_exec`. */
  name: string;
  /** Human description shown in `tools/list`. */
  description: string;
  /** The subcommand passed to the binary (e.g. `gain`, `compress`). */
  subcommand: string;
  /**
   * Zod-validated input schema for the tool. The parsed args are forwarded to
   * the binary as CLI flags/positionals. Use `argStyle` to control formatting.
   */
  inputSchema: z.ZodRawShape;
  /** How to render parsed args on the command line. Defaults to `--key value`. */
  argStyle?: "flags" | "positionals";
}

/**
 * Cap on what one invocation may return, in characters.
 *
 * The binary is a black box: a runaway process, or a compression subcommand pointed at the wrong
 * file, can stream megabytes. Without a cap they accumulate in memory and are then handed to the
 * MCP client — the same unbounded-content hazard the resource and renderer layers already bound.
 * 1 MB is a safety net, not a context policy; a host with a tighter budget lowers it.
 */
export const DEFAULT_MAX_OUTPUT_CHARS = 1_000_000;

export interface BinaryMcpServerOptions {
  /** Server identity advertised in `initialize`. */
  name: string;
  version?: string;
  /** The binary to invoke, e.g. `"rtk"` or `"/usr/local/bin/rtk"`. */
  command: string;
  /** Base args always prepended (e.g. `["--json"]`). */
  baseArgs?: string[];
  /** Tools to expose. */
  tools: BinaryToolSpec[];
  /** Shell out timeout in ms (per invocation). Defaults to 30s. */
  timeoutMs?: number;
  /** Cap on returned characters per invocation. Defaults to 1 MB. */
  maxOutputChars?: number;
  /**
   * When set, the binary could not be located/verified (e.g. rtk not installed,
   * or the `rtk` name collides with another package). The server still registers
   * its tools, but each invocation returns this message instead of spawning a
   * missing binary. Lets the chain degrade gracefully rather than erroring.
   */
  unavailable?: string;
}

/**
 * Wraps a CLI binary into an MCP stdio server. Each `BinaryToolSpec` becomes an
 * MCP tool that runs `<command> <subcommand> <args>` and returns the output.
 *
 * This is intentionally generic (D10): rtk is the reference binary, but any
 * CLI tool whose output benefits from in-loop transformation can be wrapped the
 * same way and then chained through `@adaptivemcp/middleware`.
 */
/** Trimmed output, with a marker naming what the cap dropped. */
function clip(text: string, total: number, limit: number): string {
  const trimmed = text.trim();
  if (total <= limit) return trimmed;
  return `${trimmed}\n…[output truncated: ${total - limit} of ${total} characters omitted]`;
}

export class BinaryMcpServer {
  private server: McpServer;
  private opts: BinaryMcpServerOptions;

  constructor(options: BinaryMcpServerOptions) {
    this.opts = options;
    this.server = new McpServer(
      { name: options.name, version: options.version ?? "0.1.0" },
      { capabilities: {} },
    );
    for (const tool of options.tools) {
      this.registerTool(tool);
    }
  }

  private registerTool(tool: BinaryToolSpec): void {
    this.server.registerTool(
      tool.name,
      {
        title: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      async (args: Record<string, unknown>) => {
        if (this.opts.unavailable) {
          return {
            content: [{ type: "text", text: this.opts.unavailable }],
            isError: true,
          };
        }
        const out = await this.run(tool, args);
        return {
          content: [{ type: "text", text: out }],
        };
      },
    );
  }

  /** Whether the wrapped binary was located and verified at construction. */
  get available(): boolean {
    return !this.opts.unavailable;
  }

  /** Server identity advertised in `initialize`. */
  get name(): string {
    return this.opts.name;
  }

  /** Server version advertised in `initialize`. */
  get version(): string {
    return this.opts.version ?? "0.1.0";
  }

  /** Names of the tools registered on this server. */
  toolNames(): string[] {
    return this.opts.tools.map((t) => t.name);
  }

  /**
   * Spawn the binary, close stdin (no input is supported — a reader must see EOF rather than wait
   * for the timeout), and resolve with bounded stdout.
   */
  private run(tool: BinaryToolSpec, args: Record<string, unknown>): Promise<string> {
    const cliArgs = [
      ...(this.opts.baseArgs ?? []),
      tool.subcommand,
      ...this.renderArgs(tool, args),
    ];
    return new Promise((resolve, reject) => {
      const child: ChildProcessWithoutNullStreams = spawn(this.opts.command, cliArgs, {
        stdio: ["pipe", "pipe", "pipe"],
      });
      // No input is supported, so the writer end is closed immediately: a binary that reads stdin
      // to EOF (the normal CLI convention) would otherwise block until the timeout killed it.
      child.stdin.end();

      const limit = this.opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
      let stdout = "";
      let stderr = "";
      let stdoutChars = 0;
      let stderrChars = 0;
      const collect = (chunk: Buffer, into: "out" | "err"): void => {
        const text = chunk.toString();
        if (into === "out") {
          stdoutChars += text.length;
          if (stdout.length < limit) stdout += text.slice(0, limit - stdout.length);
        } else {
          stderrChars += text.length;
          if (stderr.length < limit) stderr += text.slice(0, limit - stderr.length);
        }
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `binary ${this.opts.command} timed out after ${this.opts.timeoutMs ?? 30000}ms`,
          ),
        );
      }, this.opts.timeoutMs ?? 30000);

      child.stdout.on("data", (d: Buffer) => collect(d, "out"));
      child.stderr.on("data", (d: Buffer) => collect(d, "err"));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(clip(stdout, stdoutChars, limit));
        else
          reject(
            new Error(
              `${this.opts.command} exited ${code}: ` +
                (clip(stderr, stderrChars, limit) || clip(stdout, stdoutChars, limit)),
            ),
          );
      });
    });
  }

  private renderArgs(tool: BinaryToolSpec, args: Record<string, unknown>): string[] {
    if ((tool.argStyle ?? "flags") === "positionals") {
      // Positionals are identified by *position*, so they are rendered in the
      // schema's declaration order and never compacted. Omitting an earlier
      // argument used to shift the next value into its slot (`{ second: "B" }`
      // ran `binary run B`, so B was read as `first`) — silently running the
      // wrong command. A gap is refused instead of guessed at.
      const rendered: string[] = [];
      let gap: string | undefined;
      for (const key of Object.keys(tool.inputSchema)) {
        const value = args[key];
        if (value === undefined || value === null) {
          gap ??= key;
          continue;
        }
        if (gap !== undefined) {
          throw new Error(
            `positional argument "${key}" cannot be rendered because the earlier ` +
              `positional argument "${gap}" was omitted; positional arguments must be ` +
              `supplied in order`,
          );
        }
        rendered.push(String(value));
      }
      return rendered;
    }
    const out: string[] = [];
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      out.push(`--${key}`, String(value));
    }
    return out;
  }

  /** Attach to stdio and start listening. */
  async start(): Promise<void> {
    await this.connect(new StdioServerTransport());
  }

  /**
   * Attach to any transport, rather than stdio — a host that owns its transport
   * (or an in-memory linked pair, in a test) uses this.
   */
  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }

  /** Stop the server. */
  async close(): Promise<void> {
    await this.server.close();
  }
}
