// Runs before every request to the app.
// 1) Country check: only allowed countries can open the app. Everyone else is sent to a random website.
//    The list is changed from the app (Settings > Allowed countries, password needed).
// 2) Access check: phones that opened the app in the first 3 days are saved automatically.
//    After that, a new phone must type a password: the admin password, or a one-time code made in the app.
//    A wrong password sends them to a random website.
// The admin password is NOT in this file. It is the Cloudflare secret ADMIN_PASSWORD.

const DEFAULT_COUNTRIES = ["IN", "SG", "TH", "LK", "VN"];   // India, Singapore, Thailand, Sri Lanka, Vietnam
const RANDOM_SITE = "https://en.wikipedia.org/wiki/Special:Random";
const LEARN_DAYS = 3;                                          // first 3 days: every phone is saved automatically
const CODE_MINUTES = 15;                                       // a new code must be used within 15 minutes
const COOKIE = "acc";
const COOKIE_AGE = 400 * 86400;                                // longest a browser keeps it; renewed on every visit

let tablesReady = false;
let countriesCache = null, countriesAt = 0, lockAt = 0;
const knownIds = new Map();                                    // device id -> time checked (saves database reads)

const nowS = () => Math.floor(Date.now() / 1000);
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
const cookieLine = (id) => `${COOKIE}=${id}; Path=/; Max-Age=${COOKIE_AGE}; HttpOnly; Secure; SameSite=Lax`;

