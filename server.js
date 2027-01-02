/* Farmer First DMS v2 server: serves public/index.html and keeps all data in one SQLite database.
   Needs Node.js 22.13 or newer and no other packages.
     node server.js                      start
     node server.js import FILE.json     load a backup made in the browser edition (Backup and Restore) into an empty database
     node server.js reset EMPLOYEE_ID    give an employee a new temporary password and turn off two-step sign-in
   Settings (environment): PORT 3000, HOST 0.0.0.0, DATA_DIR ./data, TZ Asia/Kolkata, OWNER_ID E001, OWNER_NAME Owner, TRUST_PROXY 1 when behind an HTTPS proxy, KEEP_BACKUPS 14 */
"use strict";
process.env.TZ = process.env.TZ || "Asia/Kolkata";
const http = require("node:http"), fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");

const PORT = +(process.env.PORT || 3000), HOST = process.env.HOST || "0.0.0.0", DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data")), PROXY = process.env.TRUST_PROXY === "1", KEEP = +(process.env.KEEP_BACKUPS || 14);
const PAGE = path.join(__dirname, "public", "index.html");
const DEFPW = "Welcome@123", LOCK_N = 5, LOCK_MS = 15 * 60e3, IDLE_MS = 12 * 3600e3, MAX_JSON = 30 * 1024 * 1024, MAX_PHOTO = 12 * 1024 * 1024;

fs.mkdirSync(path.join(DATA, "backups"), { recursive: true });

/* ---------- the page, and the list of collections it uses ---------- */
let page = { raw: null, gz: null, tag: "", mt: 0 }, SYNC = null;
function loadPage() {
  const mt = fs.statSync(PAGE).mtimeMs;
  if (page.raw && page.mt === mt) return page;
  const raw = fs.readFileSync(PAGE), t = raw.toString("utf8"), i = t.indexOf("const SYNC={"), line = t.slice(i, t.indexOf("\n", i)), set = n => {
    const m = line.match(new RegExp(n + ":new Set\\((\\[[^\\]]*\\])\\)"));
    if (!m) throw new Error("public/index.html has no list of collections (" + n + ")");
    return new Set(JSON.parse(m[1]));
  };
  SYNC = { recs: set("recs"), objs: set("objs"), blobs: set("blobs") };
  page = { raw, gz: zlib.gzipSync(raw), tag: '"' + crypto.createHash("sha256").update(raw).digest("hex").slice(0, 20) + '"', mt };
  return page;
}
loadPage();
const known = c => SYNC.recs.has(c) || SYNC.objs.has(c) || SYNC.blobs.has(c);
const keyOf = (c, it) => c === "att" ? it.emp + "|" + it.date : c === "pay" ? it.m : c === "lt" ? it.n : c === "hol" ? it.date : c === "audit" ? it.i : it.id;

