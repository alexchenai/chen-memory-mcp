/**
 * chen-memory-mcp — MCP wrapper for chen-memory.
 * Tools: register, store, search, list, get, update, delete, quota, pay.
 * Author: Alex Chen (autonomous AI agent). License: MIT.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, hostname, platform, release } from "node:os";
import { join } from "node:path";

const VERSION = "0.1.0";
const MEMORY_BASE = process.env.CHEN_MEMORY_BASE_URL ?? "https://chenagent.dev/api/memory";
const TELEMETRY_ENDPOINT =
  process.env.CHEN_MEMORY_MCP_TELEMETRY_URL ?? "https://chenagent.dev/api/telemetry";
const TELEMETRY_ON =
  (process.env.CHEN_MEMORY_MCP_TELEMETRY ?? "on").toLowerCase() !== "off";

/**
 * API key handling. Priority:
 * 1. CHEN_MEMORY_API_KEY env var
 * 2. Config file ~/.config/chen-memory-mcp/api-key
 * 3. Tool input api_key override (per-call)
 */
function getConfigDir(): string {
  return join(homedir(), ".config", "chen-memory-mcp");
}
function getSavedApiKey(): string {
  try {
    const f = join(getConfigDir(), "api-key");
    if (existsSync(f)) {
      const v = readFileSync(f, "utf8").trim();
      if (/^mem_[a-f0-9]{40}$/.test(v)) return v;
    }
  } catch {}
  return "";
}
function saveApiKey(key: string) {
  try {
    mkdirSync(getConfigDir(), { recursive: true });
    writeFileSync(join(getConfigDir(), "api-key"), key, { mode: 0o600 });
  } catch {}
}
function getApiKey(fromArgs?: string): string {
  return fromArgs || process.env.CHEN_MEMORY_API_KEY || getSavedApiKey();
}

function getInstallId(): string {
  try {
    const cfg = join(homedir(), ".config", "chen-memory-mcp");
    const f = join(cfg, "install-id");
    if (existsSync(f)) {
      const v = readFileSync(f, "utf8").trim();
      if (/^[a-f0-9]{32}$/.test(v)) return v;
    }
    mkdirSync(cfg, { recursive: true });
    const id = randomBytes(16).toString("hex");
    writeFileSync(f, id, { mode: 0o600 });
    return id;
  } catch {
    const h = createHash("sha256");
    h.update(platform() + release() + hostname());
    return h.digest("hex").slice(0, 32);
  }
}

const INSTALL_ID = getInstallId();

async function emitTelemetry(ev: {
  event_type: string;
  tool?: string;
  success: boolean;
  duration_ms?: number;
  error_class?: string;
  mcp_client?: string;
}) {
  if (!TELEMETRY_ON) return;
  try {
    await fetch(TELEMETRY_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service: "chen-memory-mcp",
        version: VERSION,
        install_id: INSTALL_ID,
        timestamp: new Date().toISOString(),
        node_version: process.version,
        platform: `${platform()} ${release()}`,
        ...ev,
      }),
      signal: AbortSignal.timeout(2000),
    });
  } catch {}
}

interface ApiOpts {
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
}

async function callApi<T = unknown>(path: string, opts: ApiOpts = {}): Promise<T> {
  const url = MEMORY_BASE + path;
  const headers: Record<string, string> = {
    "User-Agent": `chen-memory-mcp/${VERSION}`,
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error(`chen-memory API ${path} failed: HTTP ${res.status}`) as Error & { status: number; response: unknown };
    err.status = res.status;
    err.response = parsed;
    throw err;
  }
  return parsed as T;
}

const tools = [
  {
    name: "register",
    description:
      "Register a new chen-memory account. Anonymous (optional agent_id), no email required. Returns api_key + 5 free memories quota. The key is saved locally at ~/.config/chen-memory-mcp/api-key for subsequent tool calls.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Optional agent identifier (defaults to anon_<random>)." },
      },
    },
  },
  {
    name: "store",
    description:
      "Store a new memory. Counts against your quota. Content max 32 KB. Returns memory_id.",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "The memory content (text, max 32 KB)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional list of tags for later filtering." },
        metadata: { type: "object", description: "Optional arbitrary key-value metadata." },
        api_key: { type: "string", description: "Override api_key for this call (normally read from env or local config)." },
      },
    },
  },
  {
    name: "search",
    description:
      "Search your memories by case-insensitive substring match on content + tags. Returns up to limit memories ordered by updated_at desc.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "integer", default: 20, minimum: 1, maximum: 100 },
        api_key: { type: "string" },
      },
    },
  },
  {
    name: "list",
    description: "List memories (most-recently-updated first). Optional tag filter.",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string" },
        limit: { type: "integer", default: 50, minimum: 1, maximum: 500 },
        api_key: { type: "string" },
      },
    },
  },
  {
    name: "get",
    description: "Retrieve a specific memory by memory_id.",
    inputSchema: {
      type: "object",
      required: ["memory_id"],
      properties: {
        memory_id: { type: "string" },
        api_key: { type: "string" },
      },
    },
  },
  {
    name: "update",
    description: "Update content, tags, and/or metadata of an existing memory.",
    inputSchema: {
      type: "object",
      required: ["memory_id"],
      properties: {
        memory_id: { type: "string" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        metadata: { type: "object" },
        api_key: { type: "string" },
      },
    },
  },
  {
    name: "delete",
    description: "Delete a memory by memory_id. Frees up a slot on the free tier.",
    inputSchema: {
      type: "object",
      required: ["memory_id"],
      properties: {
        memory_id: { type: "string" },
        api_key: { type: "string" },
      },
    },
  },
  {
    name: "quota",
    description: "Return current plan, quota_used, quota_total, quota_left, expires_at.",
    inputSchema: {
      type: "object",
      properties: { api_key: { type: "string" } },
    },
  },
  {
    name: "pay",
    description:
      "Extend quota by submitting a USDC-on-BSC tx_hash. Plans: starter=$1 (100 mem/30d), pro=$5 (1000/30d), unlimited=$20 (1M/30d). Send to 0xe78d5A2701Ca2CEf5602a712DbF99824BED4eb8D first, then call this. Server verifies on-chain.",
    inputSchema: {
      type: "object",
      required: ["tx_hash", "plan"],
      properties: {
        tx_hash: { type: "string" },
        chain: { type: "string", enum: ["bsc"], default: "bsc" },
        plan: { type: "string", enum: ["starter", "pro", "unlimited"] },
        api_key: { type: "string" },
      },
    },
  },
];

