// WIDEBODY TRACK server helper (Cloudflare Pages Function, free plan).
// 1. Fetches Flightradar24 and ADS-B data for the app (phones cannot ask Flightradar24 directly).
// 2. Keeps the shared settings (stations, aircraft), the team voice message and who is online, in the free D1 database.
// The password is NOT in this file. It is set in Cloudflare as a secret called ADMIN_PASSWORD.

// Air India wide-body aircraft (Boeing 787-8, 787-9, 777-300ER, 777-200LR, Airbus A350)
const DEFAULT_REGS = [
  "VT-ANA", "VT-ANC", "VT-AND", "VT-ANE", "VT-ANG", "VT-ANH", "VT-ANI", "VT-ANJ", "VT-ANK", "VT-ANL", "VT-ANM",
  "VT-ANN", "VT-ANO", "VT-ANP", "VT-ANQ", "VT-ANR", "VT-ANS", "VT-ANT", "VT-ANU", "VT-ANV", "VT-ANW", "VT-ANX",
  "VT-ANY", "VT-ANZ", "VT-NAA", "VT-NAC",
  "VT-AWA", "VT-AWB", "VT-AWC", "VT-AWD", "VT-TSD", "VT-TSE", "VT-TSH", "VT-TSN", "VT-TSO", "VT-TSP",
  "VT-AEM", "VT-AEN", "VT-AEO", "VT-AEP", "VT-AEQ", "VT-ALJ", "VT-ALK", "VT-ALL", "VT-ALM", "VT-ALN", "VT-ALO",
  "VT-ALP", "VT-ALQ", "VT-ALR", "VT-ALS", "VT-ALT", "VT-ALU", "VT-ALX",
  "VT-ALF", "VT-ALG", "VT-AEF", "VT-AEI",
  "VT-JRA", "VT-JRB", "VT-JRC", "VT-JRD", "VT-JRE", "VT-JRF", "VT-JRG", "VT-JRH", "VT-JRI"];
const DEFAULT_STATIONS = [{ code: "BOM", name: "Mumbai" }, { code: "DEL", name: "Delhi" }, { code: "BLR", name: "Bengaluru" },
  { code: "MAA", name: "Chennai" }, { code: "CCU", name: "Kolkata" }];
// airport positions, for "aircraft near this airport" from the free ADS-B networks
const AIRPORTS = { BOM: [19.0887, 72.8679], DEL: [28.5562, 77.1000], BLR: [13.1986, 77.7066], MAA: [12.9941, 80.1709],
  CCU: [22.6547, 88.4467], HYD: [17.2403, 78.4294], COK: [10.1520, 76.4019], AMD: [23.0772, 72.6347], GOI: [15.3808, 73.8314],
  GOX: [15.7300, 73.8660], PNQ: [18.5821, 73.9197], TRV: [8.4821, 76.9201], LKO: [26.7606, 80.8893], ATQ: [31.7096, 74.7973],
  JAI: [26.8242, 75.8122], CCJ: [11.1368, 75.9553], NAG: [21.0922, 79.0472], GAU: [26.1061, 91.5859], IXC: [30.6735, 76.7885] };
const MSG_PER_DAY = 3;
const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
};

function json(data, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

// Flightradar24 refused twice in a row? Leave it alone for 4 minutes instead of asking again and again.
let frRefused = 0, frPause = 0;
const isFr = (u) => u.startsWith("https://api.flightradar24.com/");
// Flightradar24's own times always win. A backup answer only fills what Flightradar24 left empty. Of two Flightradar24
// answers the newer one wins (ft = when Flightradar24 gave it).
function keepFr(o, f) {
  if (!o) return f;
  if (!f.backup) return !o.backup && (o.ft || 0) > (f.ft || 0) ? o : f;
  if (o.backup) return f;
  return Object.assign({}, o, { reg: f.reg, model: f.model || o.model, rd: o.rd || f.rd, ed: o.ed || f.ed, ea: o.ea || f.ea, live: !!(f.live || o.live) });
}
const sameTrip = (x, f) => x.flight === f.flight && Math.abs((x.sd || x.sa) - (f.sd || f.sa)) < 6 * 3600;

// Ask a website, but keep the answer for `ttl` seconds so everyone shares one answer.
async function cachedFetch(ctx, url, ttl, headers = UA) {
  const cache = caches.default;
  const key = new Request("https://widebody-cache/" + encodeURIComponent(url));
  const hit = await cache.match(key);
  if (hit) return { data: await hit.json(), cached: true };
  const fr = isFr(url);
  if (fr && Date.now() < frPause) throw new Error("Flightradar24 is refusing, waiting");
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers, cf: { cacheTtl: 0 } });
      if (fr && (r.status === 403 || r.status === 429)) {
        if (++frRefused >= 2) { frPause = Date.now() + 240000; frRefused = 0; }
        last = new Error("refused " + r.status); break;                  // refused: do not ask the same thing again at once
      }
      if (r.status === 429 || r.status >= 500) { last = new Error("busy " + r.status); await sleep(800); continue; }
      if (!r.ok) throw new Error("status " + r.status);
      if (fr) frRefused = 0;
      const data = await r.json();
      const res = new Response(JSON.stringify(data), { headers: { "cache-control": `public, max-age=${ttl}` } });
      ctx.waitUntil(cache.put(key, res));
      return { data, cached: false };
    } catch (e) { last = e; if (attempt === 0) await sleep(600); }
  }
  throw last || new Error("failed");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtFlight(v) {
  const s = String(v || "").toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^([A-Z0-9]{2})0*(\d+)([A-Z]?)$/);
  return m ? m[1] + m[2] + m[3] : s;
}
function fmtReg(v) {
  let s = String(v || "").toUpperCase().replace(/\s+/g, "");
  if (s.startsWith("VT") && s.length === 5) s = "VT-" + s.slice(2);
  return s;
}

const DIAL_BASE = "https://www.newdelhiairport.in/dial-api/flight-info/flight/departure?Terminal=&search=&loadMore=true&FltWay=";
const DIAL_HEADERS = Object.assign({}, UA, {
  "Referer": "https://www.newdelhiairport.in/live-flight-information/",
  "Accept-Language": "en-IN,en;q=0.9",
});
async function delhiBays(ctx) {
  const out = new Map();           // flight number + time, so the same flight is listed only once
  const rows = [];
  const status = { I: false, D: false };
  for (const way of ["I", "D"]) {     // I = international (checked first), D = domestic
    try {
      const { data } = await cachedFetch(ctx, DIAL_BASE + way, 540, DIAL_HEADERS);   // shared for 9 minutes
      if (!Array.isArray(data)) throw new Error("not a list");
      status[way] = true;
      for (const r of data) {
        const gate = String((r && r.GATE_BELT) || "").trim().toUpperCase();
        const flight = fmtFlight(r && r.FLIGHTNUMBER);
        const day = String((r && (r.FLIGHTDATE || r.FDATE)) || "").slice(0, 10);
        const tm = String((r && r.SCHEDULED_TIME) || "").trim();
        if (!flight || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{1,2}:\d{2}$/.test(tm)) continue;
        const ts = Math.round(Date.parse(day + "T" + tm.padStart(5, "0") + ":00+05:30") / 1000);
        if (!isFinite(ts)) continue;
        const key = flight + "|" + ts;
        if (out.has(key)) continue;                       // international already has it: keep that one
        out.set(key, 1);
        rows.push([flight, ts, /[A-Z0-9]/.test(gate) ? gate : "", String((r && r.terminal) || "")]);   // "-" and "__" mean no gate yet
      }
    } catch (e) { /* this list did not answer: the other one may still work */ }
  }
  return { ok: status.I || status.D, intl: status.I, dom: status.D, rows };
}