/* ---------- database ---------- */
const db = new DatabaseSync(path.join(DATA, "dms.db"));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS records(c TEXT NOT NULL, k TEXT NOT NULL, v TEXT, rev INTEGER NOT NULL, by TEXT, at TEXT, PRIMARY KEY(c,k)) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS records_rev ON records(rev);
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, c TEXT NOT NULL, k TEXT NOT NULL, old TEXT, rev INTEGER NOT NULL, by TEXT, at TEXT);
CREATE INDEX IF NOT EXISTS history_ck ON history(c,k);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS counters(p TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rno(ser TEXT NOT NULL, n INTEGER NOT NULL, uid TEXT, at TEXT, ref TEXT, PRIMARY KEY(ser,n)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, algo TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, must INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0, tfa TEXT, tfa_new TEXT, tfa_last INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(h TEXT PRIMARY KEY, uid TEXT NOT NULL, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, data TEXT NOT NULL, by TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS apikeys(id TEXT PRIMARY KEY, name TEXT NOT NULL, h TEXT NOT NULL UNIQUE, ts TEXT, last TEXT);`);
const q = {};
const sql = s => q[s] || (q[s] = db.prepare(s));
let depth = 0;
function tx(f) {
  if (depth) return f();
  db.exec("BEGIN IMMEDIATE"); depth = 1;
  try { const r = f(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { depth = 0; }
}
const now = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16); };
const meta = k => (sql("SELECT v FROM meta WHERE k=?").get(k) || {}).v, setMeta = (k, v) => sql("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
const topRev = () => sql("SELECT COALESCE(MAX(rev),0) r FROM records").get().r;
const getRec = (c, k) => sql("SELECT v,rev,by FROM records WHERE c=? AND k=?").get(c, k);
const val = (c, k) => { const r = getRec(c, k); return r && r.v != null ? JSON.parse(r.v) : null; };
function putRec(c, k, v, by) {
  const cur = getRec(c, k), rev = topRev() + 1, j = v == null ? null : JSON.stringify(v), at = now();
  if (cur && cur.v != null && c !== "audit") sql("INSERT INTO history(c,k,old,rev,by,at) VALUES(?,?,?,?,?,?)").run(c, k, cur.v, rev, by, at);
  sql("INSERT INTO records(c,k,v,rev,by,at) VALUES(?,?,?,?,?,?) ON CONFLICT(c,k) DO UPDATE SET v=excluded.v,rev=excluded.rev,by=excluded.by,at=excluded.at").run(c, k, j, rev, by, at);
  return rev;
}
const rnd = n => crypto.randomBytes(n).toString("hex");
const audit = (u, a, r, d) => { const i = rnd(8); putRec("audit", i, { i, t: now(), u, a, r, d }, u); };
function nextId(p) {
  return tx(() => {
    for (;;) {
      const n = sql("INSERT INTO counters(p,n) VALUES(?,1) ON CONFLICT(p) DO UPDATE SET n=n+1 RETURNING n").get(p).n, id = p + String(n).padStart(p === "E" ? 3 : 4, "0");
      if (p !== "E" || !getRec("emp", id)) return id;
    }
  });
}

/* computer receipt numbers (cfg.rn): FF/26-27/00001. Given once, in order, kept in rno with the record that uses it */
const RNO = /^([A-Z]{1,3}(?:-[A-Z0-9]{2,3})?(?:-[PM])?\/\d\d-\d\d\/)(\d{5,6})$/;
const rnoOf = (c, v) => !v ? [] : c === "acv" ? [v.mr, v.pno] : c === "chq" ? [v.mr] : c === "sdf" ? [(v.mm || {}).no] : [];
function nextNo(ser, uid) {
  return tx(() => {
    let m = sql("SELECT MAX(n) m FROM rno WHERE ser=?").get(ser).m || 0;
    if (!m) for (const r of sql("SELECT c,v FROM records WHERE c IN ('acv','chq','sdf') AND v IS NOT NULL AND instr(v,?)>0").all(ser)) for (const x of rnoOf(r.c, JSON.parse(r.v))) { const q = RNO.exec(x || ""); if (q && q[1] === ser) m = Math.max(m, +q[2]); }
    sql("INSERT INTO rno(ser,n,uid,at) VALUES(?,?,?,?)").run(ser, m + 1, uid, now());
    return ser + String(m + 1).padStart(5, "0");
  });
}
/* a number in a record never changes, and a new one must be given by the server and not be used by another record. A cleared cheque passes its number to the receipt */
function rnoOk(c, k, o, v) {
  const A = rnoOf(c, o), B = rnoOf(c, v);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const a = A[i] || "", b = B[i] || "", q = RNO.exec(b);
    if (a === b) continue;
    if (RNO.test(a)) return false;
    if (!q) continue;
    const r = sql("SELECT ref FROM rno WHERE ser=? AND n=?").get(q[1], +q[2]), me = c + ":" + k;
    if (!r) return false;
    if (r.ref && r.ref !== me) { const h = /^chq:(.+)$/.exec(r.ref), x = h && c === "acv" && val("chq", h[1]); if (!x || x.mr !== b) return false; }
    sql("UPDATE rno SET ref=? WHERE ser=? AND n=?").run(me, q[1], +q[2]);
  }
  return true;
}

/* ---------- passwords, two-step codes, sessions ---------- */
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const hashPw = (algo, pw, salt) => new Promise((ok, no) => { const f = (e, k) => e ? no(e) : ok(k.toString("hex")); algo === "pbkdf2" ? crypto.pbkdf2(pw, salt, 100000, 32, "sha256", f) : crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, f); });
const user = id => sql("SELECT * FROM users WHERE id=?").get(id);
async function setPw(id, pw, must) {
  const salt = rnd(16), hash = await hashPw("scrypt", pw, salt);
  sql("INSERT INTO users(id,algo,salt,hash,must) VALUES(?,'scrypt',?,?,?) ON CONFLICT(id) DO UPDATE SET algo='scrypt',salt=excluded.salt,hash=excluded.hash,must=excluded.must,fails=0,locked=0").run(id, salt, hash, must ? 1 : 0);
}
const checkPw = async (u, pw) => eq(await hashPw(u.algo, pw, u.salt), u.hash);
const tempPw = () => "Ff" + rnd(4) + "@" + crypto.randomInt(10, 99);
const pwBad = (pw, id) => typeof pw !== "string" || pw.length < 8 || pw.length > 200 ? "Use at least 8 characters" : !/[A-Za-z]/.test(pw) || !/\d/.test(pw) ? "Use both letters and numbers" : pw === DEFPW || pw.toLowerCase() === id.toLowerCase() ? "Choose a different password" : "";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b32 = b => { let s = "", v = 0, n = 0; for (const x of b) { v = v << 8 | x; n += 8; while (n >= 5) { s += B32[v >>> n - 5 & 31]; n -= 5; } v &= 255; } return s; };
const unb32 = s => { const o = []; let v = 0, n = 0; for (const c of s) { v = v << 5 | B32.indexOf(c); n += 5; if (n >= 8) { o.push(v >>> n - 8 & 255); n -= 8; } v &= 255; } return Buffer.from(o); };
function totp(secret, step) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step)); const h = crypto.createHmac("sha1", unb32(secret)).update(b).digest(), o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0"); }
/* the time step of a right code, or 0. A code cannot be used twice */
function totpOk(secret, code, last) { code = String(code || "").replace(/\s/g, ""); if (!/^\d{6}$/.test(code)) return 0; const t = Math.floor(Date.now() / 3e4); for (const s of [t, t - 1, t + 1]) if (s > last && eq(totp(secret, s), code)) return s; return 0; }
const okSt = e => !!e && ["Active", "Probation", "On Leave"].includes(e.st);
const cookie = req => { const m = /(?:^|;\s*)ffsid=([a-f0-9]{64})/.exec(req.headers.cookie || ""); return m ? m[1] : ""; };
function session(req) {
  const t = cookie(req); if (!t) return null;
  const h = sha(t), s = sql("SELECT uid,seen FROM sessions WHERE h=?").get(h); if (!s) return null;
  const n = Date.now(), e = val("emp", s.uid), u = user(s.uid);
  if (n - s.seen > IDLE_MS || !okSt(e) || !u) { sql("DELETE FROM sessions WHERE h=?").run(h); return null; }
  if (n - s.seen > 6e4) sql("UPDATE sessions SET seen=? WHERE h=?").run(n, h);
  return { h, id: s.uid, emp: e, roles: e.roles || [], must: !!u.must, tfa: !!u.tfa };
}
const ipFails = new Map();
const ipOf = req => PROXY && req.headers["x-forwarded-for"] ? String(req.headers["x-forwarded-for"]).split(",").pop().trim() : req.socket.remoteAddress;
const ipBad = ip => { const n = Date.now(), a = (ipFails.get(ip) || []).filter(t => n - t < LOCK_MS); a.length ? ipFails.set(ip, a) : ipFails.delete(ip); return a.length >= 40; };
const ipFail = ip => ipFails.set(ip, [...(ipFails.get(ip) || []), Date.now()]);

/* ---------- who may see and change what ---------- */
const PETTY = 1000;
const has = (s, ...r) => r.some(x => s.roles.includes(x));
const boss = s => has(s, "Owner", "General Manager"), hr = s => boss(s) || has(s, "HR Manager"), acc = s => has(s, "Owner", "General Manager", "Head Accountant", "Accountant"), money = s => acc(s) || has(s, "Cashier"), staffPay = s => hr(s) || acc(s);
const SALARY = ["basic", "hra", "al", "uan"];
/* what a user gets for a record; undefined = hidden */
function view(s, c, k, v) {
  if (v == null) return v;
  if (c === "urq") return v.by === s.id || v.to === s.id || boss(s) || has(s, "Receptionist") && desk(v) ? v : undefined;
  if (c === "fdv" || c === "fdc" || c === "fdl") return front(s) ? v : undefined;
  if (c === "cdoc") return v.v === "all" || boss(s) || v.v === "mgr" && (cdocEdit(s) || acc(s) || has(s, "Sales Manager", "Service Manager", "Spare Parts Manager")) ? v : undefined;
  if (staffPay(s)) return v;
  if (c === "emp" && k !== s.id) { const o = { ...v }; SALARY.forEach(f => delete o[f]); return o; }
  if (c === "pay") { const rows = (v.rows || []).filter(r => r.emp === s.id); return rows.length ? { ...v, rows } : undefined; }
  if (c === "adv") return v.emp === s.id || v.by === s.id ? v : undefined;
  return v;
}
const MANAGE = ["Owner", "General Manager", "Sales Manager", "Telecaller Manager", "HR Manager", "Head Accountant", "Accountant", "Service Manager", "Spare Parts Manager", "Document Manager"];
const became = (o, v, st) => v && v.st === st && (!o || o.st !== st);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/* Maker - Checker - Approver. Nobody takes two steps on one entry; only the Owner may, when nobody else is free. */
const live = r => !!r && (r.st === "Waiting" || r.st === "Pending" || r.st === "Pending approval");
/* a new check must be by this user, who is accounts staff and not the maker */
const ckOk = (s, o, v) => !v || !v.ck || !!o && o.ck === v.ck || !!o && live(o) && v.ck === s.id && acc(s) && (o.by !== s.id || has(s, "Owner"));
/* the approval of a checked entry */
const apOk = (s, o) => !!o && !!o.ck && !o.rt && boss(s) && (has(s, "Owner") || o.by !== s.id && o.ck !== s.id);
const ownerMade = o => { const e = o && val("emp", o.by); return !!e && (e.roles || []).includes("Owner"); };
/* purchase orders: the department head approves up to the limit, above it the General Manager or Owner */
const PRH = { Sales: "Sales Manager", Telecalling: "Telecaller Manager", Service: "Service Manager", "Spare Parts": "Spare Parts Manager", Accounts: "Head Accountant", HR: "HR Manager", Office: "HR Manager" };
const prLim = () => { const n = val("cfg", "prLim"); return typeof n === "number" && n >= 0 ? n : 50000; };
const prHead = (s, dep) => { const c = (val("cfg", "prh") || {})[dep], e = c && val("emp", c); return e && ["Active", "Probation", "On Leave"].includes(e.st) ? c === s.id : !!PRH[dep] && has(s, PRH[dep]); };
const lineSum = L => (L || []).reduce((n, l) => n + Math.round(l.q * (+l.rate || 0)), 0);
const prFit = q => !!q.dt && Array.isArray(q.dt.lines) && q.dt.lines.length > 0 && q.a === lineSum(q.dt.lines) && (q.a <= prLim() || q.ap === "gm");
function mayPr(s, o, v) {
  if (!v) return false;
  if (!o) return v.st === "Waiting" && !v.ck && v.by === s.id && prFit(v);
  if (!live(o) || o.k !== v.k || o.by !== v.by) return false;
  const can = (prHead(s, (o.dt || {}).dep) || boss(s)) && (o.by !== s.id || has(s, "Owner")), body = same([o.dt, o.a, o.ap, o.ref], [v.dt, v.a, v.ap, v.ref]);
  if (became(o, v, "Approved")) {
    if (!body || !can || o.rt) return false;
    if (!o.ck) return v.ck === s.id && (boss(s) || o.ap !== "gm" && o.a <= prLim());
    return v.ck === o.ck && boss(s) && (o.ck !== s.id || has(s, "Owner"));
  }
  if (became(o, v, "Rejected")) return can;
  if (became(o, v, "Withdrawn")) return o.by === s.id;
  if (o.rt && o.by === s.id) return !v.ck && prFit(v);
  if (v.ck && v.ck !== o.ck) return body && !o.ck && v.ck === s.id && can;
  if (v.rt && !o.rt || o.ck && !v.ck) return body && can;
  return body && (v.ck || "") === (o.ck || "");
}
/* a new order must come from a purchase request that this user may finish, with the same total */
function mayOrder(s, v, c) {
  if (v && v.np) return !v.pr && v.by === s.id && /^DP/.test(v.pn || "") && !val("cfg", "npx") && v.st === "Ordered" && (v.lines || []).length > 0 && v.lines.every(l => !l.rq) && (boss(s) || acc(s) || prHead(s, v.dep || "") || c === "sppo" && has(s, "Spare Parts Manager"));   // bought without a purchase order
  const q = v && v.pr && val("mcq", v.pr);
  return !!q && q.k === "pr" && (live(q) || q.st === "Approved") && v.by === q.by && lineSum(v.lines) === q.a && (boss(s) || prHead(s, q.dt.dep) && q.ap !== "gm" && q.a <= prLim() && (q.by !== s.id));
}
/* uploaded papers: the check of a file is written by the person who checked it, never by the uploader (only the Owner may, when alone) */
const filesOf = r => !r ? [] : [...Object.values(r.docs || {}).flat(), ...(r.xd || []), ...(r.im || [])].filter(x => x && x.id);
function filesOk(s, o, v) {
  const old = new Map(filesOf(o).map(x => [x.id, x]));
  return filesOf(v).every(x => {
    const p = old.get(x.id);
    if (p && same(p.v, x.v) && p.by === x.by) return true;
    if (!x.v) return p ? p.by === x.by && !p.v : x.by === s.id;
    return (p ? p.by === x.by : x.by === s.id) && x.v.by === s.id && (x.by !== s.id || has(s, "Owner")) && has(s, "Owner", "General Manager", "Head Accountant", "Accountant", "Document Manager");
  });
}
/* one check mark {s,by,at}: a new one is by this user, who may check and did not upload it */
const DVR = ["Owner", "General Manager", "Head Accountant", "Accountant", "Document Manager"];
const markOk = (s, a, b, by) => same(a, b) || !b || b.by === s.id && (by !== s.id || has(s, "Owner")) && has(s, ...DVR);
const photosOk = (s, o, v) => Object.entries((v && v.iv) || {}).every(([i, x]) => { const p = ((o && o.iv) || {})[i]; return markOk(s, p && p.v, x && x.v, p ? p.by : (x || {}).by) && (!p || p.by === (x || {}).by) && (p || !x.by || x.by === s.id); });
const itemsOf = o => (o.lines || []).map(l => [l.pid || "", l.cp || "", l.name || "", l.q, l.rate]);
const OTM = ["Sales Manager", "Telecaller Manager", "Salesman", "Telecaller", "Document Manager"];   // may enter an old tractor purchase or sale
const setup = () => !!(val("cfg", "su") || {}).on;
/* true = allowed. o is the saved record, v the new one (null = delete) */
function may(s, c, k, o, v) {
  const owner = has(s, "Owner"), ha = has(s, "Head Accountant");
  switch (c) {
    case "audit": return !o && !!v && v.u === s.id;
    case "emp": {
      if (!v) return false;
      if (!hr(s)) { if (!o || k !== s.id) return false; const a = { ...o }, b = { ...v }; delete a.mwl; delete b.mwl; return same(a, b); }
      if (owner) return true;
      const top = x => x ? ["Owner", "General Manager"].filter(r => (x.roles || []).includes(r)).join() : "";
      if (top(o) !== top(v)) return false;
      if (o && (o.roles || []).includes("Owner") && k !== s.id) return false;
      return k !== s.id || SALARY.every(f => same(o && o[f], v[f]));
    }
    case "cfg": if (k === "prLim" || k === "npx" || k === "prh" || k === "brm2" || k === "rn" || k === "gdn" || k === "skd" || k === "ytg" || k === "fdw") return boss(s); return has(s, ...MANAGE);
    case "pts": return boss(s);
    case "tgx": return boss(s) || has(s, "Sales Manager");
    case "tg": {   // targets: the company target by the General Manager or Owner; a Sales Manager for salesmen, and his own only when nobody above set it; a period that is over stays
      if (boss(s)) return true;
      if (!has(s, "Sales Manager")) return false;
      const over = m => { const q = /^Q:/.test(m), [y, n] = m.replace(/^Q:/, "").split("-").map(Number); return new Date(Date.UTC(y, n - 1 + (q ? 3 : 1), 0)).toISOString().slice(0, 10) < new Date(Date.now() + 198e5).toISOString().slice(0, 10); };
      return [o, v].every(t => !t || !over(t.m) && (t.scope === "Individual" || t.scope === "Manager" && t.to === s.id && t.by === s.id));
    }
    case "irate": return boss(s) || has(s, "HR Manager");
    case "brm": case "br": case "plans": case "tm": case "tbm": return has(s, ...MANAGE);
    case "bal": case "attClose": return hr(s);
    case "pay": return staffPay(s) && (!!v || hr(s));
    case "adv": if (became(o, v, "Approved")) return owner; return staffPay(s) || !!v && v.by === s.id && (!o || o.by === s.id);
    case "acs": case "acdo": case "acdc": case "bst": case "ldo": case "tac": case "acvn": case "fnr": case "fpr": case "ipr": return money(s) || !o && !!v;
    case "pyq":
      if (!v || !ckOk(s, o, v)) return false;
      if (!o) return v.st === "Waiting" && !v.ck && v.by === s.id;
      if (became(o, v, "Approved") || became(o, v, "Paid") && o.st === "Waiting") return apOk(s, o) && (owner || ownerMade(o));
      if (became(o, v, "Rejected")) return acc(s) && (o.by !== s.id || owner);
      if (became(o, v, "Paid")) return owner || ha && o.st === "Approved";
      return same(o.o, v.o) || live(o) && !!o.rt && o.by === s.id;
    case "acx": {
      if (!v || !ckOk(s, o, v)) return false;
      if (!o) return v.st === "Pending" && !v.ck;
      if (o.st === "Approved" && v.amt !== o.amt) return false;
      if (v.amt !== o.amt && !(o.rt && o.by === s.id)) return false;
      if (became(o, v, "Approved")) return apOk(s, o) && (!v.vn || owner || ownerMade(o)) || !v.vn && v.amt <= PETTY && v.ck === s.id && acc(s) && (o.by !== s.id || owner);
      return true;
    }
    case "mcq":
      if (v && v.k === "pr" || o && o.k === "pr") return mayPr(s, o, v);
      if (!v || !ckOk(s, o, v)) return false;
      if (!o) return v.st === "Waiting" && !v.ck && v.by === s.id && (money(s) || ["ob", "os"].includes(v.k) && has(s, ...OTM));
      if (!live(o)) return false;
      if (became(o, v, "Approved")) return same([o.k, o.ref, o.v, o.dt, o.a, o.ap], [v.k, v.ref, v.v, v.dt, v.a, v.ap]) && (apOk(s, o) || v.ap === "" && ["dep", "bm", "bt"].includes(v.k) && v.ck === s.id && acc(s) && (o.by !== s.id || owner));
      if (became(o, v, "Rejected")) return acc(s) && (o.by !== s.id || owner);
      return same([o.k, o.v, o.dt, o.a, o.ap], [v.k, v.v, v.dt, v.a, v.ap]) || !!o.rt && o.by === s.id;
    case "acpb": case "acin": return !!o || boss(s);
    case "acv": {
      if (!v) return owner && !RNO.test(o.mr || "") && !RNO.test(o.pno || "");
      if (!ckOk(s, o, v)) return false;
      const cust = v.ty === "Receipt" && v.pt === "Customer";
      if (!o) return v.st === "Pending approval" ? !v.ck : money(s) && !cust && !v._p;
      if (v.st !== o.st && (o.st === "Cancelled" || o.st === "Rejected")) return false;   // a cancelled receipt never comes back
      if (o.st === "Pending approval" && v.st === "Posted") return apOk(s, o);
      if (cust && o.st === "Posted" && (v.st !== o.st && !boss(s) || v.party !== o.party || v.d !== o.d)) return false;
      if (o.st === "Pending approval" && (v.amt !== o.amt || v.ac !== o.ac)) return false;
      if (o.st === "Posted" && (v.amt !== o.amt || v.ty !== o.ty || v.ac !== o.ac)) return boss(s) || ha;
      return true;
    }
    case "crq": return !!v && ckOk(s, o, v) && (became(o, v, "Approved") ? apOk(s, o) : true);
    case "sdf": { const a = (o && o.ho) || null, b = v && v.ho; if (b && !markOk(s, a && a.v, b.v, b.pb || b.by)) return false; return !(v && v.fa && v.fa.st === "Approved" && !(o && o.fa && o.fa.st === "Approved")) || boss(s); }
    case "pdt": case "spp": return !v || photosOk(s, o, v);
    case "att": return !v || !v.mv || same(o && o.mv, v.mv) || v.mv.by === s.id && v.emp !== s.id && (acc(s) || hr(s) || has(s, "Sales Manager"));
    case "urq": {   // Ask now: a manager asks, only that employee answers
      if (!v) return false;
      if (!o) return v.by === s.id && v.to !== s.id && v.st === "Sent" && (has(s, ...ASKERS) || desk(v) && front(s));
      if (!same([o.by, o.to, o.tx, o.due], [v.by, v.to, v.tx, v.due])) return false;
      if (["Accepted", "Done", "Refused"].includes(v.st) && v.st !== o.st) return o.to === s.id;
      return o.to === s.id || o.by === s.id || boss(s) || desk(o) && has(s, "Receptionist") && v.st === "Closed";
    }
    case "fdv": case "fdc": case "fdl":   // reception: visitors, phone calls, letters. Only the Owner or General Manager deletes; who wrote it and when never changes
      if (!v) return boss(s);
      if (!front(s)) return false;
      if (!o) return v.by === s.id;
      return v.by === o.by && (c === "fdl" || v.d === o.d) && (v.br === o.br || boss(s));
    case "sppo": case "vord": case "pord":   // an order is made only by the last approval; its items never change after that
      if (!v) return false;
      if (!o) return mayOrder(s, v, c) || c === "vord" && !v.pr && !v.np && boss(s);
      return same(itemsOf(o), itemsOf(v)) && (o.pn || "") === (v.pn || "") && !!o.np === !!v.np && (money(s) || boss(s) || c === "sppo" && has(s, "Spare Parts Manager") || prHead(s, o.dep || "")) && (boss(s) || same((o.lines || []).map(l => l.rq || 0), (v.lines || []).map(l => l.rq || 0)));
    case "grn": {   // goods that arrived: received by the store, accounts or the department head, verified by the General Manager or Owner who did not receive them
      if (!v) return false;
      const od = v.po && val({ P: "sppo", V: "vord", O: "pord" }[v.k] || "sppo", v.po), own = has(s, "Spare Parts Manager") || acc(s) || boss(s) || !!od && !!od.dep && prHead(s, od.dep), body = r => [r.k, r.po, r.by, r.inv, r.d, r.loc || "", r.lines];
      if (!o) return own && v.by === s.id && v.st === "To verify" && !v.vb;
      if (o.st === "Verified") return same(o, v) || boss(s) && same({ ...o, loc: 0 }, { ...v, loc: 0 });   // only the name of the place can change
      if (v.k !== o.k || v.po !== o.po || v.by !== o.by) return false;
      if (became(o, v, "Verified")) return o.st === "To verify" && boss(s) && o.by !== s.id && v.vb === s.id && same(body(o), body(v)) && Array.isArray(v.cnt) && v.cnt.length === o.lines.length;
      if (became(o, v, "Recount")) return boss(s) && o.by !== s.id && same(body(o), body(v));
      return o.st === "Recount" && v.st === "To verify" && o.by === s.id;
    }
    case "skc": {   // physical stock verification of a showroom or godown: differences are accepted by the General Manager or Owner who did not count
      const nl = x => ({ ...x, loc: 0 }), diff = r => !r || ["mv", "ex"].some(k => (r[k] || []).length) || ["gv", "pv", "av"].some(k => (r[k] || []).some(x => x.s !== x.c));
      if (!v) return o.st === "Open" && (o.by === s.id || boss(s));
      if (!o) return v.by === s.id && v.st === "Open" && !v.r && !v.vb;
      if (v.by !== o.by) return false;
      if (o.st === "Closed") return same(o, v) || boss(s) && same(nl(o), nl(v));
      if (o.st === "Open") return (o.by === s.id || boss(s)) && !v.vb && (v.st === "Open" || !!v.r && v.st === (diff(v.r) ? "To check" : "Closed"));
      const ok = boss(s) && (o.by !== s.id || owner);
      if (v.st === "Closed") return ok && v.vb === s.id && same(o.r, v.r) && o.loc === v.loc;
      return v.st === "Open" ? ok : same(o, v) || boss(s) && same(nl(o), nl(v));
    }
    case "spm":   // parts come into stock from a purchase only by the person who verified them or approved the bill
      return !!o || !v || v.ty !== "In" || /^Job /.test(v.ref || "") || boss(s) || setup();
    case "invs":   // a machine is in stock only after the General Manager or Owner has checked it; the person who entered it cannot do that
      if (!v || v.st !== "In stock" || o && o.st !== "To verify") return true;
      if (o) return boss(s) && (o.by !== s.id || owner);
      return boss(s) || setup() || v.kind === "Implement" && !!v.reg;   // an implement line that is split into serial numbers
    case "vbr": return boss(s) || [o, v].every(b => !b || val("brm", b) === s.id || ((val("cfg", "brm2") || {})[b] || []).includes(s.id));   // village to branch: a Sales Manager only for his own branch
    case "otd": {   // old tractors: approved, cancelled and priced only by the General Manager or Owner, handed over by accounts
      const st = v && v.st, key = x => [x.k, x.fid, x.pr, x.cr, x.uid, x.inv, x.reg, x.by];
      if (!o) return !!v && (boss(s) || st === "Draft" && v.k === "B" && v.by === s.id && (acc(s) || has(s, ...OTM)) && filesOk(s, o, v));
      if (!v) return o.st === "Draft" && (o.by === s.id || boss(s));
      if (!filesOk(s, o, v)) return false;
      if (boss(s)) return true;
      if (o.st === "Draft") return st === "Draft" && v.k === o.k && v.by === o.by && (o.by === s.id || acc(s) || has(s, "Sales Manager", "Document Manager"));
      if (!same(key(o), key(v))) return false;
      return (st === o.st || o.st === "Approved" && st === "Handed over" && o.k === "S" && acc(s)) && (acc(s) || o.by === s.id || has(s, "Sales Manager", "Telecaller Manager", "Document Manager"));
    }
    case "stx":   // a transfer enters the stock of the other branch only after the General Manager or Owner, who did not receive it, has checked it
      if (v && v.st === "Received" && (!o || o.st !== "Received")) return setup() || !!o && o.st === "To verify" && boss(s) && v.vb === s.id && v.rb === o.rb && (o.rb !== s.id || owner) && same(o.lines, v.lines);
      return !(o && o.st === "Received") || boss(s);
    case "osl": return boss(s) || acc(s) || has(s, "Sales Manager", "Telecaller Manager", "Document Manager") && !!v;   // sales made before the app was started
    case "enq":
      if (s.roles.every(r => r === "Receptionist") && (!v || o && !same([o.fid, o.own, o.cur, o.src, o.dp, o.deliv, o.lines], [v.fid, v.own, v.cur, v.src, v.dp, v.deliv, v.lines]))) return false;   // the reception adds an enquiry, and does not change it later
      return !v || filesOk(s, o, v);
    case "cdoc": return !!v && filesOk(s, o, v) && (cdocEdit(s) || !!o && acc(s) && same({ ...o, im: 0 }, { ...v, im: 0 }));
    case "svt": {   // service targets: the Service Manager sets those of mechanics and advisors, the Owner and General Manager set all
      if (boss(s)) return true;
      const t = (v || o || {}).to, e = t && t !== "team" && val("emp", t), rl = (e && e.roles) || [];
      return has(s, "Service Manager") && t !== s.id && (!o || !v || o.to === v.to) && (rl.includes("Mechanic") || rl.includes("Service Advisor")) && !rl.includes("Service Manager");
    }
    default: return true;
  }
}
/* messages sent by the reception, and who works with its registers */
const desk = v => !!v.rf && ["fdv", "fdc", "fdl"].includes(v.rf.t), front = s => has(s, "Receptionist", "Owner", "General Manager", "Sales Manager", "Telecaller Manager", "Telecaller");
const ASKERS = ["Owner", "General Manager", "Sales Manager", "HR Manager", "Head Accountant", "Service Manager", "Spare Parts Manager", "Telecaller Manager"];
const cdocEdit = s => hr(s) || has(s, "Document Manager", "Head Accountant");

/* ---------- requests ---------- */
const HEAD = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "SAMEORIGIN" };
function send(req, res, code, body, type, extra) {
  let b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const h = { ...HEAD, "Content-Type": type || "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra };
  if (b.length > 1400 && !h["Content-Encoding"] && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) { b = zlib.gzipSync(b, { level: 5 }); h["Content-Encoding"] = "gzip"; h.Vary = "Accept-Encoding"; }
  h["Content-Length"] = b.length; res.writeHead(code, h); res.end(req.method === "HEAD" ? undefined : b);
}
class Bad extends Error { constructor(code, m, more) { super(m); this.code = code; this.more = more; } }
const read = (req, max) => new Promise((ok, no) => { const a = []; let n = 0; req.on("data", d => { n += d.length; if (n > max) { no(new Bad(413, "Too large")); req.destroy(); } else a.push(d); }); req.on("end", () => ok(Buffer.concat(a).toString("utf8"))); req.on("error", no); });
const json = async req => { const t = await read(req, MAX_JSON); try { const o = JSON.parse(t || "{}"); if (o && typeof o === "object" && !Array.isArray(o)) return o; } catch (e) { } throw new Bad(400, "Bad request"); };
const secure = req => req.socket.encrypted || PROXY && req.headers["x-forwarded-proto"] === "https";
const setCookie = (req, t) => `ffsid=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${t ? 30 * 86400 : 0}${secure(req) ? "; Secure" : ""}`;

function boot(s) {
  if (!s) return { app: "ffdms", user: null };
  if (s.must) return { app: "ffdms", user: { id: s.id, must: 1 } };
  const S = {}, revs = {};
  for (const r of sql("SELECT c,k,v,rev FROM records WHERE v IS NOT NULL ORDER BY rev").all()) {
    if (!known(r.c)) continue;
    const v = view(s, r.c, r.k, JSON.parse(r.v)); if (v === undefined) continue;
    (revs[r.c] = revs[r.c] || {})[r.k] = r.rev;
    if (SYNC.recs.has(r.c)) (S[r.c] = S[r.c] || []).push(v); else if (SYNC.objs.has(r.c)) (S[r.c] = S[r.c] || {})[r.k] = v; else S[r.c] = v;
  }
  if (S.audit) S.audit.reverse();
  for (const c of SYNC.recs) if (c !== "audit" && S[c] && S[c].length && S[c][0].id !== undefined) S[c].sort((a, b) => String(a.id).localeCompare(String(b.id), "en", { numeric: true }));
  return { app: "ffdms", user: { id: s.id, name: s.emp.name, roles: s.roles, tfa: s.tfa }, S, revs, rev: topRev(), ...(meta("fresh") === "1" && has(s, "Owner") ? { fresh: 1 } : {}) };
}
function ops(s, list) {
  if (!Array.isArray(list) || list.length > 1000) throw new Bad(400, "Bad request");
  return tx(() => list.map(op => {
    const c = op && op.c, k = op && op.k; let v = op && op.v;
    if (typeof c !== "string" || typeof k !== "string" || !k || k.length > 300 || !known(c) || SYNC.blobs.has(c) && k !== "*") return { denied: 1 };
    if (v === undefined) v = null;
    if (v != null && SYNC.recs.has(c) && String(keyOf(c, v)) !== k) return { denied: 1 };
    const cur = getRec(c, k), live = cur && cur.v != null, o = live ? JSON.parse(cur.v) : null;
    if (live && v != null && cur.v === JSON.stringify(v) || !live && v == null) return { ok: 1, rev: cur ? cur.rev : 0 };
    if (live && cur.rev !== (+op.base || 0)) { const w = view(s, c, k, o); return { conflict: 1, v: w === undefined ? null : w, rev: cur.rev }; }
    if (!may(s, c, k, o, v) || !rnoOk(c, k, o, v)) return { denied: 1 };
    return { ok: 1, rev: putRec(c, k, v, s.id) };
  }));
}
function rename(from, to, by) {
  const rw = x => typeof x === "string" ? x === from ? to : x : Array.isArray(x) ? x.map(rw) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [key(k), rw(v)])) : x, key = k => k === from ? to : k.startsWith(from + "|") ? to + k.slice(from.length) : k;
  tx(() => {
    for (const r of sql("SELECT c,k,v FROM records WHERE v IS NOT NULL").all()) {
      if (!r.v.includes(from) && !r.k.includes(from)) continue;
      const v = rw(JSON.parse(r.v)), k = key(r.k);
      if (k !== r.k) { putRec(r.c, r.k, null, by); putRec(r.c, k, v, by); } else if (JSON.stringify(v) !== r.v) putRec(r.c, k, v, by);
    }
    sql("UPDATE users SET id=? WHERE id=?").run(to, from); sql("DELETE FROM sessions WHERE uid=?").run(from);
    audit(by, "Employee", to, "Employee ID changed from " + from);
  });
}

const POST = {
  async "/api/login"(req, res, s, b) {
    const ip = ipOf(req), id = String(b.id || "").trim().toUpperCase(), pw = String(b.pw || ""), bad = "Invalid Employee ID or password";
    if (ipBad(ip)) throw new Bad(429, "Too many attempts from this place. Try again in 15 minutes.");
    const u = user(id) || sql("SELECT * FROM users WHERE id=? COLLATE NOCASE").get(id);
    if (!u || pw.length > 200) { await hashPw("scrypt", pw.slice(0, 200), "x"); ipFail(ip); throw new Bad(401, bad); }
    const n = Date.now(); if (u.locked > n) throw new Bad(429, "Account locked after too many attempts. Try again in " + Math.ceil((u.locked - n) / 6e4) + " minute(s), or ask HR to reset it.");
    const fail = (m, more) => { ipFail(ip); const r = sql("UPDATE users SET fails=fails+1 WHERE id=? RETURNING fails").get(u.id); tx(() => { if (r.fails >= LOCK_N) { sql("UPDATE users SET fails=0,locked=? WHERE id=?").run(Date.now() + LOCK_MS, u.id); audit(u.id, "Login", "Account", "Locked after " + LOCK_N + " failed attempts"); } else audit(u.id, "Login failed", u.id, "Wrong password, code or inactive account"); }); throw new Bad(401, m, more); };
    if (!(await checkPw(u, pw)) || !okSt(val("emp", u.id))) return fail(bad);
    if (u.tfa) { if (!String(b.code || "").trim()) return { need2fa: 1 }; const st = totpOk(u.tfa, b.code, u.tfa_last); if (!st) return fail("The code is wrong. Enter the latest code from your app.", { need2fa: 1 }); sql("UPDATE users SET tfa_last=? WHERE id=?").run(st, u.id); }
    const t = rnd(32);
    if (u.algo !== "scrypt") await setPw(u.id, pw, u.must);
    tx(() => { sql("UPDATE users SET fails=0,locked=0 WHERE id=?").run(u.id); sql("DELETE FROM sessions WHERE seen<?").run(n - IDLE_MS); sql("INSERT INTO sessions(h,uid,seen) VALUES(?,?,?)").run(sha(t), u.id, n); audit(u.id, "Login", u.id, "Signed in"); });
    res.setHeader("Set-Cookie", setCookie(req, t));
    return u.must ? { must: 1 } : {};
  },
  async "/api/logout"(req, res, s, b) { if (s) { sql("DELETE FROM sessions WHERE h=?").run(s.h); tx(() => audit(s.id, "Logout", s.id, b.auto ? "Automatic" : "Signed out")); } res.setHeader("Set-Cookie", setCookie(req, "")); return {}; },
  async "/api/password"(req, res, s, b) {
    if (!s) throw new Bad(401, "Please sign in again");
    const e = pwBad(b.nw, s.id); if (e) throw new Bad(400, e);
    const u = user(s.id), n = Date.now(); if (u.locked > n) throw new Bad(429, "Too many attempts. Try again later.");
    if (!s.must && !(await checkPw(u, String(b.old || "").slice(0, 200)))) { const r = sql("UPDATE users SET fails=fails+1 WHERE id=? RETURNING fails").get(s.id); if (r.fails >= LOCK_N) sql("UPDATE users SET fails=0,locked=? WHERE id=?").run(n + LOCK_MS, s.id); throw new Bad(400, "Current password is wrong"); }
    if (await checkPw(u, b.nw)) throw new Bad(400, "Choose a different password");
    await setPw(s.id, b.nw, 0); sql("DELETE FROM sessions WHERE uid=? AND h<>?").run(s.id, s.h); tx(() => audit(s.id, "Password", s.id, s.must ? "Password set" : "Changed"));
    try { const f = path.join(DATA, "FIRST_LOGIN.txt"); if (s.must && fs.existsSync(f) && fs.readFileSync(f, "utf8").includes(s.id + " ") && !sql("SELECT 1 FROM users WHERE must=1").get()) fs.unlinkSync(f); } catch (x) { }
    return {};
  }
};
/* signed in, password already set */
const USER = {
  "/api/ops": (s, b) => ({ res: ops(s, b.ops) }),
  "/api/nid": (s, b) => { if (!/^[A-Z]{1,4}$/.test(b.p || "")) throw new Bad(400, "Bad request"); return { id: nextId(b.p) }; },
  "/api/rno": (s, b) => { const c = val("cfg", "rn") || {}; if (!c.on) throw new Bad(400, "Computer receipt numbers are not switched on"); if (!RNO.test(b.k + "00001")) throw new Bad(400, "Bad request"); if (!money(s)) throw new Bad(403, "Your role cannot do this"); return { no: nextNo(b.k, s.id) }; },
  "/api/init": s => { if (!has(s, "Owner")) throw new Bad(403, "Only the Owner can do this"); setMeta("fresh", 0); return {}; },
  "/api/2fa/setup": s => { if (s.tfa) throw new Bad(400, "Two-step sign-in is already on"); const k = b32(crypto.randomBytes(20)); sql("UPDATE users SET tfa_new=? WHERE id=?").run(k, s.id); return { secret: k }; },
  "/api/2fa/enable": (s, b) => { const u = user(s.id), st = u.tfa_new && !u.tfa ? totpOk(u.tfa_new, b.code, 0) : 0; if (!st) throw new Bad(400, "The code is wrong. Enter the latest code from your app."); sql("UPDATE users SET tfa=tfa_new,tfa_new=NULL,tfa_last=? WHERE id=?").run(st, s.id); tx(() => audit(s.id, "Password", s.id, "Two-step sign-in turned on")); return {}; },
  "/api/2fa/disable": async (s, b) => {
    const u = user(s.id), n = Date.now(); if (!u.tfa) return {}; if (u.locked > n) throw new Bad(429, "Too many attempts. Try again later.");
    if (!(await checkPw(u, String(b.pw || "").slice(0, 200))) || !totpOk(u.tfa, b.code, u.tfa_last)) { const r = sql("UPDATE users SET fails=fails+1 WHERE id=? RETURNING fails").get(s.id); if (r.fails >= LOCK_N) sql("UPDATE users SET fails=0,locked=? WHERE id=?").run(n + LOCK_MS, s.id); throw new Bad(400, "The password or the code is wrong"); }
    sql("UPDATE users SET tfa=NULL,tfa_last=0,fails=0 WHERE id=?").run(s.id); tx(() => audit(s.id, "Password", s.id, "Two-step sign-in turned off")); return {};
  },
  "/api/admin/reset": async (s, b) => {
    const id = String(b.id || ""), e = val("emp", id); if (!hr(s)) throw new Bad(403, "Your role cannot do this"); if (!e) throw new Bad(404, "Employee not found. Wait a moment and try again."); if (id === s.id) throw new Bad(400, "Use the Password button to change your own password");
    if ((e.roles || []).includes("Owner") && !has(s, "Owner") || (e.roles || []).includes("General Manager") && !boss(s)) throw new Bad(403, "Only the Owner can reset this password");
    const pw = tempPw(); await setPw(id, pw, 1); sql("DELETE FROM sessions WHERE uid=?").run(id); if (has(s, "Owner")) sql("UPDATE users SET tfa=NULL,tfa_last=0 WHERE id=?").run(id);
    tx(() => audit(s.id, "Password", id, b.isNew ? "Initial temporary password issued" : "Reset by " + s.id)); return { pw };
  },
  "/api/admin/rename": (s, b) => {
    const f = String(b.from || ""), t = String(b.to || ""), e = val("emp", f); if (!hr(s)) throw new Bad(403, "Your role cannot do this"); if (!e || f === s.id) throw new Bad(400, "This ID cannot be changed");
    if ((e.roles || []).some(r => ["Owner", "General Manager"].includes(r)) && !has(s, "Owner")) throw new Bad(403, "Only the Owner can change this ID");
    if (!/^[A-Za-z0-9_-]{2,15}$/.test(t)) throw new Bad(400, "Employee ID can have letters, digits, - and _ only (2 to 15 characters)");
    if (sql("SELECT 1 FROM records WHERE c='emp' AND k=? COLLATE NOCASE AND k<>?").get(t, f) || sql("SELECT 1 FROM users WHERE id=? COLLATE NOCASE AND id<>?").get(t, f)) throw new Bad(400, "That Employee ID is already used");
    rename(f, t, s.id); return {};
  },
  "/api/admin/apikeys": (s, b) => {
    if (!has(s, "Owner")) throw new Bad(403, "Only the Owner can do this");
    if (b.act === "new") { const n = String(b.name || "").trim(); if (n.length < 2 || n.length > 60) throw new Bad(400, "Enter a name (2 to 60 characters)"); const k = "ffk_" + rnd(24); sql("INSERT INTO apikeys(id,name,h,ts) VALUES(?,?,?,?)").run(rnd(6), n, sha(k), now()); tx(() => audit(s.id, "Settings", "API key", "Created: " + n)); return { key: k }; }
    if (b.act === "revoke") { sql("DELETE FROM apikeys WHERE id=?").run(String(b.id || "")); tx(() => audit(s.id, "Settings", "API key", "Revoked")); return {}; }
    return { keys: sql("SELECT id,name,ts,last FROM apikeys ORDER BY ts DESC").all() };
  }
};
const V1 = {
  farmers: ["farmers", v => ({ id: v.id, name: v.name, mobile: v.mob, village: v.village, tehsil: v.tehsil, district: v.district })],
  enquiries: ["enq", v => ({ id: v.id, farmer: v.fid, date: v.date, status: v.life, salesman: v.cur, source: v.src, items: (v.lines || []).map(l => ({ category: l.c, item: l.item, qty: l.qty || 1 })), delivered: !!v.deliv, delivery_date: v.dd || "" })],
  files: ["sdf", v => { const g = v.rg || {}; return { id: v.id, chassis: sql("SELECT v FROM records WHERE c='invs' AND v IS NOT NULL AND json_extract(v,'$.eid')=?").all(v.id).map(x => JSON.parse(x.v).reg).filter(Boolean), engine: (v.al || []).map(x => x.eng).filter(Boolean), rto: g.rto || "", registration_no: g.rno || "", registration_date: g.rd || "", insurer: g.ico || "", policy_no: g.ipn || "", policy_from: g.is || "", policy_to: g.ie || "" }; }]
};
const SW = `const C="ffdms-1";self.addEventListener("install",e=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));self.addEventListener("fetch",e=>{const u=new URL(e.request.url);if(e.request.method!="GET"||u.origin!=location.origin||u.pathname!="/")return;e.respondWith(fetch(e.request).then(r=>{if(r.ok){const c=r.clone();e.waitUntil(caches.open(C).then(k=>k.put("/",c)))}return r}).catch(()=>caches.match("/").then(r=>r||Response.error())))});`;

async function handle(req, res) {
  const url = new URL(req.url, "http://x"), p = url.pathname, get = req.method === "GET" || req.method === "HEAD";
  if (get && (p === "/" || p === "/index.html")) {
    const g = loadPage(), z = /\bgzip\b/.test(req.headers["accept-encoding"] || ""), h = { ETag: g.tag, "Cache-Control": "no-cache", Vary: "Accept-Encoding" };
    if (req.headers["if-none-match"] === g.tag) { res.writeHead(304, { ...HEAD, ...h }); return res.end(); }
    return send(req, res, 200, z ? g.gz : g.raw, "text/html; charset=utf-8", z ? { ...h, "Content-Encoding": "gzip" } : h);
  }
  if (get && p === "/sw.js") return send(req, res, 200, SW, "text/javascript; charset=utf-8");
  if (get && p === "/healthz") return send(req, res, 200, { ok: true, rev: topRev() });
  if (get && p.startsWith("/api/v1/")) {
    const m = /^Bearer (ffk_[a-f0-9]{48})$/.exec(req.headers.authorization || ""), k = m && sql("SELECT id FROM apikeys WHERE h=?").get(sha(m[1])), t = V1[p.slice(8)];
    if (!k) throw new Bad(401, "A valid API key is needed"); if (!t) throw new Bad(404, "Not found");
    sql("UPDATE apikeys SET last=? WHERE id=?").run(now(), k.id);
    const since = +(url.searchParams.get("since") || 0) || 0;
    return send(req, res, 200, { rev: topRev(), items: sql("SELECT k,v,rev FROM records WHERE c=? AND rev>? ORDER BY rev").all(t[0], since).map(r => r.v == null ? { id: r.k, deleted: true } : t[1](JSON.parse(r.v))) });
  }
  const s = session(req);
  if (get && p === "/api/boot") return send(req, res, 200, boot(s));
  if (!p.startsWith("/api/")) throw new Bad(404, "Not found");
  if (!get) {
    if (req.method !== "POST") throw new Bad(405, "Not allowed");
    /* only our own page can send this header, so other sites cannot act for a signed-in user */
    if (req.headers["x-ff"] !== "1") throw new Bad(403, "Not allowed");
    if (Object.hasOwn(POST, p)) { const b = await json(req); return send(req, res, 200, await POST[p](req, res, s, b)); }
  }
  if (!s || s.must) throw new Bad(401, "Please sign in again");
  if (get && p === "/api/changes") {
    const since = +(url.searchParams.get("since") || 0) || 0, ch = [];
    for (const r of sql("SELECT c,k,v,rev FROM records WHERE rev>? ORDER BY rev").all(since)) { if (!known(r.c)) continue; const v = r.v == null ? null : view(s, r.c, r.k, JSON.parse(r.v)); ch.push(v === undefined ? { c: r.c, k: r.k, hide: 1, rev: r.rev } : { c: r.c, k: r.k, v, rev: r.rev }); }
    return send(req, res, 200, { ch, rev: topRev() });
  }
  if (p === "/api/photo") {
    const id = url.searchParams.get("id") || ""; if (!/^ffp_[\w.|-]{1,120}$/.test(id)) throw new Bad(400, "Bad photo name");
    const o = sql("SELECT data,by FROM photos WHERE id=?").get(id);
    if (get) { if (!o) throw new Bad(404, "Not found"); return send(req, res, 200, o.data, "text/plain; charset=utf-8"); }
    const d = await read(req, MAX_PHOTO); if (!/^data:(image\/(jpeg|png|webp|gif)|application\/pdf);base64,[A-Za-z0-9+/=]+$/.test(d)) throw new Bad(400, "Not a photo or PDF");
    if (o && o.by !== s.id && !hr(s)) throw new Bad(403, "This photo belongs to someone else");
    sql("INSERT INTO photos(id,data,by,at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,by=excluded.by,at=excluded.at").run(id, d, s.id, now());
    return send(req, res, 200, {});
  }
  if (!get && Object.hasOwn(USER, p)) return send(req, res, 200, await USER[p](s, await json(req)));
  throw new Bad(404, "Not found");
}

/* ---------- first start, import, backups ---------- */
const note = (t) => { const f = path.join(DATA, "FIRST_LOGIN.txt"); fs.writeFileSync(f, t, { mode: 0o600 }); return f; };
async function firstRun() {
  if (sql("SELECT 1 FROM records WHERE c='emp' AND v IS NOT NULL").get()) return;
  const id = (process.env.OWNER_ID || "E001").toUpperCase(), pw = tempPw(), d = now().slice(0, 10); if (!/^[A-Z0-9_-]{2,15}$/.test(id)) throw new Error("OWNER_ID is not valid");
  await setPw(id, pw, 1);
  tx(() => { putRec("emp", id, { id, name: process.env.OWNER_NAME || "Owner", roles: ["Owner"], dept: "Management", st: "Active", basic: 0, hra: 0, al: 0, pf: 0, esic: 0, uan: "", join: d }, id); setMeta("fresh", 1); });
  const f = note(id + "  " + pw + "\nThe Owner must set a new password at the first sign-in. This file is removed after that.\n");
  console.log("First start. Owner login: " + id + "\nThe temporary password is in " + f);
}
/* roles that were merged: stored employees get the new name once */
const OLDROLE = ["Recovery Manager", "Recovery Executive", "Retail Manager", "Retail Executive"];
function mergeRoles() {
  for (const x of sql("SELECT k,v FROM records WHERE c='emp' AND v IS NOT NULL").all()) {
    const e = JSON.parse(x.v); if (!(e.roles || []).some(r => OLDROLE.includes(r))) continue;
    e.roles = [...new Set(e.roles.map(r => OLDROLE.includes(r) ? "Loan and Recovery Executive" : r))];
    tx(() => putRec("emp", x.k, e, "system"));
  }
}
async function importFile(file) {
  const d = JSON.parse(fs.readFileSync(file, "utf8")), S = d && d.S;
  if (!d || d.app !== "ffdms2" || !S || !Array.isArray(S.emp) || !Array.isArray(S.farmers) || !S.emp.some(e => (e.roles || []).includes("Owner") && okSt(e))) throw new Error("This is not a DMS v2 backup file.");
  if (sql("SELECT 1 FROM records WHERE c<>'emp' AND c<>'audit' LIMIT 1").get()) throw new Error("The database already has data. Import only works into an empty database. Use a new DATA_DIR.");
  const list = []; let n = 0;
  const cred = S.cred || {}, plan = [];
  for (const e of S.emp) { const c = cred[e.id]; if (c && c.h && c.s) plan.push([e.id, "pbkdf2", c.s, c.h, c.must ? 1 : 0]); else { const pw = tempPw(), salt = rnd(16); plan.push([e.id, "scrypt", salt, await hashPw("scrypt", pw, salt), 1]); if (okSt(e)) list.push(e.id + "  " + pw + "  " + e.name); } }
  tx(() => {
    db.exec("DELETE FROM records; DELETE FROM history; DELETE FROM users; DELETE FROM sessions; DELETE FROM counters; DELETE FROM rno");
    let rev = 0; const at = now(), ins = sql("INSERT OR REPLACE INTO records(c,k,v,rev,by,at) VALUES(?,?,?,?,'import',?)"), put = (c, k, v) => { ins.run(c, String(k), JSON.stringify(v), ++rev, at); n++; };
    for (const c of SYNC.recs) for (const it of c === "audit" ? (S[c] || []).slice().reverse() : S[c] || []) if (it && keyOf(c, it) != null) put(c, keyOf(c, it), it);
    for (const c of SYNC.objs) for (const [k, v] of Object.entries(S[c] || {})) if (v !== undefined) put(c, k, v);
    for (const c of SYNC.blobs) if (S[c] !== undefined && S[c] !== null) put(c, "*", S[c]);
    const top = { ...(S.seq || {}) };
    for (const c of SYNC.recs) for (const it of S[c] || []) { const m = /^([A-Z]{1,4})(\d{3,9})$/.exec(it && it.id || ""); if (m) top[m[1]] = Math.max(top[m[1]] || 0, +m[2]); }
    for (const p in top) if (/^[A-Z]{1,4}$/.test(p)) sql("INSERT INTO counters(p,n) VALUES(?,?)").run(p, Math.floor(+top[p]) || 0);
    for (const u of plan) sql("INSERT INTO users(id,algo,salt,hash,must) VALUES(?,?,?,?,?)").run(...u);
    for (const [k, v] of Object.entries(d.ph || {})) if (/^ffp_/.test(k) && typeof v === "string") sql("INSERT OR REPLACE INTO photos(id,data,by,at) VALUES(?,?,'import',?)").run(k, v, at);
    setMeta("fresh", 0);
  });
  console.log("Imported " + n + " records and " + Object.keys(d.ph || {}).length + " photos.");
  console.log("Employees who set their own password keep it.");
  if (list.length) console.log("Temporary passwords for the other " + list.length + " are in " + note(list.join("\n") + "\nEach person must set a new password at the first sign-in. Delete this file when all have done it.\n"));
}
function backup() {
  try {
    const dir = path.join(DATA, "backups"), f = path.join(dir, "dms-" + now().slice(0, 10) + ".db");
    if (!fs.existsSync(f)) { const t = f + ".tmp"; if (fs.existsSync(t)) fs.unlinkSync(t); db.prepare("VACUUM INTO ?").run(t); fs.renameSync(t, f); }
    fs.readdirSync(dir).filter(x => /^dms-\d{4}-\d\d-\d\d\.db$/.test(x)).sort().slice(0, -Math.max(1, KEEP)).forEach(x => fs.unlinkSync(path.join(dir, x)));
  } catch (e) { console.error("Backup failed:", e.message); }
}

async function main() {
  const [, , cmd, arg] = process.argv;
  if (cmd === "import") return importFile(arg);
  if (cmd === "reset") { const id = String(arg || ""); if (!okSt(val("emp", id))) throw new Error("No active employee with ID " + id); const pw = tempPw(); await setPw(id, pw, 1); sql("UPDATE users SET tfa=NULL,tfa_last=0 WHERE id=?").run(id); sql("DELETE FROM sessions WHERE uid=?").run(id); console.log("Temporary password for " + id + ": " + pw); return; }
  if (cmd) throw new Error("Unknown command: " + cmd);
  await firstRun(); mergeRoles(); backup(); setInterval(backup, 3600e3).unref();
  const srv = http.createServer((req, res) => handle(req, res).catch(e => { if (!(e instanceof Bad)) console.error(now(), req.method, req.url.split("?")[0], e); if (res.headersSent) return res.destroy(); send(req, res, e instanceof Bad ? e.code : 500, { err: e instanceof Bad ? e.message : "Something went wrong on the server", ...(e.more || {}) }); }));
  srv.listen(PORT, HOST, () => console.log("DMS v2 is running on port " + PORT + ". Data folder: " + DATA));
  const stop = () => { srv.close(() => { db.close(); process.exit(0); }); srv.closeAllConnections(); }; process.on("SIGTERM", stop); process.on("SIGINT", stop);
}
main().catch(e => { console.error(e.message); process.exit(1); });
