// POST /api/digits: opt-out handwriting samples from /chinese-digits (D1 binding DIGITS).
//   {op:"save", ...sample} | {op:"discard", id, writer} | {op:"forget", writer}
//   {op:"count", what:"open"|"write"|"tap"} adds one to an anonymous daily total
// No names or IPs are stored. There is no read endpoint: export with
// `wrangler d1 execute chinese-digits --remote --json --command "SELECT ..."`.

export const CONSENT = "2026-12-29-web3"; // bump together with the text in public/chinese-digits/index.html
const CONSENTS = new Set([CONSENT, "2026-12-29-web2"]); // web2 pages may still be open; the terms for samples are the same
const MODELS = new Set(["sq137-57d92b8f", "scr137-8273e38f"]); // the older one may still be open in a tab
const MAX_BYTES = 80_000, MAX_POINTS = 4000, KEEP_DAYS = 730;
const SAVES_PER_HOUR = 200, CALLS_PER_HOUR = 400, ALL_PER_HOUR = 5000, COUNTS_PER_HOUR = 1000;
const UID = /^[0-9a-f]{32}$/;

const reply = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});
class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }
const need = (ok, message, status = 400) => { if (!ok) throw new Refused(status, message); };
const uid = (v) => typeof v === "string" && UID.test(v);
const digit = (v) => Number.isInteger(v) && v >= 0 && v <= 9;
const hex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");

// Read at most MAX_BYTES, whatever content-length claims.
async function readJson(request) {
  const reader = request.body?.getReader();
  need(reader, "格式不對");
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); throw new Refused(413, "資料太大"); }
    chunks.push(value);
  }
  try { return JSON.parse(await new Blob(chunks).text()); } catch { throw new Refused(400, "格式不對"); }
}

function checkSample(d) {
  need(CONSENTS.has(d.consent), "頁面已更新，請重新整理");
  need(uid(d.id) && uid(d.writer), "編號不對");
  need(digit(d.label) && digit(d.answer), "數字不對");
  need(MODELS.has(d.model), "模型版本不對");
  need(["mouse", "pen", "touch"].includes(d.pointer), "輸入方式不對");
  need(Array.isArray(d.strokes) && d.strokes.length >= 1 && d.strokes.length <= 40, "筆畫數不對");
  let points = 0;
  for (const s of d.strokes) {
    need(Array.isArray(s) && s.length >= 1, "筆畫是空的");
    points += s.length;
    for (const p of s) need(Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && v >= -50 && v <= 490), "座標不對");
  }
  need(points <= MAX_POINTS, "筆畫太長");
}

// One IPv6 customer controls at least a /64, so count that instead of single addresses.
const network = (ip) => ip.includes(":") ? ip.split("::")[0].split(":").slice(0, 4).join(":") : ip;

