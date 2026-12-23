// Runs before every request to the app.
// 1) Country check: only allowed countries can open the app. Everyone else is sent to a random website.
//    The list is changed from the app (Settings > Allowed countries, password needed).
// 2) Access check: phones that open the app in the first 3 days after this update are saved automatically.
//    After that, a new phone must type a password once: the admin password, or a one-time code made in the app.
//    (The country, state and city check above always applies, from the first day.)
//    A wrong password sends them to a random website.
// The admin password is NOT in this file. It is the Cloudflare secret ADMIN_PASSWORD.

const DEFAULT_COUNTRIES = ["IN"];                             // India only (and inside India, Mumbai only)
// Inside India: places where the app opens. "S:" = a whole state, "C:" = one city.
const DEFAULT_PLACES = ["C:Mumbai"];                                     // Mumbai city only
// Indian states and union territories: [code, name, other codes and names the location service may use]
const STATES = [
  ["AN", "Andaman and Nicobar Islands"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"], ["AS", "Assam"],
  ["BR", "Bihar"], ["CH", "Chandigarh"], ["CG", "Chhattisgarh", "CT"], ["DH", "Dadra and Nagar Haveli and Daman and Diu", "DN", "DD", "Daman and Diu", "Dadra and Nagar Haveli"],
  ["DL", "Delhi", "National Capital Territory of Delhi", "NCT of Delhi"], ["GA", "Goa"], ["GJ", "Gujarat"], ["HR", "Haryana"],
  ["HP", "Himachal Pradesh"], ["JK", "Jammu and Kashmir"], ["JH", "Jharkhand"], ["KA", "Karnataka"], ["KL", "Kerala"],
  ["LA", "Ladakh"], ["LD", "Lakshadweep"], ["MP", "Madhya Pradesh"], ["MH", "Maharashtra"], ["MN", "Manipur"],
  ["ML", "Meghalaya"], ["MZ", "Mizoram"], ["NL", "Nagaland"], ["OD", "Odisha", "OR", "Orissa"], ["PY", "Puducherry", "Pondicherry"],
  ["PB", "Punjab"], ["RJ", "Rajasthan"], ["SK", "Sikkim"], ["TN", "Tamil Nadu"], ["TS", "Telangana", "TG"], ["TR", "Tripura"],
  ["UP", "Uttar Pradesh"], ["UK", "Uttarakhand", "UT", "Uttaranchal"], ["WB", "West Bengal"],
];
// Cities: main name first, then other names the location service may use (suburbs count as the city)
const CITIES = [
  ["Mumbai", "Bombay", "Navi Mumbai", "Thane"], ["Pune", "Pimpri-Chinchwad", "Pimpri", "Chinchwad"], ["Delhi", "New Delhi"],
  ["Bengaluru", "Bangalore"], ["Chennai", "Madras"], ["Kolkata", "Calcutta"], ["Hyderabad", "Secunderabad"], ["Ahmedabad"],
  ["Lucknow"], ["Kanpur"], ["Noida", "Greater Noida"], ["Ghaziabad"], ["Gurugram", "Gurgaon"], ["Faridabad"], ["Jaipur"],
  ["Kochi", "Cochin", "Ernakulam"], ["Thiruvananthapuram", "Trivandrum"], ["Kozhikode", "Calicut"], ["Nagpur"], ["Nashik"],
  ["Aurangabad", "Chhatrapati Sambhajinagar"], ["Indore"], ["Bhopal"], ["Chandigarh", "Mohali", "Panchkula"], ["Amritsar"],
  ["Varanasi"], ["Prayagraj", "Allahabad"], ["Agra"], ["Meerut"], ["Patna"], ["Bhubaneswar"], ["Guwahati"], ["Ranchi"],
  ["Raipur"], ["Coimbatore"], ["Madurai"], ["Tiruchirappalli", "Trichy"], ["Visakhapatnam", "Vizag"], ["Vijayawada"],
  ["Surat"], ["Vadodara", "Baroda"], ["Mangaluru", "Mangalore"], ["Mysuru", "Mysore"], ["Dehradun"], ["Srinagar"],
  ["Jammu"], ["Leh"], ["Udaipur"], ["Jodhpur"], ["Port Blair"], ["Goa", "Panaji", "Vasco da Gama", "Margao"],
];
function cityOf(name) {                                         // main city name for the visitor, or their own city name
  const n = String(name || "").trim().toLowerCase();
  if (!n) return "";
  const row = CITIES.find((r) => r.some((x) => x.toLowerCase() === n));
  return row ? row[0] : String(name).trim();
}
function placeAllowed(places, st, city) {
  return (st && places.includes("S:" + st)) || (city && places.some((p) => p.toLowerCase() === ("c:" + city).toLowerCase()));
}
function stateOf(regionCode, regionName) {                      // which state the visitor is in (our main code), or ""
  const c = String(regionCode || "").toUpperCase(), n = String(regionName || "").toLowerCase();
  for (const row of STATES) {
    if (row[0] === c || row.slice(2).includes(c) || row.slice(1).some((x) => x.toLowerCase() === n)) return row[0];
  }
  return "";
}
const RANDOM_SITE = "https://en.wikipedia.org/wiki/Special:Random";
const LEARN_DAYS = 3;                                          // first 3 days: every phone is saved automatically
const CODE_MINUTES = 15;                                       // a new code must be used within 15 minutes
const COOKIE = "acc";
const COOKIE_AGE = 400 * 86400;                                // longest a browser keeps it; renewed on every visit

let tablesReady = false;
let countriesCache = null, countriesAt = 0, placesCache = null, placesAt = 0, lockAt = 0;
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
async function allowedPlaces(db) {
  if (placesCache && Date.now() - placesAt < 60000) return placesCache;
  let list = DEFAULT_PLACES;
  try { const v = await getMeta(db, "places"); if (v) list = JSON.parse(v); } catch (e) {}
  placesCache = list; placesAt = Date.now();
  return list;
}
async function lockTime(db) {                                  // the moment the password lock switches on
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
const j=await r.json();if(j.ok){location.replace("/");return;}}
catch(e){}
b.forEach(x=>x.value="");sent=false;b[0].focus();}
b.forEach((x,i)=>{x.addEventListener("input",()=>{const d=x.value.replace(/\\D/g,"");
if(d.length>1){d.slice(0,6).split("").forEach((c,k)=>{if(b[k])b[k].value=c;});b[Math.min(d.length,6)-1].focus();}
else{x.value=d;if(d&&b[i+1])b[i+1].focus();}if(val().length===6)send();});
x.addEventListener("keydown",e=>{if(e.key==="Backspace"&&!x.value&&b[i-1]){b[i-1].focus();b[i-1].value="";}});});
</script></body></html>`;

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return context.next();                              // no database linked: do not block anything
  const path0 = new URL(request.url).pathname;
  // OPEN ACCESS: the app opens for everyone, any phone, any place, no code. Only the admin routes (/api/access/...) keep their checks.
  // To bring the code screen back, set OPEN_ACCESS to false.
  const OPEN_ACCESS = true;
  if (OPEN_ACCESS && !path0.startsWith("/api/access/")) return context.next();
  await setup(db);

  const url = new URL(request.url);
  const path = url.pathname;
  const cf = request.cf || {};
  const country = String(cf.country || "").toUpperCase();
  const city = [cf.city, cf.region].filter(Boolean).join(", ");

  // ---- 1) country check: not on the list = random website
  const countries = await allowedCountries(db);
  let blocked = !!(country && !countries.includes(country));
  // ---- inside India: only the allowed states and cities
  const inIndia = country === "IN";
  const myState = inIndia ? stateOf(cf.regionCode, cf.region) : "";
  const myCity = inIndia ? cityOf(cf.city) : "";
  const places = await allowedPlaces(db);
  if ((myState || myCity) && !placeAllowed(places, myState, myCity)) blocked = true;
  // outside the allowed places: the code screen is shown (no website jump), but nothing opens and no code is accepted
  if (blocked && path !== "/privacy.html") {
    if (path.startsWith("/api/")) return json({ ok: false, error: "Not allowed" }, 401);
    if (isPage(request, path)) return new Response(GATE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return new Response("", { status: 403, headers: { "cache-control": "no-store" } });
  }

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
    if (!via) return json({ ok: false });     // wrong code: the boxes clear and they can try again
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

  // allowed places in India (states and cities): read, or change (admin password needed)
  if (path === "/api/access/places") {
    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!passwordOk(env, body.password)) return json({ ok: false, error: "Wrong password" }, 403);
      const codes = STATES.map((r) => r[0]);
      const list = [...new Set((Array.isArray(body.places) ? body.places : []).map((x) => {
        const v = String(x || "").trim();
        if (/^S:/i.test(v) && codes.includes(v.slice(2).toUpperCase())) return "S:" + v.slice(2).toUpperCase();
        if (/^C:/i.test(v) && v.length > 3 && v.length < 50) return "C:" + cityOf(v.slice(2));
        return "";
      }).filter(Boolean))].slice(0, 100);
      if (!list.length) return json({ ok: false, error: "Keep at least one place" }, 400);
      if ((myState || myCity) && !placeAllowed(list, myState, myCity)) return json({ ok: false, error: "You cannot remove the place you are in now" }, 400);
      await setMeta(db, "places", JSON.stringify(list));
      placesCache = list; placesAt = Date.now();
      return json({ ok: true, places: list });
    }
    return json({ places, states: STATES.map((r) => [r[0], r[1]]), cities: CITIES.map((r) => r[0]), here: { state: myState, city: myCity } });
  }

  // renew the phone's pass on every page open, so it never runs out
  const res = await context.next();
  if (isPage(request, path)) {
    if (Math.random() < 0.2) await db.prepare("UPDATE devices SET last = ? WHERE id = ?").bind(nowS(), id).run();
    return withCookie(res, id);
  }
  return res;
}
