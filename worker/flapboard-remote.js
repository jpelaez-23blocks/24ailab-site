// 2xAI Lab site Worker.
// Static files in /public are served by Workers Static Assets exactly as before (assets match first, including
// _redirects and _headers). This script only runs for requests that match no file: it answers the Flapboard remote
// API under /api/flapboard/, the FM Signals waiting list under /api/waitlist (worker/waitlist.js) and hands everything else back to the assets (same 404 as before).
//
// Flapboard remote: one SQLite-backed Durable Object per room (FlapRoom), using WebSocket Hibernation so idle
// boards cost nothing, plus one small Durable Object (FlapPairing) for short pairing codes and per-IP limits.
// Secrets never appear in URLs or logs: they travel in the Authorization header or inside WebSocket messages.
import { DurableObject } from "cloudflare:workers";
import { Waitlist, handleWaitlist } from "./waitlist.js";
export { Waitlist };   // FM Signals waiting list: its own module, same Worker

const API = "/api/flapboard/";
const ROOM_RE = /^[a-z2-9]{16}$/;                 // 16 chars from a 32-letter alphabet: 80 bits, from crypto.getRandomValues
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;          // 32 random bytes, base64url: 256 bits
const CODE_ALPHA = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // 31 letters, no 0/O, 1/I/L
const CODE_LEN = 8;                               // 31^8 = 8.5e11 codes
const CODE_TTL_MS = 10 * 60 * 1000;               // a pairing code lives 10 minutes and works once
const IDLE_MS = 24 * 60 * 60 * 1000;              // a room with no boards and no messages for 24 h is deleted
const HELLO_MS = 15 * 1000;                       // a socket must say hello (with the secret) within 15 s
const MAX_FRAME = 2048, MAX_TEXT = 200, COLS = 8, ROWS = 2;
const MAX_SOCKETS = 32;                           // boards + senders in one room
const BOARD_CHARS = /[^ A-Z0-9.,:\-\/!?&#]/g;

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: {
  "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex",
  "access-control-allow-origin": "*", ...extra } });
const err = (status, code, message, extra) => json({ ok: false, error: code, message }, status, extra);