// Mumbai airport (CSMIA) departures, free and public. The site is searched one flight number at a time
// (the app gives the flight numbers and dates), so only a few small answers are needed.
// Mumbai gate -> parking bay number (given by Brij). Every Mumbai bay is shown with a V in front (V17, V22 ...).
// A gate that is not in this list is shown as V + the gate number.
const BOM_GATE_TO_BAY = { "77": "10", "76": "11", "75": "12", "74": "13", "73": "14", "72": "15", "71": "16", "70": "17", "70A": "17", "70B": "17", "78": "9", "69": "8", "69B": "8", "65": "6", "86": "5", "87": "4", "68A": "18", "68B": "18", "66": "19", "66A": "19", "48": "21", "52": "23", "53": "22", "51": "24", "50": "25", "49": "26", "47": "27", "44": "28", "43": "29", "42": "30", "41": "31", "67": "7", "67A": "7", "45D": "14", "46": "20" };   // "" = not sure yet, shown as --
const BOM_URL = "https://csmia-mumbai.adaniairports.com/api/sitecore/FlightStatus/Search";
const BOM_SOURCE = "{A2727810-F569-400C-A80A-91967CCC6366}";     // the id of the flight list on that site
const BOM_HEADERS = Object.assign({}, UA, {
  "Content-Type": "application/json",
  "X-Requested-With": "XMLHttpRequest",
  "Referer": "https://csmia-mumbai.adaniairports.com/en/flight-status",
  "Origin": "https://csmia-mumbai.adaniairports.com",
});
const decodeHtml = (t) => String(t).replace(/<[^>]+>/g, "|").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
// Reads the rows of the answer (it is a piece of HTML): time, flight number, terminal, gate.
function parseBomRows(html, day) {
  const out = [];
  for (const blk of String(html || "").split('<div class="flightListRow">').slice(1)) {
    const parts = decodeHtml(blk).split("|").map((x) => x.trim()).filter(Boolean);
    const tm = (parts[0] || "").match(/^(\d{1,2}):(\d{2})$/);
    const fi = parts.indexOf("Flight No");
    const flight = fmtFlight(fi >= 0 ? parts[fi + 1] : "");
    if (!tm || !flight) continue;
    const ti = parts.indexOf("Terminal");
    const gi = parts.indexOf("Gate");
    const gate = gi >= 0 ? String(parts[gi + 1] || "").trim().toUpperCase() : "";
    const ts = Math.round(Date.parse(day + "T" + tm[1].padStart(2, "0") + ":" + tm[2] + ":00+05:30") / 1000);
    if (!isFinite(ts)) continue;
    out.push([flight, ts, /^[A-Z0-9]{1,5}$/.test(gate) && /[0-9]/.test(gate) ? (/^45(?![0-9])/.test(gate) ? "V14" : gate in BOM_GATE_TO_BAY ? (BOM_GATE_TO_BAY[gate] && "V" + BOM_GATE_TO_BAY[gate]) : "V" + gate) : "", ti >= 0 ? String(parts[ti + 1] || "") : ""]);
  }
  return out;
}
// One flight number on one day. The answer is kept for 9 minutes so everyone shares it.
async function bomOne(ctx, flight, day) {
  const cache = caches.default;
  const key = new Request("https://tailtrack-cache/bom/" + flight + "/" + day);
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(BOM_URL, { method: "POST", headers: BOM_HEADERS, signal: AbortSignal.timeout(9000), cf: { cacheTtl: 0 },
        body: JSON.stringify({ Terminal: "", Date: day + "T00:00:00", SearchText: flight, PageNumber: "1", IsLoadMore: false,
          TabName: "D", timeslot: null, DataSourceId: BOM_SOURCE, ServiceType: "Passenger" }) });
      if (!r.ok) throw new Error("status " + r.status);
      const data = await r.json();
      if (!data || typeof data.FlightHtml !== "string") throw new Error("not the flight list");
      const rows = parseBomRows(data.FlightHtml, day).filter((x) => x[0] === flight);
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(rows), { headers: { "cache-control": "public, max-age=540" } })));
      return rows;
    } catch (e) { last = e; if (attempt === 0) await sleep(500); }
  }
  throw last || new Error("failed");
}
// items: "AI2556@2026-12-22,AI2558@2026-12-23" (flight number @ India date of the departure)
async function mumbaiBays(ctx, items) {
  const list = [];
  for (const it of String(items || "").split(",").slice(0, 14)) {
    const m = it.trim().toUpperCase().match(/^([A-Z0-9]{2}\d{1,4}[A-Z]?)@(\d{4}-\d{2}-\d{2})$/);
    if (m) list.push([m[1], m[2]]);
  }
  const rows = []; let ok = 0, failed = 0;
  await Promise.all(list.map(async ([f, d]) => {
    try { rows.push(...await bomOne(ctx, f, d)); ok++; } catch (e) { failed++; }
  }));
  return { ok: list.length === 0 || ok > 0, asked: list.length, answered: ok, failed, rows };
}

// Flightradar24 flight list, made small and simple for the phone.
async function fr24(ctx, by, q) {
  const url = "https://api.flightradar24.com/common/v1/flight/list.json?query=" +
    encodeURIComponent(q.toLowerCase()) + "&fetchBy=" + by + "&page=1&limit=40";
  const { data } = await cachedFetch(ctx, url, 180);
  const rows = (((data || {}).result || {}).response || {}).data || [];
  const fallback = by === "reg" ? fmtReg(q) : "";
  return rows.map((it) => {
    try {
      const ap = it.airport || {}, t = it.time || {}, s = t.scheduled || {}, r = t.real || {}, e = t.estimated || {};
      return {
        flight: fmtFlight(((it.identification || {}).number || {}).default),
        reg: fmtReg((it.aircraft || {}).registration) || fallback,
        model: ((((it.aircraft || {}).model) || {}).code) || "",
        origin: (((ap.origin || {}).code || {}).iata) || "",
        dest: (((ap.destination || {}).code || {}).iata) || "",
        sd: s.departure || 0, sa: s.arrival || 0,
        rd: r.departure || 0, ra: r.arrival || 0,
        ed: e.departure || 0, ea: e.arrival || 0,
        text: (it.status || {}).text || "", live: !!(it.status || {}).live,
      };
    } catch (e) { return null; }
  }).filter(Boolean);
}

// Where the aircraft is now (free ADS-B networks). First network that answers wins.
async function adsb(ctx, reg) {
  const sources = [
    ["adsb.lol", "https://api.adsb.lol/v2/reg/" + encodeURIComponent(reg)],
    ["adsb.fi", "https://opendata.adsb.fi/api/v2/registration/" + encodeURIComponent(reg)],
  ];
  // Extra backup source: FlyItalyADSB (free key, saved in Cloudflare as the secret FLYITALY_KEY).
  // If the key is not set, this source is simply skipped.
  const flyKey = String((ctx.env || {}).FLYITALY_KEY || "");
  if (flyKey) sources.push(["FlyItalyADSB", "https://api.flyitalyadsb.com/v2/reg/" + encodeURIComponent(reg), flyKey]);
  const health = {};
  for (const [name, url, key] of sources) {
    try {
      const { data } = await cachedFetch(ctx, url, 120, key ? { ...UA, "X-Api-Key": key } : UA);
      health[name] = true;
      const ac = (data.ac || data.aircraft || [])[0];
      if (!ac) return { seen: false, source: name, health };
      const alt = ac.alt_baro;
      return {
        seen: true, source: name, health, flight: fmtFlight(String(ac.flight || "").trim()),
        ground: alt === "ground", alt: typeof alt === "number" ? alt : 0, speed: ac.gs || 0,
      };
    } catch (e) { health[name] = false; }
  }
  return { seen: false, source: "", health };
}

