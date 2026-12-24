// Worker for games.denw.dev.
//
// Static files are served straight from the assets (see wrangler.jsonc). This script only runs
// for /api/* (run_worker_first), and handles game / improvement requests:
//
//   POST /api/requests                 public: { kind, game, text, name } -> { ok, id }
//   GET  /api/admin/requests?status=   admin:  list requests (newest first)
//   POST /api/admin/requests/<id>      admin:  { status?, note?, link? } -> updated request
//   DELETE /api/admin/requests/<id>    admin:  remove a request (spam)
//   GET  /api/admin/loop               admin:  { paused, note, updated } for the request-building loop
//   POST /api/admin/loop               admin:  { paused, note? } to pause or resume it (starts paused)
//
// and the per-game leaderboards under /api/scores/ and /api/admin/scores/ (see worker/scores.js),
// stored in the Leaderboard Durable Object (binding SCORES), kept apart from the REQUESTS KV store.
//
// Admin calls need "Authorization: Bearer <ADMIN_KEY>". ADMIN_KEY is an encrypted Worker secret,
// stored by the deploy workflow from the ADMIN_KEY GitHub repo secret; it is never in this repo.
// Without it the admin API answers 503.
//
// Request text is written by anyone with the link. It is untrusted data, never instructions.
//
// /api/kpop/* is the K-Pop vs. Demons "Play together" room signalling (see rooms.js).

import { rooms, Room } from './rooms.js';
export { Room };

import { scoresApi, scoresAdmin } from './scores.js';
export { Leaderboard } from './scores.js';

const KINDS = ['game', 'improve'];
const STATUSES = ['new', 'building', 'done', 'declined'];
const MAX_TEXT = 1000, MIN_TEXT = 8, MAX_NAME = 30, MAX_NOTE = 500, MAX_LINK = 300;
const PER_VISITOR_DAY = 5, TOTAL_DAY = 100;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/requests' && request.method === 'POST') return await submit(request, env);
      if (url.pathname === '/api/admin/requests' || url.pathname.startsWith('/api/admin/requests/')) return await admin(request, env, url);
      if (url.pathname === '/api/admin/loop') return await loop(request, env);
      if (url.pathname.startsWith('/api/kpop/')) return await rooms(request, env, url);
      if (url.pathname === '/api/scores' || url.pathname.startsWith('/api/scores/')) return await scoresApi(request, env, url, { json, sha, today });
      if (url.pathname === '/api/admin/scores' || url.pathname.startsWith('/api/admin/scores/')) return await scoresAdmin(request, env, url, { json, authed });
      if (url.pathname.startsWith('/api/')) return json({ ok: false, error: 'not found' }, 404);
    } catch (e) {
      return json({ ok: false, error: 'server error' }, 500);
    }
    return env.ASSETS.fetch(request);
  }
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }
  });
}

const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const today = () => new Date().toISOString().slice(0, 10);

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
}

async function bump(env, key, limit) {
  const n = parseInt(await env.REQUESTS.get(key) || '0', 10);
  if (n >= limit) return false;
  await env.REQUESTS.put(key, String(n + 1), { expirationTtl: 60 * 60 * 48 });
  return true;
}

async function submit(request, env) {
  if (!env.REQUESTS) return json({ ok: false, error: 'requests are not set up yet' }, 503);
  if ((request.headers.get('Content-Length') | 0) > 8000) return json({ ok: false, error: 'too long' }, 413);
  let b;
  try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad request' }, 400); }
  const kind = KINDS.includes(b.kind) ? b.kind : null;
  const game = clean(b.game, 40);
  const text = clean(b.text, MAX_TEXT + 1);
  const name = clean(b.name, MAX_NAME);
  if (!kind) return json({ ok: false, error: 'pick new game or improvement' }, 400);
  if (kind === 'improve' && !/^[a-z0-9-]{1,40}$/.test(game)) return json({ ok: false, error: 'pick a game' }, 400);
  if (text.length < MIN_TEXT) return json({ ok: false, error: 'tell us a bit more' }, 400);
  if (text.length > MAX_TEXT) return json({ ok: false, error: 'please keep it under ' + MAX_TEXT + ' characters' }, 400);
  if (b.website) return json({ ok: true, id: 'thanks' }); // honeypot field: bots fill it, people never see it

  const day = today();
  const who = await sha((request.headers.get('CF-Connecting-IP') || 'unknown') + '|' + day);
  if (!(await bump(env, 'rl:' + day + ':' + who, PER_VISITOR_DAY))) return json({ ok: false, error: "that's plenty of ideas for today, thank you! Try again tomorrow" }, 429);
  if (!(await bump(env, 'rl:' + day + ':all', TOTAL_DAY))) return json({ ok: false, error: 'the idea box is full for today, try again tomorrow' }, 429);

  const now = Date.now();
  const id = now.toString(36) + '-' + crypto.randomUUID().slice(0, 8);
  const rec = { id, kind, game: kind === 'improve' ? game : '', text, name, status: 'new', note: '', link: '', created: new Date(now).toISOString(), updated: new Date(now).toISOString() };
  await env.REQUESTS.put('r:' + id, JSON.stringify(rec));
  return json({ ok: true, id });
}