function randomString(alpha, len) {
  // rejection sampling so every letter is equally likely
  const out = []; const lim = 256 - (256 % alpha.length);
  while (out.length < len) {
    const buf = crypto.getRandomValues(new Uint8Array(len * 2));
    for (const b of buf) { if (b < lim && out.length < len) out.push(alpha[b % alpha.length]); }
  }
  return out.join("");
}
function b64url(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
const newRoomId = () => randomString("abcdefghijkmnpqrstuvwxyz23456789", 16);
const newSecret = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
async function sha256(s) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return b64url(new Uint8Array(d)); }
function sameString(a, b) { if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
const bearer = req => { const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") || ""); return m ? m[1] : null; };
// Limits key on the IPv4 address, or on the /64 network for IPv6 (one home or phone usually owns a whole /64).
function netKey(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::"); const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map(x => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
const clientIp = req => netKey(req.headers.get("cf-connecting-ip") || "local");

// Board text: only the board's characters survive. Accents are folded (NIÑO -> NINO), anything else becomes a space.
// Up to 2 lines of 8. Lines split on a newline or "|"; one long line is word-wrapped onto two.
function sanitize(input) {
  let t = String(input ?? "").slice(0, MAX_TEXT).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  t = t.replace(/\r/g, "").replace(/\|/g, "\n");
  let lines = t.split("\n").map(l => l.replace(BOARD_CHARS, " ").replace(/\s+/g, " ").trim()).filter((l, i, a) => l || a.length === 1);
  if (lines.length === 1 && lines[0].length > COLS) {
    const words = lines[0].split(" "); const out = [""];
    for (const w of words) { const cur = out[out.length - 1]; if (!cur) out[out.length - 1] = w; else if ((cur + " " + w).length <= COLS) out[out.length - 1] = cur + " " + w; else out.push(w); }
    lines = out;
  }
  lines = lines.slice(0, ROWS).map(l => l.slice(0, COLS));
  while (lines.length < ROWS) lines.push("");
  return lines;
}
const ALIGNS = new Set(["center", "left", "right"]);

class Bucket { // token bucket: cap tokens, one more every per ms
  constructor(cap, per) { this.cap = cap; this.per = per; this.t = cap; this.at = Date.now(); }
  take() { const n = Date.now(); this.t = Math.min(this.cap, this.t + (n - this.at) / this.per); this.at = n; if (this.t >= 1) { this.t -= 1; return true; } return false; }
  wait() { return Math.ceil((1 - this.t) * this.per / 1000); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/waitlist" || url.pathname.startsWith("/api/waitlist/")) {
      try { return await handleWaitlist(request, env, url); }
      catch (e) { return new Response(JSON.stringify({ ok: false, error: "server_error", message: "Something went wrong. Please try again." }), { status: 500, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }
    }
    if (!url.pathname.startsWith(API)) return env.ASSETS.fetch(request);
    try { return await api(request, env, url); }
    catch (e) { return err(500, "server_error", "Something went wrong. Try again."); }
  },
};

async function api(request, env, url) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "86400" } });
  const parts = url.pathname.slice(API.length).split("/").filter(Boolean);
  const ip = clientIp(request);
  const pairing = () => env.FLAP_PAIRING.get(env.FLAP_PAIRING.idFromName("global"));
  const room = id => env.FLAP_ROOM.get(env.FLAP_ROOM.idFromName(id));

  // POST /api/flapboard/rooms -> a new private room {room, secret}
  if (parts.length === 1 && parts[0] === "rooms" && request.method === "POST") {
    const lim = await pairing().allow("create:" + ip, 30, 60 * 60 * 1000);
    if (!lim.ok) return err(429, "rate_limited", "Too many new boards from this network. Try again later.", { "retry-after": String(lim.retry) });
    for (let i = 0; i < 3; i++) {
      const id = newRoomId(), secret = newSecret();
      if (await room(id).init(await sha256(secret), id)) return json({ ok: true, room: id, secret, idleExpiry: IDLE_MS / 1000 }, 201);
    }
    return err(500, "server_error", "Could not create a room.");
  }
  // POST /api/flapboard/pair {code} -> {room, secret}; the code works once
  if (parts.length === 1 && parts[0] === "pair" && request.method === "POST") {
    const body = await readJson(request); if (!body) return err(400, "bad_request", "Send JSON: {\"code\": \"K7QMX2PA\"}.");
    const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const r = await pairing().redeem(code, ip);
    if (r.limited) return err(429, "rate_limited", "Too many tries. Wait a few minutes and try again.", { "retry-after": String(r.retry) });
    if (!r.ok) return err(404, "bad_code", "That code is wrong or has expired. Ask for a fresh one on the board.");
    await room(r.room).codeUsed().catch(() => {});   // boards fetch a fresh code
    return json({ ok: true, room: r.room, secret: r.secret });
  }
  if (parts[0] !== "rooms" || !ROOM_RE.test(parts[1] || "")) return err(404, "not_found", "Unknown endpoint.");
  const id = parts[1], action = parts[2] || "", stub = room(id);

  // GET /api/flapboard/rooms/<room>/ws  (WebSocket; the secret goes in the first message, never in the URL)
  if (action === "ws" && parts.length === 3) {
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") return err(426, "upgrade_required", "Connect with a WebSocket.");
    return stub.fetch(request);
  }
  // POST /api/flapboard/rooms/<room>/close  {secret}  -> ends the room now (a board sends this as a beacon when it closes)
  if (action === "close" && parts.length === 3 && request.method === "POST") {
    const body = await readJson(request);
    const s = bearer(request) || (body && typeof body.secret === "string" ? body.secret : "");
    if (!SECRET_RE.test(s)) return err(401, "unauthorized", "Send the room secret in the body or as a Bearer token.");
    const r = await stub.end(s);
    return json(r.ok ? { ok: true, closed: true } : { ok: false, error: r.error }, r.ok ? 200 : r.status);
  }
  const secret = bearer(request);
  if (!secret || !SECRET_RE.test(secret)) return err(401, "unauthorized", "Send the room secret as a Bearer token.", { "www-authenticate": "Bearer" });

  // POST /api/flapboard/rooms/<room>/message {text, align?, sound?}
  if (action === "message" && parts.length === 3 && request.method === "POST") {
    const len = +request.headers.get("content-length") || 0; if (len > MAX_FRAME) return err(413, "too_large", "Messages are small: up to 2 KB.");
    const body = await readJson(request); if (!body) return err(400, "bad_request", "Send JSON: {\"text\": \"HELLO|WORLD\"}.");
    const r = await stub.post(secret, body, ip);
    return json(r.body, r.status, r.retry ? { "retry-after": String(r.retry) } : {});
  }
  // POST /api/flapboard/rooms/<room>/show-code -> boards show a fresh pairing code ("Add a phone")
  if (action === "show-code" && parts.length === 3 && request.method === "POST") {
    const r = await stub.showCodeHttp(secret, ip);
    return json(r.body, r.status, r.retry ? { "retry-after": String(r.retry) } : {});
  }
  // GET /api/flapboard/rooms/<room> -> {boards, senders, state}
  if (action === "" && parts.length === 2 && request.method === "GET") {
    const r = await stub.status(secret); return json(r.body, r.status);
  }
  // POST /api/flapboard/rooms/<room>/code -> a fresh one-time pairing code for this room
  if (action === "code" && parts.length === 3 && request.method === "POST") {
    if (!(await stub.verify(secret))) return err(403, "forbidden", "Wrong secret for this room.");
    const r = await pairing().issue(id, secret, ip);
    if (!r.ok) return err(429, "rate_limited", "Too many codes. Try again in a minute.", { "retry-after": String(r.retry) });
    return json({ ok: true, code: r.code, expiresAt: r.exp });
  }
  return err(404, "not_found", "Unknown endpoint.");
}
async function readJson(request) {
  try { const t = await request.text(); if (t.length > MAX_FRAME) return null; const v = JSON.parse(t); return v && typeof v === "object" ? v : null; } catch { return null; }
}