// ================= BACKUP when Flightradar24 does not answer =================
// All free. adsb.lol tells which aircraft is flying which flight right now, adsbdb.com gives the route of that flight,
// and the Mumbai and Delhi airport websites give the flight times. Used only when Flightradar24 fails.
const bkDay = (ts) => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);   // India date of a time
const bkTs = (day, hhmm) => {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return 0;
  const t = Date.parse(day + "T" + m[1].padStart(2, "0") + ":" + m[2] + ":00+05:30");
  return isFinite(t) ? Math.round(t / 1000) : 0;
};
const bkNearest = (list, around) => {      // list of [time, ...]: the one closest to `around`, within 14 hours
  let best = null, bd = 14 * 3600 + 1;
  for (const x of list) { const d = Math.abs(x[0] - around); if (x[0] && d < bd) { bd = d; best = x; } }
  return best;
};
const bkNm = (aLat, aLon, bLat, bLon) => {   // distance in nautical miles
  const r = Math.PI / 180;
  const h = Math.sin((bLat - aLat) * r / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin((bLon - aLon) * r / 2) ** 2;
  return 2 * 3440.065 * Math.asin(Math.sqrt(h));
};
// What is this aircraft flying right now? {flight, origin, dest, eta, frac} or null (on the ground, or route unknown)
async function liveInfo(ctx, reg) {
  let ac;
  try {
    const { data } = await cachedFetch(ctx, "https://api.adsb.lol/v2/reg/" + encodeURIComponent(reg), 120);
    ac = (data.ac || data.aircraft || [])[0];
  } catch (e) { return null; }
  if (!ac || ac.alt_baro === "ground") return null;
  const callsign = String(ac.flight || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{3,8}$/.test(callsign)) return null;
  try {
    const { data } = await cachedFetch(ctx, "https://api.adsbdb.com/v0/callsign/" + encodeURIComponent(callsign), 6 * 3600);
    const fr = ((data || {}).response || {}).flightroute;
    if (!fr || typeof fr !== "object") return null;
    const o = fr.origin || {}, d = fr.destination || {};
    if (!o.iata_code || !d.iata_code) return null;
    const info = { flight: fmtFlight(fr.callsign_iata || callsign.replace(/^AIC(?=\d)/, "AI")), origin: o.iata_code, dest: d.iata_code,
                   eta: 0, frac: 0, model: String(ac.t || "") };
    const la = parseFloat(ac.lat), lo = parseFloat(ac.lon), gs = parseFloat(ac.gs);
    const dl = parseFloat(d.latitude), dn = parseFloat(d.longitude), ol = parseFloat(o.latitude), on = parseFloat(o.longitude);
    if ([la, lo, dl, dn].every(isFinite) && gs > 60) {
      const left = bkNm(la, lo, dl, dn);
      info.eta = Math.round(Date.now() / 1000 + (left / gs * 60 + (left > 30 ? 8 : 3)) * 60);   // rough: distance left / speed + approach
      if ([ol, on].every(isFinite)) {
        const total = bkNm(ol, on, dl, dn);
        if (total > 50) info.frac = Math.max(0.02, Math.min(0.98, 1 - left / total));            // how much of the trip is flown
      }
    }
    return info;
  } catch (e) { return null; }
}
// Mumbai airport site: times of one flight. tab "A" = arrival (scheduled + expected), "D" = departure (scheduled).
async function bomTimes(ctx, flight, day, tab) {
  const cache = caches.default;
  const key = new Request("https://tailtrack-cache/bomt/" + tab + "/" + flight + "/" + day);
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  const r = await fetch(BOM_URL, { method: "POST", headers: BOM_HEADERS, signal: AbortSignal.timeout(9000), cf: { cacheTtl: 0 },
    body: JSON.stringify({ Terminal: "", Date: day + "T00:00:00", SearchText: flight, PageNumber: "1", IsLoadMore: false,
      TabName: tab, timeslot: null, DataSourceId: BOM_SOURCE, ServiceType: "Passenger" }) });
  if (!r.ok) throw new Error("status " + r.status);
  const data = await r.json();
  if (!data || typeof data.FlightHtml !== "string") throw new Error("not the flight list");
  const out = [];
  for (const blk of data.FlightHtml.split('<div class="flightListRow">').slice(1)) {
    const parts = decodeHtml(blk).split("|").map((x) => x.trim()).filter(Boolean);
    const fi = parts.indexOf("Flight No");
    if (fi < 0 || fmtFlight(parts[fi + 1]) !== flight) continue;
    const ts = bkTs(day, parts[0]);
    let est = /^\d{1,2}:\d{2}$/.test(parts[1] || "") ? bkTs(day, parts[1]) : 0;
    if (ts && est) { if (est < ts - 43200) est += 86400; else if (est > ts + 43200) est -= 86400; }
    if (ts) out.push([ts, est]);
  }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), { headers: { "cache-control": "public, max-age=300" } })));
  return out;
}
// Delhi airport site: scheduled time of one flight (dir = "arrival" or "departure"), international list first.
async function delhiTime(ctx, flight, dir, around) {
  const rows = [];
  for (const way of ["I", "D"]) {
    try {
      const { data } = await cachedFetch(ctx, DIAL_BASE.replace("/departure?", "/" + dir + "?") + way, 540, DIAL_HEADERS);
      if (!Array.isArray(data)) continue;
      for (const r of data) {
        if (fmtFlight(r && r.FLIGHTNUMBER) !== flight) continue;
        const day = String((r && (r.FLIGHTDATE || r.FDATE)) || "").slice(0, 10);
        const ts = bkTs(day, String((r && r.SCHEDULED_TIME) || "").trim());
        if (ts) rows.push([ts]);
      }
    } catch (e) { /* the other list may still answer */ }
  }
  const p = bkNearest(rows, around);
  return p ? p[0] : 0;
}
// One flight record (same shape as the Flightradar24 one) for an aircraft that is flying now, or null.
async function backupFlight(ctx, reg) {
  const L = await liveInfo(ctx, reg);
  if (!L) return null;
  const now = Math.floor(Date.now() / 1000);
  const eta = L.eta || now + 3600;
  const start = L.frac ? Math.round(now - L.frac / (1 - L.frac) * Math.max(600, eta - now)) : now - 2 * 3600;   // about when it took off
  let sa = 0, ea = 0, sd = 0;
  try {
    if (L.dest === "BOM") { const p = bkNearest(await bomTimes(ctx, L.flight, bkDay(eta), "A"), eta); if (p) { sa = p[0]; ea = p[1]; } }
    else if (L.dest === "DEL") sa = await delhiTime(ctx, L.flight, "arrival", eta);
  } catch (e) { /* keep the rough time */ }
  try {
    if (L.origin === "BOM") { const p = bkNearest(await bomTimes(ctx, L.flight, bkDay(start), "D"), start); if (p) sd = p[0]; }
    else if (L.origin === "DEL") sd = await delhiTime(ctx, L.flight, "departure", start);
  } catch (e) { /* keep the rough time */ }
  const rd = Math.min(now, L.frac ? start : (sd || start));    // it is flying now, so it left in the past
  return { flight: L.flight, reg, origin: L.origin, dest: L.dest, sd: sd || rd, sa: sa || eta, rd, ra: 0, ed: rd, ea: ea || eta,
           text: "Estimated (backup)", live: true, dgate: "", dbag: "", backup: true, model: L.model };
}

