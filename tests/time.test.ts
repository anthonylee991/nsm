import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/app/store.js";
import { DEFAULT_CONFIG } from "../src/app/paths.js";
import { handle } from "../src/mcp/server.js";
import { parseDateArg, querySpans } from "../src/app/time.js";

let root: string;
let repo: string;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 12);
const d = (s: string) => Date.parse(s);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nsm-time-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  process.env.NSM_HOME = join(root, "home");
});

afterEach(() => {
  delete process.env.NSM_HOME;
  rmSync(root, { recursive: true, force: true });
});

const open = (extra: object = {}) =>
  new MemoryStore({ config: { ...DEFAULT_CONFIG }, neural: false, dbPath: join(root, "m.db"), folder: repo, now: () => NOW, ...extra });

describe("time-aware recall", () => {
  it("after / before keep a period and return it oldest first", async () => {
    const store = open();
    try {
      await store.remember("Standup notes: chose Postgres", { occurredAt: d("2026-02-03") });
      await store.remember("Standup notes: moved to SQLite", { occurredAt: d("2026-03-05") });
      await store.remember("Standup notes: added FTS5", { occurredAt: d("2026-03-20") });
      await store.remember("Standup notes: shipped 3.0", { occurredAt: d("2026-05-01") });
      const r = await store.recall("standup notes", 10, { time: { after: d("2026-03-01"), before: d("2026-04-01") } });
      expect(r.memories.map((m) => m.text)).toEqual(["Standup notes: moved to SQLite", "Standup notes: added FTS5"]);
      expect(r.prompt).toContain("[MEMORIES, oldest first]");
      expect(r.time!.after).toBe("2026-03-01T00:00:00.000Z");
    } finally {
      await store.close();
    }
  });

  it("asOf answers what held at a date, using supersession", async () => {
    const store = open();
    try {
      const jan = await store.remember("The production deploy target is Railway", { occurredAt: d("2026-01-10") });
      await store.remember("The production deploy target is Fly", { occurredAt: d("2026-03-10"), replaces: jan.id });
      const feb = await store.recall("production deploy target", 5, { time: { asOf: d("2026-02-15") } });
      expect(feb.memories.map((m) => m.text)).toEqual(["The production deploy target is Railway"]);
      expect(feb.memories[0]!.reasons).not.toContain("Superseded");
      const apr = await store.recall("production deploy target", 5, { time: { asOf: d("2026-04-01") } });
      expect(apr.memories.map((m) => m.text)).toEqual(["The production deploy target is Fly"]);
    } finally {
      await store.close();
    }
  });

  it("filters inside the legs, so an old match is found past many newer ones", async () => {
    const store = open();
    try {
      await store.remember("budget review for the studio", { occurredAt: d("2025-06-01") });
      for (let i = 0; i < 80; i++) await store.remember(`budget review studio lease invoice ${i}`, { occurredAt: d("2026-06-01") + i * DAY });
      const unfiltered = await store.recall("budget review studio lease invoice", 10);
      expect(unfiltered.memories.some((m) => m.text === "budget review for the studio")).toBe(false);
      const r = await store.recall("budget review studio lease invoice", 10, { time: { before: d("2026-01-01") } });
      expect(r.memories.map((m) => m.text)).toEqual(["budget review for the studio"]);
    } finally {
      await store.close();
    }
  });

  it("with a time filter, a faded old memory is not pushed down by decay", async () => {
    const store = open();
    try {
      await store.remember("kickoff meeting with the landlord", { occurredAt: d("2025-01-05"), createdAt: d("2025-01-05") });
      await store.remember("kickoff meeting with the designer", { occurredAt: d("2026-12-01"), createdAt: d("2026-12-01") });
      const r = await store.recall("kickoff meeting landlord", 1, { time: { after: d("2024-01-01") } });
      expect(r.memories[0]!.text).toBe("kickoff meeting with the landlord");
    } finally {
      await store.close();
    }
  });

  it("dates named in the query boost memories from then without filtering", async () => {
    const store = open();
    try {
      await store.remember("Design review of the onboarding flow", { occurredAt: d("2026-03-12") });
      await store.remember("Design review of the onboarding flow, second pass", { occurredAt: d("2026-07-12") });
      const r = await store.recall("design review onboarding in March", 5);
      expect(r.memories[0]!.occurredAt.slice(0, 7)).toBe("2026-03");
      expect(r.memories[0]!.reasons).toContain("Date named in query");
      expect(r.memories.length).toBe(2);
    } finally {
      await store.close();
    }
  });

  it("MCP: recall takes after / before / asOf and rejects bad dates", async () => {
    const store = open();
    try {
      const call = (name: string, args: object) => handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      await call("nsm_remember", { text: "Sprint goal: ship search", occurredAt: "2026-02-02", folder: repo });
      await call("nsm_remember", { text: "Sprint goal: ship sync", occurredAt: "2026-04-02", folder: repo });
      const r = (await call("nsm_recall", { query: "sprint goal", asOf: "2026-03-01", folder: repo }))!.result as any;
      expect(r.content[0].text).toContain("ship search");
      expect(r.content[0].text).not.toContain("ship sync");
      expect(r.structuredContent.time.asOf).toBe("2026-03-01T23:59:59.999Z");
      const bad = await call("nsm_recall", { query: "sprint goal", after: "someday" });
      expect(bad!.error!.code).toBe(-32602);
    } finally {
      await store.close();
    }
  });
});

describe("date parsing", () => {
  it("parses caller dates; asOf on a date-only value covers that whole day", () => {
    expect(parseDateArg("2026-03-01")).toBe(Date.UTC(2026, 2, 1));
    expect(parseDateArg("2026-03-01", true)).toBe(Date.UTC(2026, 2, 2) - 1);
    expect(parseDateArg("2026-03")).toBe(Date.UTC(2026, 2, 1));
    expect(parseDateArg("2026-03", true)).toBe(Date.UTC(2026, 3, 1) - 1);
    expect(parseDateArg(undefined)).toBeUndefined();
    expect(() => parseDateArg("soon")).toThrow();
  });

  it("reads spans from queries, and leaves 'may' the verb alone", () => {
    const spans = (q: string) => querySpans(q, NOW).map((s) => [new Date(s.start).toISOString().slice(0, 10), new Date(s.end).toISOString().slice(0, 10)]);
    expect(spans("what did we decide in March")).toEqual([["2026-03-01", "2026-04-01"]]);
    expect(spans("notes from March 2025")).toEqual([["2025-03-01", "2025-04-01"]]);
    expect(spans("release on 2026-03-14")).toEqual([["2026-03-14", "2026-03-15"]]);
    expect(spans("we may need a migration")).toEqual([]);
    expect(spans("is it in may")).toEqual([]);
    expect(spans("talked to March about pricing")).toEqual([]);
    expect(spans("what happened yesterday")).toEqual([["2026-12-11", "2026-12-12"]]);
    expect(spans("last month")).toEqual([["2026-11-01", "2026-12-01"]]);
  });
});
