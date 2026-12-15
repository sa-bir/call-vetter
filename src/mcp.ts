// Minimal MCP server (Streamable HTTP transport, JSON responses, stateless) at POST /mcp,
// so agents such as the Akratos bot or Claude can call the vetter as a tool.

export const MCP_TOOLS = [
  {
    name: "vet_call",
    description:
      "Vet a Solana token call. Runs the Call Vetter agent on CoinGecko onchain data and returns one of four answers (pass, watch, avoid or abstain) with confidence, risks, the numbers it relied on, and the Solana devnet memo transaction that pre-registered it. pre_registered is true only when that memo is confirmed; a verdict without a confirmed memo is returned but is never listed or scored. Takes 20-60 s. A mint vetted in the last few minutes returns the stored verdict. A mint CoinGecko does not know returns an 'unknown token' error and nothing is run. One vet_call per request: a JSON-RPC batch with more than one is rejected. Limits: per address per hour, and a daily total for all users.",
    inputSchema: {
      type: "object",
      properties: {
        mint: { type: "string", description: "Solana token mint address" },
        channel: { type: "string", description: "Optional: name of the call channel that posted it. Given to the agent as untrusted context; not stored or shown." },
        called_at: { type: "string", description: "Optional: ISO time the call was posted" },
      },
      required: ["mint"],
    },
  },
  {
    name: "get_verdict",
    description: "Fetch one stored verdict by id, with the exact record that was hashed into the memo, its hash and the data steps.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "list_verdicts",
    description:
      "Track record: verdicts with a confirmed Solana memo only. pass and avoid are scored right/wrong from the token's CoinGecko price 24 hours after the verdict (pending until then); watch and abstain are not scored but count in the base rate of drops. Includes the +1h snapshot, the price now for context, hit rates per decision (given from 5 scored verdicts) and the base rate. source: the agent's own scheduled picks (auto, the default and the headline record) or users' calls (user); the two are never mixed.",
    inputSchema: { type: "object", properties: { limit: { type: "number" }, source: { type: "string", enum: ["auto", "user"] } } },
  },
];

export interface McpHandlers {
  vet(args: any, request: Request): Promise<unknown>;
  getVerdict(id: string): Promise<unknown>;
  listVerdicts(limit: number, source?: string): Promise<unknown>;
}

const PROTOCOL = "2025-06-18";

export async function mcpDispatch(msg: any, h: McpHandlers, request: Request): Promise<any | null> {
  const id = msg?.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return err(-32600, "invalid request");
  if (msg.id === undefined) return null; // notification (e.g. notifications/initialized)
  switch (msg.method) {
    case "initialize":
      return ok({
        protocolVersion: msg.params?.protocolVersion || PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "call-vetter", version: "0.1.0" },
        instructions: "Vets Solana token calls with CoinGecko onchain data. Verdicts are risk screens, not financial advice. Data provided by CoinGecko.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: MCP_TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      try {
        let out: unknown;
        if (name === "vet_call") out = await h.vet(args, request);
        else if (name === "get_verdict") out = await h.getVerdict(String(args.id || ""));
        else if (name === "list_verdicts") out = await h.listVerdicts(Number(args.limit || 20), typeof args.source === "string" ? args.source : undefined);
        else return err(-32602, `unknown tool ${name}`);
        return ok({ content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
      } catch (e) {
        return ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      return err(-32601, `method not found: ${msg.method}`);
  }
}

/** A batch is at most this long and holds at most one vet_call (each vet is a paid model run). */
export const MCP_MAX_BATCH = 20;
const isVetCall = (m: any) => m?.method === "tools/call" && m?.params?.name === "vet_call";

export async function handleMcpWith(request: Request, h: McpHandlers, cors: Record<string, string> = {}): Promise<Response> {
  const headers = { "content-type": "application/json", ...cors };
  if (request.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  let body: any;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), { status: 400, headers });
  }
  if (Array.isArray(body)) {
    const refuse = (message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }), { status: 400, headers });
    if (body.length > MCP_MAX_BATCH) return refuse(`a batch may hold at most ${MCP_MAX_BATCH} messages`);
    if (body.filter(isVetCall).length > 1) return refuse("a batch may hold at most one vet_call");
    // One after the other, never in parallel.
    const outs: any[] = [];
    for (const m of body) {
      const out = await mcpDispatch(m, h, request);
      if (out) outs.push(out);
    }
    return outs.length ? new Response(JSON.stringify(outs), { headers }) : new Response(null, { status: 202 });
  }
  const out = await mcpDispatch(body, h, request);
  return out ? new Response(JSON.stringify(out), { headers }) : new Response(null, { status: 202 });
}

// Wired to the Worker's handlers.
import type { Env } from "./index.js";
export async function handleMcp(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const idx = await import("./index.js");
  return handleMcpWith(
    request,
    {
    async vet(args, req) {
      // A page on another site may list tools and read verdicts, but may not start a vet.
      if (!idx.originAllowed(req, env)) throw new Error(idx.CROSS_ORIGIN_REFUSED());
      const v = idx.validateVetRequest(args);
      if (typeof v === "string") throw new Error(v);
      return idx.vetWithLimits(env, v, req);
    },
    async getVerdict(id) {
      const r = await idx.getVerdict(env, id);
      if (!r) throw new Error("not found");
      return r;
    },
      listVerdicts: (limit, source) => idx.listVerdicts(env, limit, idx.parseSourceFilter(source)),
    },
    { "access-control-allow-origin": "*" },
  );
}