// ---------------------------------------------------------------- one room
export class FlapRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.roomBucket = new Bucket(6, 2500);   // whole room: bursts of 6, then one message every 2.5 s
    this.ipBuckets = new Map();               // per IP in this room: bursts of 4, then one every 4 s
    // pings are answered without waking the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }
  async meta() { if (this._meta === undefined) this._meta = (await this.ctx.storage.get("meta")) || null; return this._meta; }
  async init(hash, room) {
    if (await this.meta()) return false;
    this._meta = { hash, room, created: Date.now(), last: Date.now() };
    await this.ctx.storage.put("meta", this._meta);
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    return true;
  }
  async verify(secret) { const m = await this.meta(); return !!m && SECRET_RE.test(secret || "") && sameString(await sha256(secret), m.hash); }
  sockets() { return this.ctx.getWebSockets().filter(ws => { const a = ws.deserializeAttachment(); return a && a.auth && ws.readyState === 1; }); }
  counts(except) {
    let boards = 0, senders = 0;
    for (const ws of this.sockets()) { if (ws === except) continue; const a = ws.deserializeAttachment(); if (a.role === "board") boards++; else senders++; }
    return { boards, senders };
  }
  broadcast(obj, except) { const s = JSON.stringify(obj); for (const ws of this.sockets()) { if (ws !== except) try { ws.send(s); } catch {} } }
  limit(ip) {
    let b = this.ipBuckets.get(ip); if (!b) { b = new Bucket(4, 4000); this.ipBuckets.set(ip, b); if (this.ipBuckets.size > 500) this.ipBuckets.clear(); }
    if (!b.take()) return b.wait();
    if (!this.roomBucket.take()) return this.roomBucket.wait();
    return 0;
  }
  async apply(body, ip) {
    const raw = body.text; if (typeof raw !== "string") return { status: 400, body: { ok: false, error: "bad_request", message: "text must be a string." } };
    if (raw.length > MAX_TEXT) return { status: 413, body: { ok: false, error: "too_long", message: "text is limited to 200 characters (the board shows 2 lines of 8)." } };
    const align = body.align == null ? "center" : String(body.align);
    if (!ALIGNS.has(align)) return { status: 400, body: { ok: false, error: "bad_request", message: "align is center, left or right." } };
    const wait = this.limit(ip);
    if (wait) return { status: 429, retry: wait, body: { ok: false, error: "rate_limited", message: "Slow down: the flaps need a moment.", retryAfter: wait } };
    const state = { lines: sanitize(raw), align, sound: body.sound !== false, ts: Date.now() };
    this.state = state; await this.ctx.storage.put("state", state);   // only the current board state is kept
    await this.touch();
    const c = this.counts();
    this.broadcast({ type: "message", ...state, ...c });
    return { status: 200, body: { ok: true, ...state, ...c } };
  }
  async getState() { if (this.state === undefined) this.state = (await this.ctx.storage.get("state")) || null; return this.state; }
  async touch() { const m = await this.meta(); m.last = Date.now(); await this.ctx.storage.put("meta", m); }
  async post(secret, body, ip) {
    if (!(await this.meta())) return { status: 404, body: { ok: false, error: "no_room", message: "No such room (it may have expired)." } };
    if (!(await this.verify(secret))) return { status: 403, body: { ok: false, error: "forbidden", message: "Wrong secret for this room." } };
    return this.apply(body, ip);
  }
  async status(secret) {
    if (!(await this.meta())) return { status: 404, body: { ok: false, error: "no_room", message: "No such room (it may have expired)." } };
    if (!(await this.verify(secret))) return { status: 403, body: { ok: false, error: "forbidden", message: "Wrong secret for this room." } };
    return { status: 200, body: { ok: true, ...this.counts(), state: await this.getState() } };
  }
  async codeUsed() { this.broadcast({ type: "code-used" }); }
  // "Add a phone": ask every board in the room to show a fresh pairing code again
  async showCode(ip) {
    const wait = this.limit(ip);
    if (wait) return { status: 429, retry: wait, body: { ok: false, error: "rate_limited", message: "One moment, then try again.", retryAfter: wait } };
    const c = this.counts(); this.broadcast({ type: "show-code" });
    return { status: 200, body: { ok: true, boards: c.boards } };
  }
  async showCodeHttp(secret, ip) {
    if (!(await this.meta())) return { status: 404, body: { ok: false, error: "no_room", message: "No such room (it may have closed)." } };
    if (!(await this.verify(secret))) return { status: 403, body: { ok: false, error: "forbidden", message: "Wrong secret for this room." } };
    return this.showCode(ip);
  }
  // End the room now: every socket is closed (4410) and everything stored is deleted, so the old key stops working.
  async end(secret) {
    if (!(await this.meta())) return { ok: true };
    if (!(await this.verify(secret))) return { ok: false, status: 403, error: "forbidden" };
    await this.wipe();
    return { ok: true };
  }
  async wipe() {
    const m = await this.meta();
    if (m && m.room) { try { await this.env.FLAP_PAIRING.get(this.env.FLAP_PAIRING.idFromName("global")).revoke(m.room); } catch {} }
    for (const ws of this.ctx.getWebSockets()) { try { ws.send('{"type":"closed"}'); ws.close(4410, "room closed"); } catch {} }
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); this._meta = null; this.state = null;
  }

  async fetch(request) {
    if (!(await this.meta())) return new Response("No such room", { status: 404 });
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return new Response("Room is full", { status: 429 });
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ auth: false, at: Date.now(), ip: clientIp(request) });
    await this.alarmBy(Date.now() + HELLO_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, data) {
    const send = o => { try { ws.send(JSON.stringify(o)); } catch {} };
    if (typeof data !== "string" || data.length > MAX_FRAME) { ws.close(1009, "too large"); return; }
    let m; try { m = JSON.parse(data); } catch { send({ type: "error", error: "bad_json" }); return; }
    const a = ws.deserializeAttachment() || {};
    if (!a.auth) {
      if (m.type !== "hello" || !(await this.verify(m.secret))) { send({ type: "error", error: "forbidden", message: "Wrong secret for this room." }); ws.close(4403, "forbidden"); return; }
      const role = m.role === "board" ? "board" : "sender";
      ws.serializeAttachment({ auth: true, role, at: a.at, ip: a.ip });
      await this.touch();
      const c = this.counts();
      send({ type: "welcome", protocol: 1, role, ...c, state: await this.getState() });
      this.broadcast({ type: "peers", ...c }, ws);
      return;
    }
    if (m.type === "message") { const r = await this.apply(m, a.ip); if (r.status !== 200) send({ type: "error", ...r.body, id: m.id }); else send({ type: "ack", id: m.id }); return; }
    if (m.type === "state") { send({ type: "state", ...this.counts(), state: await this.getState() }); return; }
    if (m.type === "show-code") { const r = await this.showCode(a.ip); send(r.status === 200 ? { type: "ack", id: m.id } : { type: "error", ...r.body, id: m.id }); return; }
    if (m.type === "close") {   // only a board may end the room (its page is closing); the secret was checked at hello
      if (a.role !== "board") { send({ type: "error", error: "forbidden", message: "Only a board can close the room." }); return; }
      await this.wipe();
      return;
    }
    send({ type: "error", error: "unknown_type" });
  }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch {} this.broadcast({ type: "peers", ...this.counts(ws) }, ws); }
  async webSocketError(ws) { this.broadcast({ type: "peers", ...this.counts(ws) }, ws); }
  async alarmBy(t) { const cur = await this.ctx.storage.getAlarm(); if (cur == null || cur > t) await this.ctx.storage.setAlarm(t); }
  async alarm() {
    const now = Date.now(); let pendingHello = false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      if (!a.auth) { if (now - a.at > HELLO_MS) { try { ws.close(4408, "hello timeout"); } catch {} } else pendingHello = true; }
    }
    const m = await this.meta(); if (!m) return;
    const live = this.sockets().length;
    if (!live && now - m.last > IDLE_MS) {                 // idle: forget the room entirely
      for (const ws of this.ctx.getWebSockets()) try { ws.close(4410, "room expired"); } catch {}
      await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); this._meta = null; this.state = null; return;
    }
    await this.ctx.storage.setAlarm(pendingHello ? now + HELLO_MS : Math.max(now + 60000, (live ? now : m.last) + IDLE_MS));
  }
}

