// Rooms for K-Pop vs. Demons "Play together": one big screen (the host) plus up to three phones
// as controllers. The Worker only introduces them to each other: game data goes phone <-> host
// over a WebRTC data channel on the local network. When that direct link can't be made (for
// example guest wifi that keeps devices apart), the same small messages are relayed through
// the room's WebSocket instead.
//
//   POST /api/kpop/rooms                      -> { ok, code, key }  new room (key = host secret)
//   GET  /api/kpop/rooms/<CODE>/ws?role=host&key=<key>     host WebSocket
//   GET  /api/kpop/rooms/<CODE>/ws?role=pad&pid=<random>   controller WebSocket
//
// Each room is a SQLite-backed Durable Object (free plan) named by its code. Sockets use the
// hibernation API, so an idle room costs nothing while phones and host stay connected.
// Nothing personal is stored: a room keeps only its host key and expiry time.
//
// WebSocket messages (JSON text, at most MAX_MSG bytes):
//   pad  -> room: { t:'m', d }             forwarded to the host as { t:'m', from:pid, d }
//   host -> room: { t:'m', to:pid, d }     forwarded to that pad as { t:'m', d }
//   room -> host: { t:'hello', pads:[pid] }, { t:'join', pid }, { t:'leave', pid }
//   room -> pad:  { t:'hello', host:bool }, { t:'host', on:bool }
//   'ping' (plain text) is answered with 'pong' without waking the room.
// Close codes: 4001 replaced by a newer connection, 4003 room full, 4004 no such room,
// 4005 bad request, 4010 room expired, 4029 too many messages.

import { DurableObject } from 'cloudflare:workers';

const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ';          // no I, L or O: easy to read aloud and type
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;
const PID_RE = /^[a-z0-9]{8,24}$/;
const MAX_PADS = 3;                               // plus the host: at most 4 connections
const MAX_MSG = 4096;                             // bytes; offers/answers are ~1 KB
const ROOM_TTL = 8 * 3600e3;                      // a room lives at most 8 hours
const IDLE_TTL = 20 * 60e3;                       // and 20 minutes once nobody is connected
const RATE = { pad: [40, 80], host: [120, 240] }; // messages per second, burst
const CREATE_PER_IP_HOUR = 20, CREATE_ALL_HOUR = 600;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }
});

function code4() {
  const b = crypto.getRandomValues(new Uint8Array(4));
  let s = '';
  for (const x of b) s += ALPHA[x % ALPHA.length];
  return s;
}