async function limit(db, ip, now, op) {
  const saving = op === "save", counting = op === "count";
  const hour = now.toISOString().slice(0, 13);
  const fresh = hex(crypto.getRandomValues(new Uint8Array(16)));
  const oldest = new Date(now - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  const [, , , row] = await db.batch([
    db.prepare("DELETE FROM samples WHERE day<?").bind(oldest), // every accepted call also purges expired strokes
    db.prepare("DELETE FROM hits WHERE hour<>?").bind(hour),
    db.prepare("INSERT INTO hits(k,hour,salt) VALUES('all',?,?) ON CONFLICT(k) DO NOTHING").bind(hour, fresh),
    db.prepare("SELECT salt FROM hits WHERE k='all'"),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(row.results[0].salt + network(ip)));
  const up = "INSERT INTO hits(k,hour,n) VALUES(?,?,1) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n";
  const mine = await db.prepare(up).bind((counting ? "count:" : "ip:") + hex(new Uint8Array(digest).slice(0, 12)), hour).first();
  need(mine.n <= (saving ? SAVES_PER_HOUR : counting ? COUNTS_PER_HOUR : CALLS_PER_HOUR), "這個小時傳太多次了", 429);
  if (saving) {
    const all = await db.prepare(up).bind("all", hour).first();
    need(all.n <= ALL_PER_HOUR, "現在太多人在用", 429);
  }
}

async function save(db, d, now) {
  const day = now.toISOString().slice(0, 10);
  const split = crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? "train" : "exam";
  const alive = "WHERE NOT EXISTS(SELECT 1 FROM gone WHERE id IN(?,?))";
  // One batch is one transaction, so a deletion cannot land between the check and the write.
  const out = await db.batch([
    db.prepare(`INSERT INTO writers(id,split) SELECT ?,? ${alive} ON CONFLICT(id) DO NOTHING`).bind(d.writer, split, d.id, d.writer),
    db.prepare(`INSERT INTO samples(id,writer,day,consent,label,answer,model,pointer,strokes) SELECT ?,?,?,?,?,?,?,?,? ${alive}
      ON CONFLICT(id) DO UPDATE SET label=excluded.label,answer=excluded.answer,model=excluded.model,pointer=excluded.pointer,strokes=excluded.strokes
      WHERE samples.writer=excluded.writer`)
      .bind(d.id, d.writer, day, d.consent, d.label, d.answer, d.model, d.pointer, JSON.stringify(d.strokes), d.id, d.writer),
    db.prepare("SELECT writer FROM samples WHERE id=?").bind(d.id),
    db.prepare("SELECT COUNT(*) AS n FROM samples WHERE writer=?").bind(d.writer),
  ]);
  need(out[2].results[0]?.writer === d.writer, "這個編號不能用");
  return { saved: out[3].results[0].n };
}

async function discard(db, d) {
  need(uid(d.id) && uid(d.writer), "編號不對");
  const [, gone] = await db.batch([
    db.prepare("INSERT INTO gone(id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM samples WHERE id=? AND writer<>?) ON CONFLICT(id) DO NOTHING").bind(d.id, d.id, d.writer),
    db.prepare("DELETE FROM samples WHERE id=? AND writer=? RETURNING id").bind(d.id, d.writer),
  ]);
  return { deleted: gone.results.length };
}

async function forget(db, d) {
  need(uid(d.writer), "編號不對");
  const [, gone] = await db.batch([
    db.prepare("INSERT INTO gone(id) VALUES(?) ON CONFLICT(id) DO NOTHING").bind(d.writer),
    db.prepare("DELETE FROM samples WHERE writer=? RETURNING id").bind(d.writer),
    db.prepare("DELETE FROM writers WHERE id=?").bind(d.writer),
  ]);
  return { deleted: gone.results.length };
}

async function count(db, d, now) {
  const day = new Date(+now + 8 * 36e5).toISOString().slice(0, 10); // Taipei
  await db.prepare("INSERT INTO counts(day,what,n) VALUES(?,?,1) ON CONFLICT(day,what) DO UPDATE SET n=n+1").bind(day, d.what).run();
  return { counted: true };
}

const OPS = { save, discard, forget, count };

export async function onRequestPost({ request, env }) {
  try {
    need(request.headers.get("origin") === new URL(request.url).origin, "來源不對", 403);
    need((request.headers.get("content-type") || "").split(";")[0].trim() === "application/json", "來源不對", 403);
    const d = await readJson(request);
    need(d && typeof d === "object" && typeof d.op === "string" && Object.hasOwn(OPS, d.op), "沒有這個功能");
    if (d.op === "save") checkSample(d);
    if (d.op === "count") need(["open", "write", "tap"].includes(d.what), "沒有這個計數");
    const now = new Date();
    await limit(env.DIGITS, request.headers.get("cf-connecting-ip") || "0", now, d.op);
    return reply(200, await OPS[d.op](env.DIGITS, d, now));
  } catch (e) {
    if (e instanceof Refused) return reply(e.status, { error: e.message });
    console.error("digits", e?.message);
    return reply(500, { error: "存檔失敗" });
  }
}