// ---------------------------------------------------------------- pairing codes and per-IP limits
export class FlapPairing extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.hits = new Map(); }
  // sliding window counter per key (in memory: enough while the object is busy, which is when it matters)
  allow(key, limit, windowMs, add = true) {
    const now = Date.now(); let h = (this.hits.get(key) || []).filter(t => now - t < windowMs);
    if (h.length >= limit) { this.hits.set(key, h); return { ok: false, retry: Math.ceil((windowMs - (now - h[0])) / 1000) }; }
    if (add) h.push(now); this.hits.set(key, h);
    if (this.hits.size > 5000) this.hits.clear();
    return { ok: true };
  }
  async issue(room, secret, ip) {
    const lim = this.allow("issue:" + room, 30, 10 * 60 * 1000); if (!lim.ok) return lim;
    const old = await this.ctx.storage.get("r:" + room); if (old) await this.ctx.storage.delete("c:" + old);
    let code; do { code = randomString(CODE_ALPHA, CODE_LEN); } while (await this.ctx.storage.get("c:" + code));
    const exp = Date.now() + CODE_TTL_MS;
    await this.ctx.storage.put({ ["c:" + code]: { room, secret, exp }, ["r:" + room]: code });
    const cur = await this.ctx.storage.getAlarm(); if (cur == null || cur > exp + 1000) await this.ctx.storage.setAlarm(exp + 1000);
    return { ok: true, code, exp };
  }
  async redeem(code, ip) {
    // brute-force guard: 10 wrong codes per IP in 10 minutes, and 300 wrong codes overall per minute
    const per = this.allow("fail:" + ip, 10, 10 * 60 * 1000, false); if (!per.ok) return { limited: true, retry: per.retry };
    const all = this.allow("fail:*", 300, 60 * 1000, false); if (!all.ok) return { limited: true, retry: all.retry };
    const v = code.length === CODE_LEN ? await this.ctx.storage.get("c:" + code) : null;
    if (!v || v.exp < Date.now()) { this.allow("fail:" + ip, 10, 10 * 60 * 1000); this.allow("fail:*", 300, 60 * 1000); return { ok: false }; }
    await this.ctx.storage.delete(["c:" + code, "r:" + v.room]);   // one pairing only
    return { ok: true, room: v.room, secret: v.secret };
  }
  async revoke(room) {   // the room ended: its pairing code (and the secret it carries) goes too
    const code = await this.ctx.storage.get("r:" + room);
    if (code) await this.ctx.storage.delete(["c:" + code, "r:" + room]);
    return true;
  }
  async alarm() {   // drop expired codes (and the secrets they carry)
    const now = Date.now(); let next = null;
    const all = await this.ctx.storage.list({ prefix: "c:" });
    for (const [k, v] of all) { if (v.exp < now) await this.ctx.storage.delete([k, "r:" + v.room]); else next = Math.min(next ?? Infinity, v.exp); }
    if (next) await this.ctx.storage.setAlarm(next + 1000);
  }
}
