import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONSENT, onRequestPost } from "../functions/api/digits.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
// Minimal D1 stand-in over real SQLite; batch() is one transaction, as in D1.
function d1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(read("../tools/chinese-digits/schema.sql"));
  const run = (sql, a) => ({ results: raw.prepare(sql).all(...a) });
  const stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), run: async () => run(sql, a), first: async () => run(sql, a).results[0] ?? null, go: () => run(sql, a) });
  return { raw, prepare: (sql) => stmt(sql), batch: async (list) => {
    raw.exec("BEGIN");
    try { const out = list.map((s) => s.go()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
  } };
}
const id = (n) => n.toString(16).padStart(32, "0");
const good = { op: "save", consent: CONSENT, id: id(1), writer: id(100), label: 6, answer: 9, model: "sq137-57d92b8f", pointer: "pen", strokes: [[[1.5, 2], [3, 4]]] };
let db;
const call = async (body, headers = {}, ip = "192.0.2.1") => {
  const r = await onRequestPost({ env: { DIGITS: db }, request: new Request("https://example.test/api/digits", {
    method: "POST", headers: { origin: "https://example.test", "content-type": "application/json", "cf-connecting-ip": ip, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return [r.status, await r.json()];
};
const rows = (sql = "SELECT * FROM samples ORDER BY id") => db.raw.prepare(sql).all();
beforeEach(() => { db = d1(); });

describe("/api/digits", () => {
  it("saves, and a retry with a new answer updates the same row", async () => {
    expect(await call(good)).toEqual([200, { saved: 1 }]);
    expect(await call({ ...good, label: 7 })).toEqual([200, { saved: 1 }]);
    expect(await call({ ...good, id: id(2) })).toEqual([200, { saved: 2 }]);
    expect(rows().map((r) => r.label)).toEqual([7, 6]);
    expect(rows("SELECT * FROM writers")).toHaveLength(1);
  });
  it("never lets another writer overwrite, discard or forget a sample", async () => {
    await call(good);
    expect((await call({ ...good, writer: id(200), label: 1 }))[0]).toBe(400);
    expect(await call({ op: "discard", id: id(1), writer: id(200) })).toEqual([200, { deleted: 0 }]);
    expect(await call({ op: "forget", writer: id(200) })).toEqual([200, { deleted: 0 }]);
    expect(rows()[0].label).toBe(6);
    expect((await call({ ...good, label: 2 }))[0]).toBe(200);
  });
  it("keeps deleted data deleted when a save arrives late", async () => {
    await call(good);
    expect(await call({ op: "discard", id: id(1), writer: id(100) })).toEqual([200, { deleted: 1 }]);
    expect((await call(good))[0]).toBe(400);
    await call({ ...good, id: id(2) });
    expect(await call({ op: "forget", writer: id(100) })).toEqual([200, { deleted: 1 }]);
    expect((await call({ ...good, id: id(3) }))[0]).toBe(400);
    expect(rows()).toHaveLength(0);
    expect(rows("SELECT * FROM writers")).toHaveLength(0);
  });
  it.each([
    ["consent", "old"], ["id", "x"], ["writer", 5], ["label", 10], ["label", true], ["answer", 1.5], ["model", "x"], ["pointer", "x"],
    ["strokes", []], ["strokes", [[]]], ["strokes", [[[1, 491]]]], ["strokes", [[[1, "2"]]]], ["strokes", [[[1, null]]]], ["strokes", [Array(4001).fill([1, 1])]], ["strokes", Array(41).fill([[1, 1]])], ["op", "x"],
  ])("refuses a bad %s", async (k, v) => {
    expect((await call({ ...good, [k]: v }))[0]).toBe(400);
    expect(rows()).toHaveLength(0);
  });
  it("refuses other origins, wrong types, broken JSON and oversized bodies", async () => {
    expect((await call(good, { origin: "https://evil.test" }))[0]).toBe(403);
    expect((await call(good, { "content-type": "text/plain" }))[0]).toBe(403);
    for (const b of ["{", "null", "[]", "3"]) expect((await call(b))[0]).toBe(400);
    expect((await call(" ".repeat(90_000)))[0]).toBe(413);
    expect(rows()).toHaveLength(0);
  });
  it("limits each address per hour, stores no address, and resets next hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T05:10:00Z") });
    try {
      for (let i = 0; i < 200; i++) expect((await call({ ...good, id: id(i + 1) }))[0]).toBe(200);
      expect((await call({ ...good, id: id(900) }))[0]).toBe(429);
      expect((await call({ op: "discard", id: id(1), writer: id(100) }))[0]).toBe(200);
      expect((await call({ ...good, id: id(901) }, {}, "192.0.2.2"))[0]).toBe(200);
      expect(JSON.stringify(rows("SELECT * FROM hits"))).not.toContain("192.0.2");
      const salt = rows("SELECT salt FROM hits WHERE k='all'")[0].salt;
      vi.setSystemTime(new Date("2027-01-01T06:00:01Z"));
      expect((await call({ ...good, id: id(902) }))[0]).toBe(200);
      expect(rows("SELECT salt FROM hits WHERE k='all'")[0].salt).not.toBe(salt);
    } finally { vi.useRealTimers(); }
  });
  it("drops samples older than two years", async () => {
    await call(good);
    db.raw.exec("UPDATE samples SET day='2020-01-01'");
    expect(await call({ op: "forget", writer: id(200) })).toEqual([200, { deleted: 0 }]);
    expect(rows()).toHaveLength(0);
  });
  it("adds anonymous daily totals by Taipei day without using up the save limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T15:59:00Z") });
    try {
      for (const what of ["open", "write", "write"]) expect(await call({ op: "count", what, writer: id(100) })).toEqual([200, { counted: true }]);
      vi.setSystemTime(new Date("2027-01-01T16:01:00Z"));
      await call({ op: "count", what: "open" });
      expect(rows("SELECT * FROM counts ORDER BY day,what").map((r) => Object.values(r))).toEqual([["2027-01-01", "open", 1], ["2027-01-01", "write", 2], ["2027-01-02", "open", 1]]);
      for (const what of ["x", null, 1, ["open"]]) expect((await call({ op: "count", what }))[0]).toBe(400);
      for (let i = 0; i < 999; i++) await call({ op: "count", what: "tap" });
      expect((await call({ op: "count", what: "tap" }))[0]).toBe(429);
      expect(rows("SELECT n FROM counts WHERE what='tap'")[0].n).toBe(999);
      expect((await call(good))[0]).toBe(200);
    } finally { vi.useRealTimers(); }
  });
  it("still accepts samples from pages opened before the counter notice", async () => {
    expect((await call({ ...good, consent: "2026-12-29-web2", model: "scr137-8273e38f" }))[0]).toBe(200);
    expect(rows()[0].consent).toBe("2026-12-29-web2");
  });
  it.each(["constructor", "toString", ["save"], undefined])("refuses op %s", async (op) => {
    expect((await call({ op, writer: id(1) }))[0]).toBe(400);
  });
  it("counts one IPv6 /64 as one address", async () => {
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:ffff:1:2:3", "2001:db8:1:3::1"]) await call(good, {}, ip);
    expect(rows("SELECT n FROM hits WHERE k<>'all' ORDER BY n").map((r) => r.n)).toEqual([1, 2]);
  });
  it("reports a database failure instead of pretending to save", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.raw.exec("DROP TABLE samples");
    expect((await call(good))[0]).toBe(500);
  });
  it("page and endpoint agree on the notice version and model", () => {
    const html = read("../public/chinese-digits/index.html");
    expect(html).toContain(`CONSENT='${CONSENT}'`);
    expect(read("../public/chinese-digits/models.js")).toContain(good.model);
  });
});
