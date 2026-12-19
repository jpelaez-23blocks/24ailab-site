// Signals waiting lists (FM Signals, Flap Signals) (POST /api/waitlist and the key-protected admin views).
// Runs inside the 2xAI Lab site Worker; static files still match first. Stores only: email, product, created_at, country
// (request.cf.country). No IP address is stored: the per-IP limit lives in memory and is dropped when the object sleeps.
// Emails never go into URLs, logs or analytics.
import { DurableObject } from "cloudflare:workers";

const PRODUCTS = { fm_signals: "/products/fm-signals/thanks/", flap_signals: "/products/signal-boards/thanks/" };   // allowed products -> their no-JS thank-you page
const MAX_EMAIL = 254, MAX_BODY = 4096;
const RATE_MAX = 5, RATE_WINDOW_MS = 10 * 60 * 1000;           // 5 sign-up attempts per 10 minutes per network
const ORIGINS = new Set(["https://24ailab.com", "https://www.24ailab.com"]);
// SHA-256 (hex) of the admin key. The key itself is not in the code; it lives in the owner's admin file.
const ADMIN_KEY_SHA256 = "77e9521730ac83c90ddbe7dbd6be6f234b6426199677118e5bc8ac7ea46edaed";

const HEAD = { "cache-control": "no-store", "x-robots-tag": "noindex" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...HEAD, ...extra } });
const page = (status, title, msg) => new Response("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>" + title + " · 2xAI Lab</title></head>" +
  "<body style=\"margin:0;font:16px/1.6 'Outfit',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1d2a3a;background:#f4f7fa;display:grid;place-items:center;min-height:100vh;padding:24px\"><main style=\"max-width:460px;text-align:center\"><h1 style=\"font-size:24px;margin:0 0 8px\">" + title + "</h1><p style=\"color:#64748b\">" + msg + "</p><p><a href=\"/products/fm-signals/#waitlist\" style=\"color:#1a6fd6;font-weight:600;text-decoration:none\">&larr; Back to FM Signals</a></p></main></body></html>",
  { status, headers: { "content-type": "text/html; charset=utf-8", ...HEAD } });

// Rate limits key on the IPv4 address, or the /64 network for IPv6.
function netKey(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::"); const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map(x => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}
async function sha256hex(s) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join(""); }
function same(a, b) { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
async function isAdmin(request, url) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  const key = m ? m[1] : (url.searchParams.get("key") || "");
  if (!key || key.length > 200) return false;
  return same(await sha256hex(key), ADMIN_KEY_SHA256);
}
// trim, lowercase, one "@", sane lengths, no spaces or control characters
function cleanEmail(v) {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  if (e.length < 6 || e.length > MAX_EMAIL || /[\s\u0000-\u001f<>(),;:"\\\[\]]/.test(e)) return null;
  const at = e.indexOf("@"); if (at < 1 || at !== e.lastIndexOf("@") || at > 64) return null;
  const domain = e.slice(at + 1);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) && !/[^\x00-\x7f]/.test(domain)) return null;
  if (!/\.[^.]{2,}$/.test(domain) || domain.includes("..")) return null;
  return e;
}
async function readBody(request) {
  const len = +request.headers.get("content-length") || 0; if (len > MAX_BODY) return null;
  const text = await request.text(); if (text.length > MAX_BODY) return null;
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.includes("application/json")) { try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; } }
  if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
    try { const f = type.includes("multipart/form-data") ? await new Response(text, { headers: request.headers }).formData() : new URLSearchParams(text);
      return { email: f.get("email"), product: f.get("product"), hp: f.get("hp") }; } catch { return null; }
  }
  return null;
}
const csvCell = v => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