// ---------------- live tracker matching ----------------
// Which of our aircraft is at (or near) Mumbai / Delhi right now, flying or on the ground, and which flight is it doing?
// The free live tracker gives the aircraft number and call sign; the airport websites give the time. A match is saved, so it
// stays after the aircraft switches off. Nothing is guessed: an aircraft on the ground counts only if the airport lists that flight.
const TRK_POINTS = { BOM: [19.09, 72.87], DEL: [28.57, 77.10] };
async function trackerFlights(ctx, env, fleet) {
  const cache = caches.default;
  const ck = new Request("https://tracker-cache/match/" + Math.floor(Date.now() / 300000));
  const hit = await cache.match(ck);
  if (hit) return await hit.json();
  const now = Math.floor(Date.now() / 1000);
  let saved = {};
  try { saved = (await getKV(env, "trk", {})) || {}; } catch (e) { saved = {}; }
  const seen = new Map();
  for (const [code, p] of Object.entries(TRK_POINTS)) {
    try {
      const { data } = await cachedFetch(ctx, `https://api.adsb.lol/v2/point/${p[0]}/${p[1]}/250`, 90);
      for (const a of (data.ac || data.aircraft || [])) {
        const reg = fmtReg(a.r || ""), cs = String(a.flight || "").trim().toUpperCase();
        if (!fleet.includes(reg) || seen.has(reg) || !/^[A-Z0-9]{3,8}$/.test(cs)) continue;
        const ground = a.alt_baro === "ground";
        if (ground && bkNm(a.lat, a.lon, p[0], p[1]) > 8) continue;
        seen.set(reg, { a, cs, ground, code });
      }
    } catch (e) { /* the other airport may still answer */ }
  }
  let looked = 0;
  for (const [reg, x] of seen) {
    if (looked >= 8) break;                      // the free plan allows only a limited number of outside requests
    looked++;
    try {
      const { data } = await cachedFetch(ctx, "https://api.adsbdb.com/v0/callsign/" + encodeURIComponent(x.cs), 6 * 3600);
      const fr = ((data || {}).response || {}).flightroute;
      if (!fr || !fr.origin || !fr.destination) continue;
      const o = fr.origin, d = fr.destination;
      const flight = fmtFlight(fr.callsign_iata || x.cs.replace(/^AIC(?=\d)/, "AI"));
      const air = bkNm(+o.latitude, +o.longitude, +d.latitude, +d.longitude) / 450 * 3600 + 1200;   // about how long the trip takes
      let sd = 0, sa = 0, ea = 0;
      const dep = x.ground ? o.iata_code === x.code : TRK_POINTS[o.iata_code] !== undefined;
      const arr = x.ground ? d.iata_code === x.code : TRK_POINTS[d.iata_code] !== undefined;
      if (dep) {
        if (o.iata_code === "BOM") { const p = bkNearest(await bomTimes(ctx, flight, bkDay(now), "D"), now); if (p) sd = p[0]; }
        else if (o.iata_code === "DEL") sd = await delhiTime(ctx, flight, "departure", now);
      }
      if (arr) {
        if (d.iata_code === "BOM") { const p = bkNearest(await bomTimes(ctx, flight, bkDay(now), "A"), now); if (p) { sa = p[0]; ea = p[1]; } }
        else if (d.iata_code === "DEL") sa = await delhiTime(ctx, flight, "arrival", now);
      }
      if (!sd && !sa) continue;                          // the airport does not list this flight: do not invent one
      if (!x.ground) {                                  // flying: arrival time from the distance left
        const gs = parseFloat(x.a.gs), la = parseFloat(x.a.lat), lo = parseFloat(x.a.lon);
        if (!(gs > 60)) continue;
        ea = ea || Math.round(now + (bkNm(la, lo, +d.latitude, +d.longitude) / gs * 60 + 8) * 60);
        sa = sa || ea; sd = sd || Math.round(ea - air);
      } else {                                          // on the ground: only with a time from the airport website
        if (sd && Math.abs(sd - now) < 8 * 3600 && o.iata_code === x.code) sa = sa || Math.round(sd + air);
        else if (sa && Math.abs(sa - now) < 8 * 3600 && d.iata_code === x.code) sd = sd || Math.round(sa - air);
        else continue;
      }
      const key = flight + "|" + bkDay(sd);
      saved[key] = { flight, reg, origin: o.iata_code, dest: d.iata_code, sd, sa, rd: x.ground || sd > now ? 0 : sd, ra: 0, ed: sd, ea: ea || sa,
                     text: "Estimated (backup)", live: !x.ground, dgate: "", dbag: "", backup: true, model: String(x.a.t || ""), t: now, ok: 1 };
    } catch (e) { /* this aircraft is tried again next time */ }
  }
  for (const [k, f] of Object.entries(saved)) if (!f.ok || Math.max(f.sd || 0, f.sa || 0) < now - 24 * 3600) delete saved[k];   // old guessed entries go
  const out = Object.values(saved);
  try { await setKV(env, "trk", saved); } catch (e) { /* shown anyway */ }
  ctx.waitUntil(cache.put(ck, new Response(JSON.stringify(out), { headers: { "cache-control": "public, max-age=300" } })));
  return out;
}

// ---------------- bay numbers saved by the server ----------------
// The 10 minute timer saves the Mumbai and Delhi bays in the database, so a phone has them the moment it opens.
async function saveBays(ctx, env, bomDeps) {            // bomDeps: [[flight, departure time], ...] from Mumbai
  const now = Math.floor(Date.now() / 1000);
  if (now - (Number(await getKV(env, "bays_last", 0)) || 0) < 480) return;
  await setKV(env, "bays_last", now);
  try {
    const d = await delhiBays(ctx);
    if (d.ok && d.rows.length) await setKV(env, "del_bays", { t: now, rows: d.rows });
  } catch (e) { /* keep the saved list */ }
  const old = (await getKV(env, "bom_bays", null)) || { t: 0, rows: [] };
  const known = new Set(old.rows.filter((r) => r[2]).map((r) => r[0] + "|" + bkDay(r[1])));
  const soon = bomDeps.filter(([f, sd]) => f && sd > now - 3600 && sd < now + 30 * 3600)
    .sort((a, b) => (known.has(a[0] + "|" + bkDay(a[1])) - known.has(b[0] + "|" + bkDay(b[1]))) || a[1] - b[1]);
  const ask = [...new Set(soon.map(([f, sd]) => f + "@" + bkDay(sd)))].slice(0, 14);
  if (!ask.length) return;
  const b = await mumbaiBays(ctx, ask.join(","));
  if (!b.ok) return;
  const fresh = b.rows.filter((r) => r[2]);      // an empty answer must not erase a saved gate
  if (!fresh.length) return;
  const got = new Set(fresh.map((r) => r[0] + "|" + bkDay(r[1])));
  const rows = old.rows.filter((r) => r[1] > now - 12 * 3600 && !got.has(r[0] + "|" + bkDay(r[1]))).concat(fresh);
  await setKV(env, "bom_bays", { t: now, rows });
}

// ---------------- database (free D1) ----------------
async function db(env) {
  if (!env.DB) throw new Error("Database not connected. Add a D1 binding called DB in Cloudflare.");
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS online (sid TEXT PRIMARY KEY, seen INTEGER, city TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS visits (day TEXT, sid TEXT, city TEXT, PRIMARY KEY (day, sid))"),
  ]);
  return env.DB;
}
async function getKV(env, k, dflt) {
  const d = await db(env);
  const row = await d.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  return row ? JSON.parse(row.v) : dflt;
}
async function setKV(env, k, v) {
  const d = await db(env);
  await d.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(v)).run();
}
function passwordOk(env, pw) {
  const real = String(env.ADMIN_PASSWORD || "");
  return real.length > 0 && String(pw || "") === real;
}
function todayIST() {
  return new Date(Date.now() + 19800000).toISOString().slice(0, 10);
}