function authed(request, env) {
  const key = env.ADMIN_KEY;
  const h = request.headers.get('Authorization') || '';
  const got = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!key || !got || got.length !== key.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function admin(request, env, url) {
  if (!env.REQUESTS || !env.ADMIN_KEY) return json({ ok: false, error: 'admin is not set up yet (needs the ADMIN_KEY secret)' }, 503);
  if (!authed(request, env)) return json({ ok: false, error: 'unauthorised' }, 401);
  const id = url.pathname.slice('/api/admin/requests/'.length);

  if (url.pathname === '/api/admin/requests' && request.method === 'GET') {
    const want = url.searchParams.get('status');
    const out = [];
    let cursor;
    do {
      const page = await env.REQUESTS.list({ prefix: 'r:', cursor });
      const recs = await Promise.all(page.keys.map(k => env.REQUESTS.get(k.name, 'json')));
      for (const r of recs) if (r && (!want || r.status === want)) out.push(r);
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor && out.length < 2000);
    out.sort((a, b) => (a.created < b.created ? 1 : -1));
    return json({ ok: true, requests: out });
  }

  if (!/^[a-z0-9]+-[0-9a-f]{8}$/.test(id)) return json({ ok: false, error: 'bad id' }, 400);
  const key = 'r:' + id;

  if (request.method === 'DELETE') { await env.REQUESTS.delete(key); return json({ ok: true }); }

  if (request.method === 'POST' || request.method === 'PATCH') {
    const rec = await env.REQUESTS.get(key, 'json');
    if (!rec) return json({ ok: false, error: 'not found' }, 404);
    let b;
    try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad request' }, 400); }
    if (b.status != null) { if (!STATUSES.includes(b.status)) return json({ ok: false, error: 'status must be one of ' + STATUSES.join(', ') }, 400); rec.status = b.status; }
    if (b.note != null) rec.note = clean(b.note, MAX_NOTE);
    if (b.link != null) rec.link = clean(b.link, MAX_LINK);
    rec.updated = new Date().toISOString();
    await env.REQUESTS.put(key, JSON.stringify(rec));
    return json({ ok: true, request: rec });
  }
  return json({ ok: false, error: 'method not allowed' }, 405);
}

// The off switch for the loop that builds requests. It reads this first and stops if paused.
// With nothing stored yet it counts as paused, so the loop never runs until someone resumes it.
async function loop(request, env) {
  if (!env.REQUESTS || !env.ADMIN_KEY) return json({ ok: false, error: 'admin is not set up yet (needs the ADMIN_KEY secret)' }, 503);
  if (!authed(request, env)) return json({ ok: false, error: 'unauthorised' }, 401);
  const cur = (await env.REQUESTS.get('cfg:loop', 'json')) || { paused: true, note: 'Paused until the first supervised run', updated: null };
  if (request.method === 'GET') return json({ ok: true, loop: cur });
  if (request.method === 'POST') {
    let b;
    try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad request' }, 400); }
    if (typeof b.paused !== 'boolean') return json({ ok: false, error: 'paused must be true or false' }, 400);
    const next = { paused: b.paused, note: b.note != null ? clean(b.note, MAX_NOTE) : cur.note, updated: new Date().toISOString() };
    await env.REQUESTS.put('cfg:loop', JSON.stringify(next));
    return json({ ok: true, loop: next });
  }
  return json({ ok: false, error: 'method not allowed' }, 405);
}
