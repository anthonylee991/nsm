import { createInterface } from "node:readline";
import { MemoryStore, type SimilarMemory } from "../app/store.js";
import { parseDateArg } from "../app/time.js";

/**
 * MCP server over stdio (newline-delimited JSON-RPC 2.0), the transport every local MCP client
 * speaks (Claude Code, Cursor, Codex, Windsurf, Cline, ...). No SDK: the subset NSM needs is small.
 *
 * Methods: initialize, notifications/initialized, ping, tools/list, tools/call.
 * Logging goes to stderr only; stdout carries protocol messages.
 */
const PROTOCOL_VERSION = "2025-06-18";
export const SERVER_NAME = "nsm";
export const SERVER_VERSION = "3.1.0";

interface Req { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any }
interface Res { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

export const TOOLS = [
  {
    name: "nsm_recall",
    description:
      "Recall what the user has told you to remember. Call this at the start of any task, before planning, " +
      "coding, writing or answering about the user's preferences, projects, decisions or past work. Returns the " +
      "user's pinned rules (the global ones and the current project's) and the memories most relevant to the " +
      "query, with dates and ids. Pass your working directory as `folder`. For questions about a period or a past " +
      "state (\"what did we decide in March\", \"what was the deploy target before the move\"), pass `after`/`before` " +
      "or `asOf`: results then come oldest first. Memories marked superseded were replaced by a newer one; prefer " +
      "the newer. Runs locally; nothing leaves the machine.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are about to do, or the question you need context for." },
        k: { type: "number", description: "How many memories to return (default 10)." },
        folder: {
          type: "string",
          description: "Your current working directory (absolute path). Decides the project: its pinned rules come back, and its memories rank first.",
        },
        after: { type: "string", description: "Only memories that happened on or after this date (YYYY-MM-DD or ISO datetime)." },
        before: { type: "string", description: "Only memories that happened before this date (YYYY-MM-DD or ISO datetime)." },
        asOf: {
          type: "string",
          description: "What was known and still held at this date (YYYY-MM-DD or ISO datetime): memories from after it, and ones already replaced by then, are left out.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "nsm_remember",
    description:
      "Store something durable the user said or decided: a preference, a rule, a decision, a fact about their " +
      "work or life, a bug root cause, a how-to. Call it as soon as the thing is agreed, not at the end. Use " +
      "pinned=true for rules that must apply every time (coding standards, non-negotiables). Pass your working " +
      "directory as `folder`; scope='global' for things about the user that hold in every project, scope='project' " +
      "(the default) for things about this codebase. One memory per call, one or two sentences, in the user's words " +
      "where possible. When it changes something already remembered, pass that memory's id as `replaces` (the old " +
      "one is kept but marked superseded). The reply lists similar memories already stored: if one of them is the " +
      "same thing now outdated, call again with `replaces`.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The memory, one or two sentences." },
        pinned: { type: "boolean", description: "True for a rule that must be delivered on every recall." },
        source: { type: "string", description: "Where it came from, e.g. 'claude-code', 'cursor', 'user'." },
        folder: {
          type: "string",
          description: "Your current working directory (absolute path). The memory belongs to this folder's project unless scope is 'global'.",
        },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "'project' (default): applies to the project of `folder`. 'global': applies everywhere.",
        },
        replaces: { type: "string", description: "Id of a stored memory this one replaces (it no longer holds)." },
        occurredAt: {
          type: "string",
          description: "When the remembered thing happened, if not now (YYYY-MM-DD or ISO datetime).",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "nsm_forget",
    description:
      "Delete a memory by id (ids are shown by nsm_recall). Only for memories that were wrong or that the user " +
      "asks to delete. When something has changed (the user changed their mind, a fact moved on), use " +
      "nsm_remember with `replaces` instead: it keeps the history, so questions about the past still work.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The memory id." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "nsm_list",
    description: "List stored memories, newest first. Use pinned=true to see only the pinned rules.",
    inputSchema: {
      type: "object",
      properties: {
        pinned: { type: "boolean", description: "Only pinned rules." },
        limit: { type: "number", description: "Maximum to return (default 50)." },
      },
      additionalProperties: false,
    },
  },
] as const;

function folderArg(args: Record<string, unknown>): string | undefined {
  return typeof args.folder === "string" && args.folder.trim() ? args.folder : undefined;
}

