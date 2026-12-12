import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { MemoryStore, sameStatement } from "../src/app/store.js";
import { DEFAULT_CONFIG } from "../src/app/paths.js";
import { MemoryDB } from "../src/db.js";
import { handle } from "../src/mcp/server.js";
import type { Embedder } from "../src/neural/types.js";

let root: string;
let repo: string;
const JAN = Date.UTC(2026, 0, 10);
const MAR = Date.UTC(2026, 2, 10);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nsm-sup-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  process.env.NSM_HOME = join(root, "home");
});

afterEach(() => {
  delete process.env.NSM_HOME;
  rmSync(root, { recursive: true, force: true });
});

const open = (extra: object = {}) =>
  new MemoryStore({ config: { ...DEFAULT_CONFIG }, neural: false, dbPath: join(root, "m.db"), folder: repo, now: () => Date.UTC(2026, 3, 1), ...extra });

/** Bag-of-words embedder: texts sharing most words point the same way. */
const DIM = 64;
const bag = (t: string) => {
  const v = new Float32Array(DIM);
  for (const w of t.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) % DIM;
    v[h]! += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const bagEmbedder: Embedder = { name: "bag", dims: DIM, embed: async (ts) => ts.map(bag) };

describe("supersession", () => {
  it("replaces keeps the old text, marks it superseded and ranks it below its replacement", async () => {
    const store = open();
    try {
      const old = await store.remember("The production deploy target is Railway", { occurredAt: JAN });
      const neu = await store.remember("The production deploy target is Fly", { occurredAt: MAR, replaces: old.id });
      expect(neu.replaced).toBe(old.id);
      const r = await store.recall("production deploy target", 5);
      expect(r.memories.map((m) => m.text)).toEqual(["The production deploy target is Fly", "The production deploy target is Railway"]);
      const stale = r.memories[1]!;
      expect(stale.supersededBy).toBe(neu.id);
      expect(stale.supersededAt!.slice(0, 10)).toBe("2026-03-10");
      expect(stale.reasons).toContain("Superseded");
      expect(r.prompt).toContain(`superseded 2026-03-10 by ${neu.id}`);
    } finally {
      await store.close();
    }
  });

  it("rejects an unknown id to replace, and forgetting the replacement restores the old memory", async () => {
    const store = open();
    try {
      await expect(store.remember("anything", { replaces: "nope" })).rejects.toThrow("no memory with id nope");
      const old = await store.remember("The production deploy target is Railway", { occurredAt: JAN });
      const neu = await store.remember("The production deploy target is Fly", { occurredAt: MAR, replaces: old.id });
      expect(store.forget(neu.id)).toBe(true);
      const r = await store.recall("production deploy target", 5);
      expect(r.memories[0]!.text).toBe("The production deploy target is Railway");
      expect(r.memories[0]!.supersededBy).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("returns similar stored memories on write, lexical without models", async () => {
    const store = open();
    try {
      const a = await store.remember("The production deploy target is Railway");
      await store.remember("Lunch is at noon on Fridays");
      const b = await store.remember("The production deploy target is Fly");
      expect(b.similar.map((m) => m.id)).toEqual([a.id]);
      expect(b.similar[0]!.similarity).toBeGreaterThan(0.35);
      // Replacing hides the replaced memory from `similar` (the caller already knows about it).
      const c = await store.remember("The production deploy target is Render", { replaces: b.id });
      expect(c.similar.map((m) => m.id)).toEqual([a.id]);
      // Pinned rules are not compared.
      expect((await store.remember("Always deploy target checks first", { pinned: true })).similar).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("returns similar stored memories on write by cosine with an embedder", async () => {
    const store = open({ models: { embedder: bagEmbedder } });
    try {
      const a = await store.remember("we deploy the api to railway");
      const b = await store.remember("we deploy the api to fly");
      expect(b.similar.map((m) => m.id)).toEqual([a.id]);
    } finally {
      await store.close();
    }
  });

  it("stores near-duplicates, then folds them into the newest on recall", async () => {
    const store = open();
    try {
      await store.remember("I prefer tabs over spaces.", { occurredAt: JAN });
      const newest = await store.remember("i prefer tabs over spaces", { occurredAt: MAR });
      await store.remember("Note 1 about tabs", { occurredAt: JAN });
      await store.remember("Note 2 about tabs", { occurredAt: JAN });
      expect(store.stats().memories).toBe(4); // nothing dropped at write
      const r = await store.recall("tabs over spaces", 10);
      const pref = r.memories.filter((m) => m.text.toLowerCase().startsWith("i prefer"));
      expect(pref.length).toBe(1);
      expect(pref[0]!.id).toBe(newest.id);
      expect(pref[0]!.alsoSaid!.map((d) => d.occurredAt.slice(0, 10))).toEqual(["2026-01-10"]);
      expect(r.prompt).toContain("said on 2 dates");
      // A different number is a different fact: not folded.
      expect(r.memories.filter((m) => m.text.startsWith("Note")).length).toBe(2);
    } finally {
      await store.close();
    }
  });

  it("groups statements on one subject newest first, the older marked as earlier", async () => {
    const store = open();
    try {
      const old = await store.remember("The production deploy target is Railway", { occurredAt: JAN });
      const neu = await store.remember("The production deploy target is Fly", { occurredAt: MAR });
      const r = await store.recall("production deploy target railway", 5);
      expect(r.memories.map((m) => m.id)).toEqual([neu.id, old.id]);
      expect(r.memories[1]!.earlierOf).toBe(neu.id);
      expect(r.prompt).toContain("earlier statement on the same subject: (2026-01-10) The production deploy target is Railway");
    } finally {
      await store.close();
    }
  });

  it("sameStatement needs equal numbers and near-equal wording", () => {
    const m = (id: string, text: string) => ({ id, text });
    expect(sameStatement(m("a", "Port is 8080"), m("b", "port is 8080."))).toBe(true);
    expect(sameStatement(m("a", "Port is 8080"), m("b", "Port is 8081"))).toBe(false);
    expect(sameStatement(m("a", "We deploy to Railway"), m("b", "We deploy to Fly"))).toBe(false);
  });

  it("MCP: remember takes replaces and occurredAt and lists similar memories; forget points to replaces", async () => {
    const store = open();
    try {
      const call = (name: string, args: object) => handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      const first = (await call("nsm_remember", { text: "The production deploy target is Railway", occurredAt: "2026-01-10", folder: repo }))!.result as any;
      const oldId = first.structuredContent.id;
      const second = (await call("nsm_remember", { text: "The production deploy target is Fly", folder: repo }))!.result as any;
      expect(second.content[0].text).toContain("Similar memories already stored");
      expect(second.content[0].text).toContain(oldId);
      const third = (await call("nsm_remember", { text: "The production deploy target is Render", replaces: oldId, folder: repo }))!.result as any;
      expect(third.content[0].text).toContain(`${oldId} marked superseded`);
      const bad = await call("nsm_remember", { text: "x", replaces: "nope" });
      expect(bad!.error!.message).toContain("no memory with id nope");
      const badDate = await call("nsm_remember", { text: "x", occurredAt: "not a date" });
      expect(badDate!.error!.code).toBe(-32602);
      const tools = ((await handle(store, { jsonrpc: "2.0", id: 2, method: "tools/list" }))!.result as any).tools;
      expect(tools.find((t: any) => t.name === "nsm_forget").description).toContain("replaces");
      const list = (await call("nsm_list", {}))!.result as any;
      expect(list.content[0].text).toContain("[superseded by");
    } finally {
      await store.close();
    }
  });

  it("migrates a store without supersession columns", async () => {
    const path = join(root, "old.db");
    const db = new MemoryDB(path);
    db.close();
    const raw = new Database(path);
    raw.run("DROP INDEX IF EXISTS memories_occurred");
    raw.run("ALTER TABLE memories DROP COLUMN superseded_by");
    raw.run("ALTER TABLE memories DROP COLUMN superseded_at");
    raw.run(`INSERT INTO memories (id, text, source, created_at, occurred_at, strength, strength_at) VALUES ('m1', 'old memory', 'test', 1, 1, 0.4, 1)`);
    raw.close();
    const again = new MemoryDB(path);
    expect(again.get("m1")!.supersededBy).toBeNull();
    again.update("m1", { supersededBy: "m2", supersededAt: 5 });
    expect(again.get("m1")!.supersededAt).toBe(5);
    again.close();
  });
});