// Only changes noticed after midnight of the flight's day count. Early flights (before 7 AM) also count from 9 PM the day before.
function changeCounts(t, at) {
  const day = Math.floor((t + 19800) / 86400) * 86400 - 19800;          // midnight (India) of the flight's day
  return at >= day || (t - day < 7 * 3600 && at >= day - 3 * 3600);
}
// ================= AIR INDIA IFE TALK: tweets saved by the team from their link =================
// Free: X's public embed tool (publish.x.com) gives the text of ONE tweet from its link. Nothing is searched or guessed:
// flight and aircraft are shown only when the tweet names the flight (or the tail) and Flightradar24 knows that flight.
const IFE_CRIT = 12 * 3600, IFE_KEEP = 40, IFE_PER_DAY = 30;
const IFE_PARTS = [
  [/\b(screens?|monitors?|display|tv)\b/i, "Screen", 1], [/\b(ife|entertainment|movies?)\b/i, "IFE system", 1],
  [/\b(headphones?|earphones?|headsets?|audio|sound)\b/i, "Headphone / sound", 0], [/\bcall (button|bell|light)s?\b/i, "Call light", 0],
  [/\breading (light|lamp)s?\b/i, "Reading light", 0], [/\b(usb|charging|charger|charge|power (socket|outlet|point))\b/i, "USB / charging", 0],
  [/\b(remote|handset)\b/i, "Remote", 0], [/\bwi-?fi\b/i, "Wifi", 0],
];
const IFE_FAULTS = [
  [/\bblank\b|\bblack(ed)?( out)? screen|screen[^.]{0,20}\bblack\b/i, "blank"], [/\b(broken|damaged|cracked)\b/i, "broken"],
  [/\b(frozen|stuck|hang(s|ing)?|hung|reboot\w*|restart\w*)\b/i, "stuck"],
  [/not? (\w+ )?work|n't work|stopped working|non[- ]?(functional|working)|(isn't|aren't|wasn't|not) (functional|functioning|charging|responding)|\b(dead|faulty|defunct|defective|out of order|inoperative|unserviceable|kharab|(no|none|nothing) [^.]{0,60}(work|working|works|worked))\b/i, "not working"],
];
function ifeRead(text) {                    // what the tweet itself says
  const t = String(text).replace(/[\u2018\u2019]/g, "'");
  const notFlight = (n) => /^(19|20)\d\d$|^(3[0-9]0|31[89]|321|350|380|7[0-9]7)$/.test(n);     // years and aircraft types
  let m = t.match(/\bAI[\s-]?0*(\d{2,4})\b/) || t.match(/\bai-?0*(\d{2,4})\b/i), no = m ? m[1] : "";
  if (!no) { m = t.match(/\b(?:air ?india|flight)(?: flight)?(?: no\.?| number)?[\s:#-]*0*(\d{2,4})\b/i); if (m && !notFlight(m[1])) no = m[1]; }
  const r = t.match(/\bVT[\s-]?([A-Z]{3})\b/);
  const parts = IFE_PARTS.filter((p) => p[0].test(t)), fault = (IFE_FAULTS.find((f) => f[0].test(t)) || [])[1] || "";
  const many = /\b(all|most|many|multiple|several|entire|whole|none|no)\b[^.]{0,25}\b(screens|seats|rows?|cabin|monitors|aircraft|plane)\b/i.test(t);
  return {
    flight: no ? "AI" + no : "", reg: r ? "VT-" + r[1] : "",
    defect: parts.length ? parts.slice(0, 2).map((p) => p[1]).join(" + ") + " " + (fault || "complaint") + (many ? ", many seats" : "") : "Seat complaint",
    crit: !!fault && parts.some((p) => p[2]),
    past: /\b(yesterday|last (week|night|month|year)|days ago|weeks ago)\b/i.test(t),
    ours: /air ?india/i.test(t) || !!no || !!r, part: parts.length > 0,
  };
}
async function ifeAdd(ctx, env, link) {
  const m = String(link || "").match(/(?:^|\/\/|\.|\s)(?:x|twitter)\.com\/(\w{1,20})(?:\/web)?\/status\/(\d{5,20})/i);
  if (!m) return { ok: false, error: "Paste the link of one tweet (Share, then Copy link)" };
  const id = m[2], now = Math.floor(Date.now() / 1000), list = await getKV(env, "ife_talk", []);
  if (list.some((x) => x.id === id)) return { ok: false, error: "This tweet is already saved" };
  if (list.filter((x) => now - x.at < 86400).length >= IFE_PER_DAY) return { ok: false, error: "Enough tweets for today" };
  let j = null;
  try {
    const r = await fetch("https://publish.x.com/oembed?omit_script=1&dnt=1&url=" + encodeURIComponent(`https://x.com/${m[1]}/status/${id}`));
    if (r.ok) j = await r.json();
  } catch (e) { j = null; }
  if (!j || !j.html) return { ok: false, error: "X did not give this tweet. It may be private or deleted" };
  const text = ((String(j.html).match(/<p[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "").replace(/<br\s*\/?>/g, " ").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/(https?:\/\/t\.co|pic\.(twitter|x)\.com)\/\S+/g, "").replace(/\s+/g, " ").trim();
  const a = ifeRead(text);
  if (!a.ours && !a.part) return { ok: false, error: "This tweet does not talk about Air India or IFE" };
  const n = Number(BigInt(id) >> 22n), t = n > 1e9 ? Math.floor((n + 1288834974657) / 1000) : now;      // the tweet number holds its exact time
  let { flight, reg } = a, sector = "";
  if (flight || reg) {
    try {
      const rows = (await fr24(ctx, flight ? "flight" : "reg", flight || reg)).filter((f) => f.sd && f.origin && f.dest);
      const near = a.past ? null : rows.filter((f) => f.sd <= t + 2 * 3600 && f.sd >= t - 30 * 3600).sort((x, y) => y.sd - x.sd)[0];
      if (near) { flight = flight || near.flight; reg = reg || near.reg; }
      const s = near || (flight ? rows.find((f) => f.flight === flight) : null);
      if (s) sector = `${s.origin} to ${s.dest}`;
    } catch (e) { /* the headline shows what the tweet says */ }
  }
  const head = [reg || (flight ? "Aircraft not known" : ""), flight || "Flight not mentioned", sector, a.defect].filter(Boolean).join(" · ");
  const item = { id, url: `https://x.com/${m[1]}/status/${id}`, by: String(j.author_name || "").slice(0, 50), text: text.slice(0, 280), t, at: now, head, crit: a.crit };
  await setKV(env, "ife_talk", [item].concat(list).slice(0, IFE_KEEP));
  return { ok: true, item };
}
async function ifeList(env) {               // critical ones stay on top for 12 hours, then newest tweet first
  const now = Math.floor(Date.now() / 1000), top = (x) => (x.crit && now - x.at < IFE_CRIT ? 1 : 0);
  return (await getKV(env, "ife_talk", [])).map((x) => Object.assign({}, x, { top: top(x) })).sort((x, y) => y.top - x.top || y.t - x.t);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const q = url.searchParams;
  try {
    if (request.method === "OPTIONS") return json({});

    // ----- flight data -----
    if (path === "fr24") {
      const by = q.get("by") === "flight" ? "flight" : "reg";
      const v = (q.get("q") || "").trim();
      if (!v) return json({ error: "missing q" }, 400);
      try { return json({ ok: true, flights: await fr24(context, by, v) }, 200, 60); }
      catch (e) {
        if (by === "reg") {            // Flightradar24 did not answer: use the free backup sources
          try { const b = await backupFlight(context, fmtReg(v)); return json({ ok: true, backup: true, flights: b ? [b] : [] }, 200, 60); }
          catch (e2) { /* fall through */ }
        }
        return json({ ok: false, flights: [], error: String(e.message || e) }, 200);
      }
    }
    if (path === "bays") {             // the saved Mumbai and Delhi bays: instant
      return json({ ok: true, bom: await getKV(env, "bom_bays", null), del: await getKV(env, "del_bays", null) }, 200, 0);
    }
    if (path === "warm") {             // called by the 10 minute timer: gets one airport's list and bays ready
      const code = q.get("code") === "DEL" ? "DEL" : "BOM";
      const u = new URL(`/api/airport?code=${code}&from=-12&to=36&fresh=1`, url);
      let j = null;
      try { j = await (await onRequest({ request: new Request(u), env, waitUntil: (p) => context.waitUntil(p) })).json(); } catch (e) { j = null; }
      const deps = code === "BOM" && j ? (j.dep || []).filter((f) => f.origin === "BOM").map((f) => [f.flight, f.sd]) : [];
      try { await saveBays(context, env, deps); } catch (e) { /* next run */ }
      return json({ ok: !!(j && j.ok) });
    }
    if (path === "airport") {         // every arrival and departure at one airport, one call for all aircraft
      const code = (q.get("code") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
      const from = Math.max(-24, Math.min(0, Number(q.get("from") || -12)));
      const to = Math.max(6, Math.min(52, Number(q.get("to") || 26)));
      if (code.length !== 3) return json({ error: "bad code" }, 400);
      if (q.get("fresh") !== "1" && to <= 36) {      // the timer keeps a list ready: give it at once
        const ready = await getKV(env, "ap_" + code, null).catch(() => null);
        if (ready && Date.now() / 1000 - ready.t < 660 && (ready.arr.length || ready.dep.length)) return json({ ok: true, code, arr: ready.arr, dep: ready.dep });
      }
      const bucket = Math.floor(Date.now() / 540000);           // same answer for everyone for 9 minutes (the app updates every 10)
      const key = new Request(`https://widebody-cache/airport/${code}/${from}/${to}/${bucket}`);
      const hit = await caches.default.match(key);
      if (hit) return new Response(hit.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      const now = Math.floor(Date.now() / 1000);
      const out = { ok: true, code, arr: [], dep: [], pagesOk: 0, pagesFail: 0 };
      const modeFail = { arrivals: 0, departures: 0 };
      // Flightradar24 refusing? Then stop asking for 15 minutes. Asking again and again keeps the block going and uses up the
      // about 50 outside requests one call may make, so that the backup below could not run any more.
      let blockUntil = 0, inRow = 0;
      try { blockUntil = Number(await getKV(env, "fr_block", 0)) || 0; } catch (e) { blockUntil = 0; }
      let blocked = now < blockUntil;
      for (const mode of ["arrivals", "departures"]) {
        if (blocked) { modeFail[mode]++; continue; }
        const start = now + from * 3600, end = now + to * 3600;
        for (let page = 1; page <= 14; page++) {
          const url = "https://api.flightradar24.com/common/v1/airport.json?code=" + code.toLowerCase() +
            "&plugin[]=schedule&plugin-setting[schedule][mode]=" + mode +
            "&plugin-setting[schedule][timestamp]=" + start + "&page=" + page + "&limit=100";
          let data;
          try {
            const r = await fetch(url, { headers: UA });
            if (!r.ok) throw new Error("status " + r.status);
            data = await r.json();
            out.pagesOk++;
            inRow = 0;
          } catch (e) {
            out.pagesFail++; modeFail[mode]++;
            if (++inRow >= 2) {                     // twice in a row: stop, and leave it alone for a while
              blocked = true;
              context.waitUntil(setKV(env, "fr_block", now + 900).catch(() => {}));
              break;
            }
            await sleep(500); continue;
          }
          const sch = ((((data.result || {}).response || {}).airport || {}).pluginData || {}).schedule || {};
          const block = sch[mode] || {};
          const rows = block.data || [];
          let last = 0;
          for (const row of rows) {
            const f = row.flight || {};
            const ac = f.aircraft || {}, t = f.time || {}, sc = t.scheduled || {}, re = t.real || {}, es = t.estimated || {};
            const reg = fmtReg(ac.registration || "");
            last = Math.max(last, mode === "arrivals" ? (sc.arrival || 0) : (sc.departure || 0));
            if (!reg.startsWith("VT-")) continue;
            const other = (((f.airport || {})[mode === "arrivals" ? "origin" : "destination"] || {}).code || {}).iata || "";
            const item = {
              flight: fmtFlight(((f.identification || {}).number || {}).default), reg,
              model: ((ac.model || {}).code) || "",
              origin: mode === "arrivals" ? other : code, dest: mode === "arrivals" ? code : other,
              sd: sc.departure || 0, sa: sc.arrival || 0, rd: re.departure || 0, ra: re.arrival || 0,
              ed: es.departure || 0, ea: es.arrival || 0,
              text: (f.status || {}).text || "", live: !!(f.status || {}).live, ft: now,      // ft: when Flightradar24 gave these times
            };
            (mode === "arrivals" ? out.arr : out.dep).push(item);
          }
          const pg = block.page || {};
          if (!rows.length || last > end || (pg.total && page >= pg.total)) break;
          await sleep(120);
        }
      }
      // The last good list of this airport is kept in the database. If some pages did not come (Flightradar24 refuses now and then),
      // the flights we already knew are kept, so a list never goes half empty.
      const apKey = "ap_" + code;
      let saved = null;
      try { saved = await getKV(env, apKey, null); } catch (e) { saved = null; }
      const keep = (f) => Math.max(f.sd || 0, f.sa || 0) > now - 24 * 3600;
      const fill = (list, old) => {
        const have = new Set(list.map((f) => f.flight + "|" + (f.sd || f.sa)));
        for (const f of old || []) if (keep(f) && !have.has(f.flight + "|" + (f.sd || f.sa))) list.push(f);
        list.sort((x, y) => (x.sd || x.sa) - (y.sd || y.sa));
      };
      if (saved) {
        if (modeFail.arrivals) { fill(out.arr, saved.arr); out.partial = true; }
        if (modeFail.departures) { fill(out.dep, saved.dep); out.partial = true; }
      }
      out.ok = out.pagesOk > 0;
      if (out.ok) {
        const bothOk = !modeFail.arrivals && !modeFail.departures;
        if (bothOk || saved) context.waitUntil(setKV(env, apKey, { arr: out.arr, dep: out.dep, t: now }).catch(() => {}));
      } else if (saved) {                           // nothing came: show the last good list, then add what the backup sees flying
        out.arr = (saved.arr || []).filter(keep); out.dep = (saved.dep || []).filter(keep); out.stale = true;
      }
      if (!out.ok && AIRPORTS[code]) {              // Flightradar24 did not answer: use the free backup sources
        try {
          const [lat, lon] = AIRPORTS[code];
          const { data } = await cachedFetch(context, `https://api.adsb.lol/v2/point/${lat}/${lon}/250`, 90);
          let fleet = DEFAULT_REGS;                    // only our own aircraft (the list saved in Settings)
          try { const st = await getKV(env, "settings", null); if (st && Array.isArray(st.regs)) fleet = st.regs; } catch (e) { /* default list */ }
          const regs = [...new Set((data.ac || data.aircraft || []).filter((a) => fleet.includes(fmtReg(a.r || "")) && a.alt_baro !== "ground")
            .map((a) => fmtReg(a.r)))].slice(0, 8);
          const found = await Promise.all(regs.map((r) => backupFlight(context, r).catch(() => null)));
          const put = (list, f) => { const i = list.findIndex((x) => x.flight === f.flight && x.reg === f.reg && Math.abs((x.sd || x.sa) - (f.sd || f.sa)) < 6 * 3600); if (i >= 0) list[i] = keepFr(list[i], f); else list.push(f); };
          for (const f of found) {
            if (!f) continue;
            if (f.dest === code) put(out.arr, f);
            if (f.origin === code) put(out.dep, f);
          }
          out.ok = true; out.backup = true;
        } catch (e) { /* stays failed */ }
      }
      try {                        // aircraft seen by the live tracker (only when our own list is not complete)
        if ((code === "BOM" || code === "DEL") && (!out.ok || out.partial || out.backup || out.stale)) {
          let fleet = DEFAULT_REGS;
          try { const st = await getKV(env, "settings", null); if (st && Array.isArray(st.regs)) fleet = st.regs; } catch (e) { /* default list */ }
          for (const f of await trackerFlights(context, env, fleet)) {
            for (const [list, mine] of [[out.arr, f.dest === code], [out.dep, f.origin === code]]) {
              if (!mine) continue;
              const i = list.findIndex((x) => x.flight === f.flight && Math.abs((x.sd || x.sa) - f.sd) < 6 * 3600);
              if (i < 0) list.push(f); else if (list[i].reg !== f.reg) list[i] = keepFr(list[i], f);      // a different aircraft: aircraft change
              if (!out.ok) { out.ok = true; out.backup = true; }
            }
          }
        }
      } catch (e) { /* show what we have */ }
      // Our other app, Tailtrack, already keeps a saved answer for its aircraft. Read it (no extra question to Flightradar24
      // from here) and add those flights, so they show here too.
      try {
        const { data } = await cachedFetch(context, "https://tailtrack.pages.dev/api/snapshot", 300);
        let fleet = DEFAULT_REGS;
        try { const st = await getKV(env, "settings", null); if (st && Array.isArray(st.regs)) fleet = st.regs; } catch (e) { /* default list */ }
        const fresh = out.ok && !out.partial && !out.backup && !out.stale;       // our own list is complete: only add what it lacks
        const lo = now + from * 3600, hi = now + to * 3600;
        let added = 0;
        for (const [reg, row] of Object.entries((data && data.regs) || {})) {
          if (!fleet.includes(reg)) continue;
          for (const f of row.flights || []) {
            for (const [list, mine, at] of [[out.arr, f.dest === code, f.sa], [out.dep, f.origin === code, f.sd]]) {
              if (!mine || !f.flight || !at || at < lo || at > hi) continue;
              const i = list.findIndex((x) => x.flight === f.flight && Math.abs((x.sd || x.sa) - (f.sd || f.sa)) < 6 * 3600);
              if (i < 0) { list.push(f); added++; } else if (!fresh) { list[i] = keepFr(list[i], f); added++; }
            }
          }
        }
        if (added && !out.ok) { out.ok = true; out.backup = true; }
        out.shared = added;
      } catch (e) { /* Tailtrack not reachable: show what we have */ }
      const body = JSON.stringify(out);
      if (out.ok && !out.partial && !out.backup) context.waitUntil(caches.default.put(key, new Response(body, { headers: { "cache-control": "public, max-age=540" } })));
      return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (path === "fr24batch") {        // up to 10 registrations or flights in one call
      const by = q.get("by") === "flight" ? "flight" : "reg";
      const list = (q.get("q") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 10);
      const results = {};
      for (const v of list) {          // one at a time with a short gap, so Flightradar24 does not refuse
        try { results[v] = { ok: true, flights: await fr24(context, by, v) }; }
        catch (e) { results[v] = { ok: false, flights: [] }; }
        await sleep(150);
      }
      return json({ results }, 200, 60);
    }
    if (path === "near") {             // all aircraft near our airports, in one call
      const codes = (q.get("stations") || "").toUpperCase().split(",").filter((c) => AIRPORTS[c]).slice(0, 8);
      const ac = {}, health = {};
      await Promise.all(codes.map(async (c) => {
        const [lat, lon] = AIRPORTS[c];
        const sources = [["adsb.lol", `https://api.adsb.lol/v2/point/${lat}/${lon}/250`],
                         ["adsb.fi", `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/250`]];
        for (const [name, url] of sources) {
          try {
            const { data } = await cachedFetch(context, url, 90);
            health[name] = true;
            for (const a of (data.ac || data.aircraft || [])) {
              const reg = fmtReg(a.r || "");
              if (!reg.startsWith("VT-")) continue;
              const alt = a.alt_baro;
              ac[reg] = { seen: true, source: name, ground: alt === "ground", alt: typeof alt === "number" ? alt : 0,
                          speed: a.gs || 0, flight: fmtFlight(String(a.flight || "").trim()) };
            }
            break;
          } catch (e) { if (health[name] !== true) health[name] = false; }
        }
      }));
      return json({ ac, health }, 200, 60);
    }
    if (path === "bay") {              // Delhi gate (bay) list from the Delhi airport website
      try { const b = await delhiBays(context); return json({ ok: b.ok, intl: b.intl, dom: b.dom, rows: b.rows }, 200, 120); }
      catch (e) { return json({ ok: false, rows: [], error: String(e.message || e) }, 200); }
    }
    if (path === "baybom") {           // Mumbai bay list (from the Mumbai airport website), only for the flights the app asks about
      try { const b = await mumbaiBays(context, q.get("f")); return json({ ok: b.ok, asked: b.asked, answered: b.answered, rows: b.rows }, 200, 120); }
      catch (e) { return json({ ok: false, rows: [], error: String(e.message || e) }, 200); }
    }
    if (path === "adsb") {
      const reg = fmtReg(q.get("reg"));
      return json(await adsb(context, reg), 200, 60);
    }
    if (path === "search") {           // suggestions for stations and aircraft
      const v = (q.get("q") || "").trim();
      if (v.length < 2) return json({ results: [] });
      try {
        const { data } = await cachedFetch(context,
          "https://www.flightradar24.com/v1/search/web/find?limit=12&query=" + encodeURIComponent(v), 86400);
        const out = (data.results || []).map((r) => ({
          type: r.type, id: r.id, label: r.label, detail: (r.detail || {}).operator || (r.detail || {}).equip || "",
          iata: (r.detail || {}).iata || r.id,
        }));
        return json({ results: out }, 200, 3600);
      } catch (e) { return json({ results: [] }); }
    }

    // ----- aircraft changes, found by the server every 10 minutes (the Tailtrack timer calls changes/run) -----
    if (path === "changes") {          // an opened phone also starts a check, in case the timer did not
      context.waitUntil(onRequest({ request: new Request(new URL("/api/changes/run", url)), env, waitUntil: (p) => context.waitUntil(p) }).catch(() => {}));
      return json({ changes: Object.values(await getKV(env, "chg_list", {})) });
    }
    if (path === "changes/run") {
      const now = Math.floor(Date.now() / 1000);
      if (now - (Number(await getKV(env, "chg_last", 0)) || 0) < 300) return json({ skipped: true });
      await setKV(env, "chg_last", now);
      const st = await getKV(env, "settings", null) || { stations: DEFAULT_STATIONS, regs: DEFAULT_REGS };
      const owners = await getKV(env, "chg_owner", {}), list = await getKV(env, "chg_list", {});
      const latest = {};
      for (const s of st.stations.filter((x) => x.code === "BOM" || x.code === "DEL")) {
        const u = new URL(`/api/airport?code=${s.code}&from=-12&to=36`, url);
        let j = null;
        try { j = await (await onRequest({ request: new Request(u), env, waitUntil: (p) => context.waitUntil(p) })).json(); } catch (e) { continue; }
        if (!j.ok || j.backup || j.stale) continue;                 // only trust a real list
        for (const f of j.arr.concat(j.dep)) {
          if (!f.flight || !f.sd || !st.regs.includes(f.reg) || f.sd < now - 12 * 3600 || f.sd > now + 36 * 3600) continue;
          latest[`${f.flight}|${f.sd}`] = f;
        }
      }
      for (const [k, f] of Object.entries(latest)) {
        const was = owners[k];
        if (was && was.reg !== f.reg && (list[k] || changeCounts(f.sd, now))) {
          const prev = list[k], old = prev ? prev.old : was.reg;
          if (old === f.reg) delete list[k];
          else list[k] = { flight: f.flight, origin: f.origin, dest: f.dest, sd: f.sd, sa: f.sa || 0, old, neu: f.reg, at: now };
        }
        owners[k] = { reg: f.reg, sd: f.sd };
      }
      for (const k of Object.keys(owners)) if (owners[k].sd < now - 36 * 3600) delete owners[k];
      for (const k of Object.keys(list)) if (list[k].sd < now - 36 * 3600) delete list[k];
      await setKV(env, "chg_owner", owners);
      await setKV(env, "chg_list", list);
      return json({ ok: true, flights: Object.keys(latest).length, changes: Object.keys(list).length });
    }

    // ----- Air India IFE talk: tweets saved from their link -----
    if (path === "ifetalk") {
      if (request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        if (b.del) {
          if (!passwordOk(env, b.password)) return json({ ok: false, error: "Wrong password" }, 403);
          await setKV(env, "ife_talk", (await getKV(env, "ife_talk", [])).filter((x) => x.id !== String(b.del)));
        } else {
          const r = await ifeAdd(context, env, b.link);
          if (!r.ok) return json(r);
        }
      }
      return json({ ok: true, list: await ifeList(env) });
    }

    // ----- password check -----
    if (path === "check" && request.method === "POST") {
      const body = await request.json();
      return json({ ok: passwordOk(env, body.password) });
    }

    // ----- shared settings: stations and aircraft (same for everyone) -----
    if (path === "settings") {
      if (request.method === "POST") {
        const body = await request.json();
        if (!passwordOk(env, body.password)) return json({ ok: false, error: "Wrong password" }, 403);
        const cur = await getKV(env, "settings", { stations: DEFAULT_STATIONS, regs: DEFAULT_REGS });
        if (Array.isArray(body.stations)) {
          cur.stations = body.stations.filter((s) => /^[A-Z]{3}$/.test(s.code))
            .map((s) => ({ code: s.code, name: String(s.name || s.code).slice(0, 30) })).slice(0, 10);
        }
        if (Array.isArray(body.regs)) cur.regs = [...new Set(body.regs.map(fmtReg).filter(Boolean))].slice(0, 150);
        await setKV(env, "settings", cur);
        return json({ ok: true, settings: cur });
      }
      let s;
      try { s = await getKV(env, "settings", null); } catch (e) { s = null; }
      return json(s || { stations: DEFAULT_STATIONS, regs: DEFAULT_REGS });
    }

    // ----- team voice message (one per station, up to 3 per day) -----
    if (path === "voice" && request.method === "GET") {
      const st = (q.get("station") || "").toUpperCase();
      const m = await getKV(env, "voice:" + st, null);
      if (!m) return json({ none: true });
      if (q.get("audio") === "1") {
        const bin = Uint8Array.from(atob(m.b64), (c) => c.charCodeAt(0));
        return new Response(bin, { headers: { "content-type": "audio/wav", "cache-control": "public, max-age=86400" } });
      }
      const cnt = await getKV(env, "voicecount:" + st, { date: "", n: 0 });
      return json({ id: m.id, secs: m.secs, at: m.at, used: cnt.date === todayIST() ? cnt.n : 0, perDay: MSG_PER_DAY });
    }
    if (path === "voice" && request.method === "POST") {
      const body = await request.json();
      if (!passwordOk(env, body.password)) return json({ ok: false, error: "Wrong password" }, 403);
      const st = String(body.station || "").toUpperCase();
      if (body.delete) {
        await (await db(env)).prepare("DELETE FROM kv WHERE k = ?").bind("voice:" + st).run();
        return json({ ok: true });
      }
      const cnt = await getKV(env, "voicecount:" + st, { date: "", n: 0 });
      const used = cnt.date === todayIST() ? cnt.n : 0;
      if (used >= MSG_PER_DAY) return json({ ok: false, error: `All ${MSG_PER_DAY} messages for today are used.` }, 429);
      if (!body.b64 || body.b64.length > 900000) return json({ ok: false, error: "Recording too big" }, 400);
      const id = crypto.randomUUID().slice(0, 10);
      const at = new Date(Date.now() + 19800000).toISOString().slice(11, 16);
      await setKV(env, "voice:" + st, { id, b64: body.b64, secs: Number(body.secs) || 10, at });
      await setKV(env, "voicecount:" + st, { date: todayIST(), n: used + 1 });
      return json({ ok: true, id });
    }

    // ----- who is online (phones say hello every 2 minutes) and how many used the app today -----
    if (path === "online") {
      const d = await db(env);
      const now = Math.floor(Date.now() / 1000);
      const today = new Date((now + 19800) * 1000).toISOString().slice(0, 10);   // date in India time, resets at midnight
      if (request.method === "POST") {
        const body = await request.json();
        const sid = String(body.sid || "").slice(0, 40);
        const city = String(body.city || "").slice(0, 60);
        if (sid) {
          await d.batch([
            d.prepare("INSERT INTO online (sid, seen, city) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET seen = excluded.seen, city = excluded.city")
              .bind(sid, now, city),
            // one row per phone per day, so opening the app many times still counts as one person
            d.prepare("INSERT INTO visits (day, sid, city) VALUES (?, ?, ?) ON CONFLICT(day, sid) DO UPDATE SET city = CASE WHEN excluded.city <> '' THEN excluded.city ELSE visits.city END")
              .bind(today, sid, city),
          ]);
        }
        if (Math.random() < 0.1) {
          await d.prepare("DELETE FROM online WHERE seen < ?").bind(now - 3600).run();
          await d.prepare("DELETE FROM visits WHERE day < ?").bind(new Date((now + 19800 - 7 * 86400) * 1000).toISOString().slice(0, 10)).run();
        }
      }
      const rows = await d.prepare("SELECT sid, seen, city FROM online WHERE seen > ? ORDER BY seen DESC LIMIT 50")
        .bind(now - 360).all();
      const used = await d.prepare("SELECT city, COUNT(*) AS n FROM visits WHERE day = ? GROUP BY city ORDER BY n DESC").bind(today).all();
      const todayCount = used.results.reduce((t, r) => t + r.n, 0);
      return json({ count: rows.results.length, today: todayCount,
        todayCities: used.results.map((r) => ({ city: r.city, n: r.n })),
        people: rows.results.map((r) => ({ sid: r.sid, mins: Math.floor((now - r.seen) / 60), city: r.city })) });
    }

    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ ok: false, error: String(e.message || e) }, 500);
  }
}