export async function handle(store: MemoryStore, req: Req): Promise<Res | null> {
  const id = req.id ?? null;
  const ok = (result: unknown): Res => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string): Res => ({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    switch (req.method) {
      case "initialize":
        return ok({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "NSM is the user's local memory. Call nsm_recall before starting work; call nsm_remember when the user " +
            "states a preference, rule or decision.",
        });
      case "notifications/initialized":
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: TOOLS });
      case "tools/call": {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        const text = (s: string, structured?: unknown) => ok({
          content: [{ type: "text", text: s }],
          ...(structured !== undefined ? { structuredContent: structured } : {}),
          isError: false,
        });
        switch (name) {
          case "nsm_recall": {
            const query = String(args.query ?? "").trim();
            if (!query) return err(-32602, "query is required");
            let time;
            try {
              time = { after: parseDateArg(args.after), before: parseDateArg(args.before), asOf: parseDateArg(args.asOf, true) };
            } catch (e) {
              return err(-32602, (e as Error).message);
            }
            const r = await store.recall(query, typeof args.k === "number" ? args.k : undefined, { folder: folderArg(args), time });
            return text(r.prompt, { project: r.project, pinned: r.pinned, memories: r.memories, time: r.time, latencyMs: Math.round(r.latencyMs), neural: r.neural });
          }
          case "nsm_remember": {
            const t = String(args.text ?? "").trim();
            if (!t) return err(-32602, "text is required");
            let occurredAt;
            try {
              occurredAt = parseDateArg(args.occurredAt);
            } catch (e) {
              return err(-32602, (e as Error).message);
            }
            const r = await store.remember(t, {
              pinned: args.pinned === true,
              source: typeof args.source === "string" ? args.source : "mcp",
              folder: folderArg(args),
              scope: args.scope === "global" ? "global" : args.scope === "project" ? "project" : undefined,
              replaces: typeof args.replaces === "string" && args.replaces.trim() ? args.replaces.trim() : undefined,
              occurredAt,
            });
            return text(rememberText(r), r);
          }
          case "nsm_forget": {
            const fid = String(args.id ?? "");
            const done = store.forget(fid);
            return text(done ? `forgot ${fid}` : `no memory with id ${fid}`, { forgotten: done });
          }
          case "nsm_list": {
            // Superseded memories are listed with a marker; nothing is hidden.
            const items = store.list({
              pinned: typeof args.pinned === "boolean" ? args.pinned : undefined,
              limit: typeof args.limit === "number" ? args.limit : 50,
            });
            return text(
              items.length ? items.map((m) => `• (${m.createdAt.slice(0, 10)})${m.pinned ? " [pinned]" : ""}${m.supersededBy ? ` [superseded by ${m.supersededBy}]` : ""} [${m.project}] ${m.text}  [id: ${m.id}]`).join("\n") : "(no memories)",
              { memories: items }
            );
          }
          default:
            return err(-32601, `unknown tool ${name}`);
        }
      }
      default:
        return req.id === undefined ? null : err(-32601, `method not found: ${req.method}`);
    }
  } catch (e) {
    return err(-32603, (e as Error).message);
  }
}

function rememberText(r: { id: string; duplicate: boolean; project: string; similar: SimilarMemory[]; replaced: string | null }): string {
  let s = r.duplicate ? `already remembered (id ${r.id}, ${r.project})` : `remembered (id ${r.id}, ${r.project})`;
  if (r.replaced) s += `; ${r.replaced} marked superseded`;
  if (r.similar.length) {
    s += "\nSimilar memories already stored (if one is the same thing and now outdated, call nsm_remember again with replaces=<its id>):\n" +
      r.similar.map((m) => `• (${m.occurredAt.slice(0, 10)}) ${m.text}${m.superseded ? " [superseded]" : ""}  [id: ${m.id}]`).join("\n");
  }
  return s;
}

/** Run the server on this process's stdin/stdout until stdin closes. */
export async function serve(store: MemoryStore): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (msg: Res) => process.stdout.write(JSON.stringify(msg) + "\n");
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const batch = Array.isArray(parsed) ? parsed : [parsed];
    for (const req of batch as Req[]) {
      const res = await handle(store, req);
      if (res) write(res);
    }
  }
}