async function setup(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS access_meta (k TEXT PRIMARY KEY, v TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, via TEXT, city TEXT, first INTEGER, last INTEGER)"),
    db.prepare("CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, created INTEGER, used INTEGER, used_by TEXT, city TEXT)"),
  ]);
  tablesReady = true;
}
async function getMeta(db, k) {
  const r = await db.prepare("SELECT v FROM access_meta WHERE k = ?").bind(k).first();
  return r ? r.v : null;
}
async function setMeta(db, k, v) {
  await db.prepare("INSERT INTO access_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v).run();
}
async function allowedCountries(db) {
  if (countriesCache && Date.now() - countriesAt < 60000) return countriesCache;
  let list = DEFAULT_COUNTRIES;
  try { const v = await getMeta(db, "countries"); if (v) list = JSON.parse(v); } catch (e) {}
  countriesCache = list; countriesAt = Date.now();
  return list;
}
async function lockTime(db) {                                  // the moment the lock switches on (3 days after first use)
  if (lockAt) return lockAt;
  await db.prepare("INSERT OR IGNORE INTO access_meta (k, v) VALUES ('lock_at', ?)").bind(String(nowS() + LEARN_DAYS * 86400)).run();
  lockAt = Number(await getMeta(db, "lock_at"));
  return lockAt;
}
async function isKnown(db, id) {
  if (!id) return false;
  const t = knownIds.get(id);
  if (t && Date.now() - t < 300000) return true;
  const r = await db.prepare("SELECT id FROM devices WHERE id = ?").bind(id).first();
  if (r) knownIds.set(id, Date.now());
  return !!r;
}
async function addDevice(db, id, via, city) {
  const n = nowS();
  await db.prepare("INSERT INTO devices (id, via, city, first, last) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET last = excluded.last")
    .bind(id, via, city, n, n).run();
  knownIds.set(id, Date.now());
}
function newId() {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function readCookie(request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([a-f0-9]{32})"));
  return m ? m[1] : "";
}
function passwordOk(env, pw) {
  const real = String(env.ADMIN_PASSWORD || "");
  return real.length > 0 && String(pw || "") === real;
}
function isPage(request, path) {
  return request.method === "GET" && (path === "/" || path.endsWith(".html") || (request.headers.get("accept") || "").includes("text/html"));
}
function withCookie(res, id) {
  const out = new Response(res.body, res);
  out.headers.append("set-cookie", cookieLine(id));
  return out;
}

const GATE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>&#8203;</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0f1a;
font-family:-apple-system,Arial,sans-serif;padding:24px}.p{display:flex;gap:8px}
.p input{width:44px;height:56px;box-sizing:border-box;font-size:26px;font-weight:700;text-align:center;border-radius:12px;
border:1px solid #2b3a55;background:#121a2a;color:#fff;outline:none;-webkit-text-security:disc}
.p input:focus{border-color:#4f7bd8}</style></head>
<body><div class="p">${Array.from({ length: 6 }, () => '<input inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off">').join("")}</div>
<script>
const b=[...document.querySelectorAll(".p input")];let sent=false;setTimeout(()=>b[0].focus(),50);
const val=()=>b.map(x=>x.value).join("");
async function send(){if(sent)return;sent=true;
try{const r=await fetch("/api/access/enter",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:val()})});
const j=await r.json();if(j.ok){location.replace("/");return;}location.replace(j.go||"${RANDOM_SITE}");}
catch(e){location.replace("${RANDOM_SITE}");}}
b.forEach((x,i)=>{x.addEventListener("input",()=>{const d=x.value.replace(/\\D/g,"");
if(d.length>1){d.slice(0,6).split("").forEach((c,k)=>{if(b[k])b[k].value=c;});b[Math.min(d.length,6)-1].focus();}
else{x.value=d;if(d&&b[i+1])b[i+1].focus();}if(val().length===6)send();});
x.addEventListener("keydown",e=>{if(e.key==="Backspace"&&!x.value&&b[i-1]){b[i-1].focus();b[i-1].value="";}});});
</script></body></html>`;

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return context.next();                              // no database linked: do not block anything
  await setup(db);

  const url = new URL(request.url);
  const path = url.pathname;
  const cf = request.cf || {};
  const country = String(cf.country || "").toUpperCase();
  const city = [cf.city, cf.region].filter(Boolean).join(", ");

  // ---- 1) country check: not on the list = random website
  const countries = await allowedCountries(db);
  if (country && !countries.includes(country)) return Response.redirect(RANDOM_SITE, 302);

  // the privacy page is always open (Google Play needs it)
  if (path === "/privacy.html") return context.next();

  // ---- the password screen sends the password here
  if (path === "/api/access/enter" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const code = String(body.code || "").replace(/\D/g, "").slice(0, 6);
    let via = "";
    if (passwordOk(env, code)) via = "password";
    else if (code.length === 6) {
      const r = await db.prepare("UPDATE codes SET used = ?, used_by = ?, city = ? WHERE code = ? AND used = 0 AND created > ?")
        .bind(nowS(), "pending", city, code, nowS() - CODE_MINUTES * 60).run();
      if (r && r.meta && r.meta.changes > 0) via = "code " + code;
    }
    if (!via) return json({ ok: false, go: RANDOM_SITE });     // wrong password: random website (they can try again later)
    const id = newId();
    await addDevice(db, id, via, city);
    if (via.startsWith("code ")) await db.prepare("UPDATE codes SET used_by = ? WHERE code = ?").bind(id, code).run();
    return json({ ok: true }, 200, { "set-cookie": cookieLine(id) });
  }

  // ---- 2) access check
  let id = readCookie(request);
  if (!(await isKnown(db, id))) {
    if (nowS() < (await lockTime(db))) {                       // first 3 days: save this phone automatically
      if (!isPage(request, path)) return context.next();       // save it once, on the page itself, not on every file
      id = id || newId();
      await addDevice(db, id, "first 3 days", city);
      return withCookie(await context.next(), id);
    }
    if (path.startsWith("/api/")) return json({ error: "Not allowed" }, 401);
    if (isPage(request, path)) return new Response(GATE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return new Response("", { status: 403, headers: { "cache-control": "no-store" } });
  }

  // ---- allowed phone from here on
  // make a new one-time code (admin password needed)
  if (path === "/api/access/newcode" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (!passwordOk(env, body.password)) return json({ ok: false, error: "Wrong password" }, 403);
    let code = "";
    for (let i = 0; i < 10 && !code; i++) {
      const n = new Uint32Array(1); crypto.getRandomValues(n);
      const c = String(n[0] % 1000000).padStart(6, "0");
      if (passwordOk(env, c)) continue;
      const r = await db.prepare("INSERT OR IGNORE INTO codes (code, created, used, used_by, city) VALUES (?, ?, 0, '', '')").bind(c, nowS()).run();
      if (r && r.meta && r.meta.changes > 0) code = c;
    }
    if (!code) return json({ ok: false, error: "Could not make a code, try again" }, 500);
    if (Math.random() < 0.2) await db.prepare("DELETE FROM codes WHERE created < ?").bind(nowS() - 30 * 86400).run();
    return json({ ok: true, code, minutes: CODE_MINUTES });
  }
  // allowed countries: read, or change (admin password needed)
  if (path === "/api/access/countries") {
    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!passwordOk(env, body.password)) return json({ ok: false, error: "Wrong password" }, 403);
      const list = [...new Set((Array.isArray(body.countries) ? body.countries : [])
        .map((x) => String(x || "").toUpperCase().trim()).filter((x) => /^[A-Z]{2}$/.test(x)))].slice(0, 100);
      if (!list.length) return json({ ok: false, error: "Keep at least one country" }, 400);
      if (country && !list.includes(country)) return json({ ok: false, error: "You cannot remove the country you are in now" }, 400);
      await setMeta(db, "countries", JSON.stringify(list));
      countriesCache = list; countriesAt = Date.now();
      return json({ ok: true, countries: list });
    }
    return json({ countries, here: country });
  }

  // renew the phone's pass on every page open, so it never runs out
  const res = await context.next();
  if (isPage(request, path)) {
    if (Math.random() < 0.2) await db.prepare("UPDATE devices SET last = ? WHERE id = ?").bind(nowS(), id).run();
    return withCookie(res, id);
  }
  return res;
}
