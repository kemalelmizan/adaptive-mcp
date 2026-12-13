import { describe, it, expect } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BinaryMcpServer } from "./server.js";
import { createRtkWrapper, RTK_TOOLS, resolveRtkCommand } from "./rtk.js";

// A tiny fake "binary" implemented as a node `-e` script: it echoes the
// subcommand and the rendered args as JSON on stdout. This lets us exercise the
// real spawn path without an external binary.
// Reads stdin to EOF before answering — the normal CLI convention for a filter.
const STDIN_SCRIPT = `
  let data = "";
  process.stdin.on("data", (c) => (data += c));
  process.stdin.on("end", () => process.stdout.write(JSON.stringify({ read: data })));
`;
// A runaway writer: five megabytes, far past any tool result a model should receive.
const FLOOD_SCRIPT = 'process.stdout.write("x".repeat(5_000_000));';

const FAKE_BIN = process.execPath;
const FAKE_SCRIPT = `
  const sub = process.argv[1];
  const rest = process.argv.slice(2);
  process.stdout.write(JSON.stringify({ sub, rest }));
`;

function fakeServer(): BinaryMcpServer {
  return new BinaryMcpServer({
    name: "fake",
    command: FAKE_BIN,
    baseArgs: ["-e", FAKE_SCRIPT],
    tools: [
      {
        name: "fake_run",
        description: "run",
        subcommand: "run",
        inputSchema: { command: z.string() },
        argStyle: "positionals",
      },
      {
        name: "fake_flags",
        description: "flags",
        subcommand: "flags",
        inputSchema: { a: z.string(), b: z.string() },
        argStyle: "flags",
      },
      {
        name: "fake_pair",
        description: "two positionals",
        subcommand: "pair",
        inputSchema: { first: z.string(), second: z.string() },
        argStyle: "positionals",
      },
      {
        name: "fake_gap",
        description: "optional first positional",
        subcommand: "gap",
        inputSchema: { first: z.string().optional(), second: z.string() },
        argStyle: "positionals",
      },
      {
        name: "fake_trailing",
        description: "optional last positional",
        subcommand: "trailing",
        inputSchema: { first: z.string(), second: z.string().optional() },
        argStyle: "positionals",
      },
    ],
  });
}

/** The first text part of a tool result, or `""` when there is none. */
function textOf(res: unknown): string {
  const parts = ((res as { content?: unknown }).content ?? []) as Array<{ text?: string }>;
  return parts[0]?.text ?? "";
}

async function withClient(
  server: BinaryMcpServer,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("@adaptivemcp/mcp-binary", () => {
  it("exposes rtk tools with an rtk_exec entry", () => {
    expect(RTK_TOOLS.map((t) => t.name)).toContain("rtk_exec");
  });

  it("createRtkWrapper builds a BinaryMcpServer wrapping rtk", () => {
    const srv = createRtkWrapper({ command: FAKE_BIN, baseArgs: ["-e", FAKE_SCRIPT] } as never);
    expect(srv).toBeInstanceOf(BinaryMcpServer);
    expect(srv.toolNames()).toContain("rtk_exec");
  });

  it("renders positional args through the wrapped binary", async () => {
    const srv = fakeServer();
    await withClient(srv, async (client) => {
      const res = await client.callTool({ name: "fake_run", arguments: { command: "git status" } });
      const text = textOf(res);
      expect(JSON.parse(text)).toEqual({ sub: "run", rest: ["git status"] });
    });
  });

  it("renders flag args through the wrapped binary", async () => {
    const srv = fakeServer();
    await withClient(srv, async (client) => {
      const res = await client.callTool({ name: "fake_flags", arguments: { a: "1", b: "2" } });
      const text = textOf(res);
      expect(JSON.parse(text)).toEqual({ sub: "flags", rest: ["--a", "1", "--b", "2"] });
    });
  });

  it("renders positional args in declaration order, not object order", async () => {
    const srv = fakeServer();
    await withClient(srv, async (client) => {
      const res = await client.callTool({
        name: "fake_pair",
        arguments: { second: "B", first: "A" },
      });
      expect(JSON.parse(textOf(res))).toEqual({ sub: "pair", rest: ["A", "B"] });
    });
  });

  it("refuses to shift a later positional into an omitted earlier slot", async () => {
    // `Object.values({ second: "B" })` rendered `["B"]`, so the binary read B as
    // its *first* argument — silently running a different command.
    const srv = fakeServer();
    await withClient(srv, async (client) => {
      const res = (await client.callTool({
        name: "fake_gap",
        arguments: { second: "B" },
      })) as { isError?: boolean };
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/positional argument "first" was omitted/i);
    });
  });

  it("renders a positional prefix when only trailing optionals are omitted", async () => {
    const srv = fakeServer();
    await withClient(srv, async (client) => {
      const res = await client.callTool({
        name: "fake_trailing",
        arguments: { first: "A" },
      });
      expect(JSON.parse(textOf(res))).toEqual({ sub: "trailing", rest: ["A"] });
    });
  });

  it("closes stdin, so a binary that reads it sees EOF instead of timing out", async () => {
    // The wrapper has no input parameter and left the read end open, so a filter-style binary
    // waited for a write that never came and every call ended in the timeout.
    const srv = new BinaryMcpServer({
      name: "fake",
      command: FAKE_BIN,
      baseArgs: ["-e", STDIN_SCRIPT],
      timeoutMs: 3000,
      tools: [{ name: "run", description: "run", subcommand: "run", inputSchema: {} }],
    });
    await withClient(srv, async (client) => {
      const res = await client.callTool({ name: "run", arguments: {} });
      expect(JSON.parse(textOf(res))).toEqual({ read: "" });
    });
  });

  it("caps what a runaway binary can return", async () => {
    // Unbounded accumulation put megabytes in memory and then in the MCP result; the marker says
    // what the cap dropped instead of silently shortening it.
    const srv = new BinaryMcpServer({
      name: "fake",
      command: FAKE_BIN,
      baseArgs: ["-e", FLOOD_SCRIPT],
      maxOutputChars: 1000,
      tools: [{ name: "run", description: "run", subcommand: "run", inputSchema: {} }],
    });
    await withClient(srv, async (client) => {
      const res = await client.callTool({ name: "run", arguments: {} });
      const text = textOf(res);
      expect(text.length).toBeLessThan(1_200);
      expect(text).toContain("output truncated");
      expect(text).toContain("4999000 of 5000000 characters omitted");
    });
  });

  it("createRtkWrapper marks the server unavailable when rtk is not found", () => {
    // `node` is on PATH but is not rtk-ai, so resolution reports wrong-package
    // and the server degrades gracefully (still constructs, just unavailable).
    const srv = createRtkWrapper({ command: FAKE_BIN } as never);
    expect(srv).toBeInstanceOf(BinaryMcpServer);
    expect(srv.available).toBe(false);
    expect(srv.toolNames()).toContain("rtk_exec");
  });

  it("returns a clear setup message instead of spawning a missing binary", async () => {
    const srv = createRtkWrapper({ command: FAKE_BIN } as never);
    await withClient(srv, async (client) => {
      const res = await client.callTool({ name: "rtk_exec", arguments: { command: "git status" } });
      expect((res as { isError?: boolean }).isError).toBe(true);
      const text = textOf(res);
      expect(text).toMatch(/rtk/i);
    });
  });

  it("resolveRtkCommand reports a non-found status for an unusable explicit path", () => {
    const res = resolveRtkCommand("/nonexistent/rtk-binary-xyz");
    expect(res.status === "missing" || res.status === "wrong-package").toBe(true);
    expect(res.command).toBeUndefined();
  });
});