export async function handleWaitlist(request, env, url) {
  const store = () => env.WAITLIST.get(env.WAITLIST.idFromName("global"));
  const path = url.pathname.replace(/\/+$/, "");
  const accept = request.headers.get("accept") || "", ctype = request.headers.get("content-type") || "";
  const wantsJson = ctype.toLowerCase().includes("application/json") || accept.includes("application/json");

  // ---- admin: GET /api/waitlist/export, GET /api/waitlist/count, POST /api/waitlist/delete  (all need the key)
  if (path === "/api/waitlist/export" || path === "/api/waitlist/count" || path === "/api/waitlist/delete") {
    if (!(await isAdmin(request, url))) return json({ ok: false, error: "forbidden" }, 403);
    if (path === "/api/waitlist/count" && request.method === "GET") return json({ ok: true, ...(await store().count()) });
    if (path === "/api/waitlist/export" && request.method === "GET") {
      const rows = await store().rows();
      const csv = ["email,product,created_at,country", ...rows.map(r => [r.email, r.product, r.created_at, r.country].map(csvCell).join(","))].join("\r\n") + "\r\n";
      return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"fm-signals-waitlist.csv\"", ...HEAD } });
    }
    if (path === "/api/waitlist/delete" && request.method === "POST") {
      const body = await readBody(request); const email = cleanEmail(body && body.email);
      if (!email) return json({ ok: false, error: "invalid_email" }, 400);
      return json({ ok: true, deleted: await store().remove(email) });
    }
    return json({ ok: false, error: "method_not_allowed" }, 405, { allow: path === "/api/waitlist/delete" ? "POST" : "GET" });
  }

  if (path !== "/api/waitlist") return json({ ok: false, error: "not_found" }, 404);
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed", message: "POST an email." }, 405, { allow: "POST" });
  const origin = request.headers.get("origin");
  if (origin && !ORIGINS.has(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return json({ ok: false, error: "forbidden" }, 403);

  const fail = (status, error, message, extra) => wantsJson ? json({ ok: false, error, message }, status, extra) : page(status, status === 429 ? "Too many tries" : "That didn't work", message);
  const body = await readBody(request);
  if (!body) return fail(400, "bad_request", "Please send an email address.");
  const product = body.product == null || body.product === "" ? "fm_signals" : String(body.product);
  if (!Object.hasOwn(PRODUCTS, product)) return fail(400, "bad_product", "Unknown product.");
  const thanks = new URL(PRODUCTS[product], url).toString();
  // honeypot: real people never see this field. Answer like a success so bots learn nothing, and store nothing.
  if (typeof body.hp === "string" && body.hp.trim() !== "") return wantsJson ? json({ ok: true }) : Response.redirect(thanks, 303);
  const email = cleanEmail(body.email);
  const net = netKey(request.headers.get("cf-connecting-ip") || "local");
  const r = await store().join(email, product, (request.cf && request.cf.country) || null, net);
  if (r.limited) return fail(429, "rate_limited", "Too many tries from this network. Please wait a few minutes and try again.", { "retry-after": String(r.retry) });
  if (!r.ok) return fail(400, "invalid_email", "Please enter a valid email address.");
  return wantsJson ? json({ ok: true }) : Response.redirect(thanks, 303);
}

// One object holds the whole list (a small list; SQLite-backed so it is on the free plan).
export class Waitlist extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.hits = new Map();
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS signups (email TEXT NOT NULL, product TEXT NOT NULL, created_at TEXT NOT NULL, country TEXT, PRIMARY KEY (email, product))");
  }
  // email === null means "the address was invalid": still counts as an attempt, so junk can't be hammered either.
  join(email, product, country, net) {
    const now = Date.now(); const h = (this.hits.get(net) || []).filter(t => now - t < RATE_WINDOW_MS);
    if (h.length >= RATE_MAX) { this.hits.set(net, h); return { limited: true, retry: Math.ceil((RATE_WINDOW_MS - (now - h[0])) / 1000) }; }
    h.push(now); this.hits.set(net, h); if (this.hits.size > 5000) this.hits.clear();
    if (!email) return { ok: false };
    // a repeat sign-up counts once and looks like a success to the visitor
    this.sql.exec("INSERT OR IGNORE INTO signups (email, product, created_at, country) VALUES (?, ?, ?, ?)", email, product, new Date().toISOString(), country && /^[A-Z]{2}$/.test(country) ? country : null);
    return { ok: true };
  }
  count() {
    const rows = this.sql.exec("SELECT product, COUNT(*) AS n FROM signups GROUP BY product").toArray();
    const total = rows.reduce((a, r) => a + r.n, 0);
    return { total, byProduct: Object.fromEntries(rows.map(r => [r.product, r.n])) };
  }
  rows() { return this.sql.exec("SELECT email, product, created_at, country FROM signups ORDER BY created_at").toArray(); }
  remove(email) { return this.sql.exec("DELETE FROM signups WHERE email = ?", email).rowsWritten; }
}