async function ipHash(request) {
  const ip = (request.headers.get('CF-Connecting-IP') || 'local') + '|' + new Date().toISOString().slice(0, 13);
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
  return [...new Uint8Array(d)].slice(0, 9).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function rooms(request, env, url) {
  if (!env.ROOMS) return json({ ok: false, error: 'rooms are not set up' }, 503);
  if (url.pathname === '/api/kpop/rooms') {
    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
    const gate = env.ROOMS.get(env.ROOMS.idFromName('_gate'));
    if (!(await gate.allow(await ipHash(request)))) return json({ ok: false, error: 'too many rooms, try again later' }, 429);
    for (let i = 0; i < 6; i++) {
      const code = code4();
      const key = await env.ROOMS.get(env.ROOMS.idFromName(code)).init();
      if (key) return json({ ok: true, code, key });
    }
    return json({ ok: false, error: 'busy, try again' }, 503);
  }
  const m = url.pathname.match(/^\/api\/kpop\/rooms\/([A-Z]{4})\/ws$/);
  if (m && CODE_RE.test(m[1])) {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ ok: false, error: 'websocket only' }, 426);
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(request);
  }
  return json({ ok: false, error: 'not found' }, 404);
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.buckets = new Map();   // per-socket rate limits (in memory; reset when the room sleeps)
    this.gate = null;           // only used by the '_gate' instance
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // The '_gate' instance counts new rooms per visitor per hour (in memory only).
  async allow(who) {
    const hour = Math.floor(Date.now() / 3600e3);
    if (!this.gate || this.gate.hour !== hour) this.gate = { hour, all: 0, by: new Map() };
    const n = this.gate.by.get(who) || 0;
    if (n >= CREATE_PER_IP_HOUR || this.gate.all >= CREATE_ALL_HOUR) return false;
    this.gate.by.set(who, n + 1); this.gate.all++;
    return true;
  }

  // Claim this code for a new room. Returns the host key, or null if the code is in use.
  async init() {
    const now = Date.now();
    const meta = await this.ctx.storage.get('meta');
    if (meta && meta.exp > now) return null;
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4010, 'room expired'); } catch (e) {} }
    const key = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');
    await this.ctx.storage.put('meta', { key, exp: now + ROOM_TTL });
    await this.ctx.storage.setAlarm(now + IDLE_TTL);
    return key;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const [client, server] = Object.values(new WebSocketPair());
    const refuse = (code, why) => { server.accept(); server.close(code, why); return new Response(null, { status: 101, webSocket: client }); };
    const meta = await this.ctx.storage.get('meta');
    if (!meta || meta.exp <= Date.now()) return refuse(4004, 'no such room');
    const role = url.searchParams.get('role');
    if (role === 'host') {
      const got = url.searchParams.get('key') || '';
      if (got.length !== meta.key.length || got !== meta.key) return refuse(4005, 'bad key');
      for (const ws of this.ctx.getWebSockets('host')) { try { ws.close(4001, 'replaced'); } catch (e) {} }
      this.ctx.acceptWebSocket(server, ['host']);
      server.serializeAttachment({ role: 'host', id: 'host' });
      server.send(JSON.stringify({ t: 'hello', pads: this.pads().map(a => a.pid) }));
      this.toPads({ t: 'host', on: true });
    } else if (role === 'pad') {
      const pid = url.searchParams.get('pid') || '';
      if (!PID_RE.test(pid)) return refuse(4005, 'bad id');
      for (const ws of this.ctx.getWebSockets('p:' + pid)) { try { ws.close(4001, 'replaced'); } catch (e) {} }
      if (this.pads().filter(a => a.pid !== pid).length >= MAX_PADS) return refuse(4003, 'room full');
      this.ctx.acceptWebSocket(server, ['pad', 'p:' + pid]);
      server.serializeAttachment({ role: 'pad', pid, id: 'p:' + pid });
      server.send(JSON.stringify({ t: 'hello', host: this.ctx.getWebSockets('host').length > 0 }));
      this.toHost({ t: 'join', pid });
    } else return refuse(4005, 'bad role');
    await this.ctx.storage.setAlarm(meta.exp);
    return new Response(null, { status: 101, webSocket: client });
  }

  pads(except) {
    const out = [];
    for (const ws of this.ctx.getWebSockets('pad')) {
      if (ws === except || ws.readyState > 1) continue;
      const a = ws.deserializeAttachment();
      if (a && !out.some(o => o.pid === a.pid)) out.push(a);
    }
    return out;
  }
  toHost(m) { const s = JSON.stringify(m); for (const ws of this.ctx.getWebSockets('host')) { try { ws.send(s); } catch (e) {} } }
  toPads(m) { const s = JSON.stringify(m); for (const ws of this.ctx.getWebSockets('pad')) { try { ws.send(s); } catch (e) {} } }

  rateOk(a) {
    const [rate, burst] = RATE[a.role] || RATE.pad, now = Date.now();
    let b = this.buckets.get(a.id);
    if (!b) { b = { n: burst, t: now, over: 0 }; this.buckets.set(a.id, b); }
    b.n = Math.min(burst, b.n + (now - b.t) / 1000 * rate); b.t = now;
    if (b.n < 1) { b.over++; return false; }
    b.n--; b.over = 0; return true;
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MAX_MSG) return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    if (!this.rateOk(a)) {
      if (this.buckets.get(a.id).over > 400) { try { ws.close(4029, 'too many messages'); } catch (e) {} }
      return;
    }
    let m;
    try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || m.t !== 'm' || typeof m.d !== 'object' || m.d === null) return;
    if (a.role === 'pad') {
      this.toHost({ t: 'm', from: a.pid, d: m.d });
    } else if (typeof m.to === 'string' && PID_RE.test(m.to)) {
      const s = JSON.stringify({ t: 'm', d: m.d });
      for (const p of this.ctx.getWebSockets('p:' + m.to)) { try { p.send(s); } catch (e) {} }
    }
  }

  async webSocketClose(ws, code, reason) {
    const a = ws.deserializeAttachment();
    try { ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, 'bye'); } catch (e) {}
    if (a) {
      this.buckets.delete(a.id);
      if (a.role === 'pad' && !this.ctx.getWebSockets('p:' + a.pid).some(o => o !== ws && o.readyState <= 1)) this.toHost({ t: 'leave', pid: a.pid });
      if (a.role === 'host' && !this.ctx.getWebSockets('host').some(o => o !== ws && o.readyState <= 1)) this.toPads({ t: 'host', on: false });
    }
    if (!this.ctx.getWebSockets().some(o => o !== ws && o.readyState <= 1)) {
      const meta = await this.ctx.storage.get('meta');
      if (meta) await this.ctx.storage.setAlarm(Math.min(meta.exp, Date.now() + IDLE_TTL));
    }
  }

  async webSocketError(ws) { return this.webSocketClose(ws, 1011, 'error'); }

  // Expiry: wipe the room once it is past its lifetime, or has sat empty for IDLE_TTL.
  async alarm() {
    const meta = await this.ctx.storage.get('meta');
    if (!meta) return;
    const now = Date.now(), live = this.ctx.getWebSockets().filter(w => w.readyState <= 1);
    if (meta.exp <= now || live.length === 0) {
      for (const ws of live) { try { ws.close(4010, 'room expired'); } catch (e) {} }
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(meta.exp);
    }
  }
}