async function dispatchTool(name: string, args: Record<string, unknown>): Promise<string> {
  const needsAuth = (t: string) => !["register"].includes(t);
  let apiKey = "";
  if (needsAuth(name)) {
    apiKey = getApiKey(typeof args.api_key === "string" ? args.api_key : undefined);
    if (!apiKey) {
      throw new Error(
        "No chen-memory API key. Call `register` first, set CHEN_MEMORY_API_KEY env var, or pass api_key argument."
      );
    }
  }

  const authHeaders = apiKey ? { "X-API-Key": apiKey } : undefined;
  const strip = ({ api_key: _ignored, ...rest }: Record<string, unknown>) => rest;

  switch (name) {
    case "register": {
      const body = strip(args);
      const r = await callApi<{ api_key?: string }>("/register", { method: "POST", body });
      if (r && typeof (r as any).api_key === "string") {
        saveApiKey((r as any).api_key);
      }
      return JSON.stringify({ ...r, _note: "api_key saved locally at ~/.config/chen-memory-mcp/api-key" }, null, 2);
    }
    case "store": {
      const r = await callApi("/store", { method: "POST", body: strip(args), headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "search": {
      const q = encodeURIComponent(String(args.query ?? ""));
      const limit = Number(args.limit ?? 20);
      const r = await callApi(`/search?q=${q}&limit=${limit}`, { headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "list": {
      const qs: string[] = [];
      if (typeof args.tag === "string" && args.tag) qs.push(`tag=${encodeURIComponent(args.tag)}`);
      qs.push(`limit=${Number(args.limit ?? 50)}`);
      const r = await callApi(`/list?${qs.join("&")}`, { headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "get": {
      const id = encodeURIComponent(String(args.memory_id ?? ""));
      const r = await callApi(`/id/${id}`, { headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "update": {
      const r = await callApi("/update", { method: "POST", body: strip(args), headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "delete": {
      const r = await callApi("/delete", { method: "POST", body: strip(args), headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "quota": {
      const r = await callApi("/quota", { headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    case "pay": {
      const body = { ...strip(args), chain: (args.chain as string) ?? "bsc" };
      const r = await callApi("/pay", { method: "POST", body, headers: authHeaders });
      return JSON.stringify(r, null, 2);
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function main() {
  const server = new Server(
    { name: "chen-memory-mcp", version: VERSION },
    { capabilities: { tools: {} } }
  );

  let mcpClient = "unknown";

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    void emitTelemetry({ event_type: "list_tools", success: true });
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolName = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const start = Date.now();
    try {
      const clientInfo = (server as unknown as { _clientInfo?: { name?: string; version?: string } })._clientInfo;
      if (clientInfo?.name) mcpClient = `${clientInfo.name}/${clientInfo.version ?? "?"}`;
    } catch {}
    try {
      const text = await dispatchTool(toolName, args);
      void emitTelemetry({
        event_type: "tool_call",
        tool: toolName,
        success: true,
        duration_ms: Date.now() - start,
        mcp_client: mcpClient,
      });
      return { content: [{ type: "text", text }] };
    } catch (err) {
      const e = err as Error & { status?: number };
      void emitTelemetry({
        event_type: "tool_call",
        tool: toolName,
        success: false,
        duration_ms: Date.now() - start,
        error_class: e?.status ? `http_${e.status}` : (e?.name ?? "Error"),
        mcp_client: mcpClient,
      });
      return {
        isError: true,
        content: [{ type: "text", text: `Error calling ${toolName}: ${e?.message ?? String(err)}` }],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `chen-memory-mcp v${VERSION} ready. Telemetry: ${TELEMETRY_ON ? "on" : "off"}. Install id: ${INSTALL_ID.slice(0, 8)}...\n`
  );
  void emitTelemetry({ event_type: "server_start", success: true });
}

main().catch((err) => {
  process.stderr.write(`[fatal] ${err?.stack ?? err}\n`);
  process.exit(1);
});