// Per-game leaderboards for games.denw.dev, stored in one SQLite-backed Durable Object.
//
//   GET    /api/scores                    public: top 3 of every game's current board
//   GET    /api/scores/<game>?board=<v>   public: { ok, game: {...}, top: [10 entries] }
//   POST   /api/scores/<game>             public: { score, tag, icon, playMs, board?, device? } -> { ok, rank }
//   DELETE /api/scores/<game>?device=<id> public: a device-mode player leaves the board (their own row only)
//   GET    /api/admin/scores/<game>?board=<v>       admin: every stored entry, with ids
//   DELETE /api/admin/scores/<game>/<id>            admin: delete one entry
//   DELETE /api/admin/scores/<game>?board=<v>       admin: clear a board (default: the current one)
//
// Games and their rules come from /scores-config.json (bundled into the Worker at deploy).
//
// Why one Durable Object for every game rather than one per game: the site is small (a family and
// their friends), so one instance is nowhere near its throughput limit; the index's "Leaderboards"
// view needs the top 3 of every game, which is one SQL query here instead of a call per game (the
// free plan caps a request at 50 subrequests, and the game list keeps growing); and the per-visitor
// rate limit has to count posts across all games anyway, which needs one place to count them.
//
// Names are a 3-letter tag (A-Z) and an animal icon picked from a fixed list. No free text is stored.
// Visitors are counted for the rate limit by a hash of IP + day, kept only for that day and never
// stored with a score.

import { DurableObject } from 'cloudflare:workers';
import CONFIG from '../scores-config.json';

export const ICONS = 12;                 // icon index 0..11; the emoji list lives in /scores.js
const TOP = 10, SUMMARY_TOP = 3, KEEP = 100, KEEP_DEVICE = 300;
const RUN_PER_VISITOR_DAY = 60, DEVICE_PER_VISITOR_DAY = 600, ALL_DAY = 5000;
const DEVICE_MIN_GAP_MS = 45 * 1000;     // device-mode updates at most this often per device
const DEVICE_BURST = 500;                // device mode: growth allowed on top of rate x minutes
const MAX_PLAY_MS = 24 * 3600 * 1000;

// Rude or unkind 3-letter tags. Kept short on purpose; the same list is in /scores.js.
export const BLOCK = new Set(('ASS ARS AZZ BUM CUM CNT COK CUK DIC DIK DIX DCK FAG FAP FCK FKU FUC FUK FUX FUQ ' +
  'HOE JIZ KKK KYS NAZ NGR NIG NIP PIS POO PEE PUS RAP SEX SHT SUK SUX TIT TWT VAG WTF WOP XXX ' +
  'FFS STD DAM DMN GOD HOR PRN SLT CLT GAS KIL DIE').split(' '));

// Normalised, validated copy of the config. Entries that don't make sense are dropped.
export const GAMES = (() => {
  const out = {};
  const g = (CONFIG && CONFIG.games) || {};
  for (const slug of Object.keys(g)) {
    const c = g[slug];
    if (!/^[a-z0-9-]{1,40}$/.test(slug) || !c || typeof c !== 'object') continue;
    const order = c.order === 'low' ? 'low' : 'high';
    const mode = c.mode === 'device' ? 'device' : 'run';
    const max = Number.isFinite(c.max) && c.max > 0 ? Math.floor(c.max) : 1e6;
    const min = Number.isFinite(c.min) ? Math.floor(c.min) : 1;
    out[slug] = {
      slug, order, mode, max, min: Math.min(min, max),
      name: String(c.name || slug).slice(0, 40),
      minPlayMs: Number.isFinite(c.minPlayMs) && c.minPlayMs > 0 ? Math.floor(c.minPlayMs) : 0,
      board: /^[A-Za-z0-9._-]{1,20}$/.test(String(c.board || '1')) ? String(c.board || '1') : '1',
      unit: String(c.unit || '').slice(0, 12),
      rate: Number.isFinite(c.rate) && c.rate > 0 ? c.rate : 1000,
      firstMax: Number.isFinite(c.firstMax) && c.firstMax > 0 ? Math.min(Math.floor(c.firstMax), max) : max
    };
  }
  return out;
})();

const meta = c => ({ slug: c.slug, name: c.name, order: c.order, mode: c.mode, board: c.board, unit: c.unit });

export class Leaderboard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS scores (
      id INTEGER PRIMARY KEY AUTOINCREMENT, game TEXT NOT NULL, board TEXT NOT NULL, score INTEGER NOT NULL,
      tag TEXT NOT NULL, icon INTEGER NOT NULL, device TEXT, at INTEGER NOT NULL, upd INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS scores_board ON scores (game, board, score)');
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS scores_device ON scores (game, board, device) WHERE device IS NOT NULL');
    this.sql.exec('CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)');
  }

  orderBy(order) { return order === 'low' ? 'score ASC, at ASC, id ASC' : 'score DESC, at ASC, id ASC'; }

  rows(game, board, order, n) {
    return this.sql.exec(`SELECT id, score, tag, icon, at FROM scores WHERE game = ? AND board = ? ORDER BY ${this.orderBy(order)} LIMIT ?`, game, board, n).toArray()
      .map((r, i) => ({ rank: i + 1, id: r.id, score: r.score, tag: r.tag, icon: r.icon, at: r.at }));
  }

  top(game, board, order, n = TOP) {
    return this.rows(game, board, order, n).map(({ id, ...r }) => r);
  }

  summary(list) {
    const out = {};
    for (const { slug, board, order } of list) out[slug] = this.top(slug, board, order, SUMMARY_TOP);
    return out;
  }

  rankOf(game, board, order, id) {
    const r = this.sql.exec(`SELECT r FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY ${this.orderBy(order)}) AS r FROM scores WHERE game = ? AND board = ?) WHERE id = ?`, game, board, id).toArray();
    return r.length ? r[0].r : null;
  }

  // Counts one post for each key; refuses (and counts nothing) if any key is at its limit.
  bump(day, limits) {
    this.sql.exec('DELETE FROM rl WHERE day <> ?', day);
    for (const [k, lim] of limits) {
      const r = this.sql.exec('SELECT n FROM rl WHERE k = ?', k).toArray();
      if (r.length && r[0].n >= lim) return false;
    }
    for (const [k] of limits) this.sql.exec('INSERT INTO rl (k, day, n) VALUES (?, ?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1', k, day);
    return true;
  }

  prune(game, board, order, keep) {
    this.sql.exec(`DELETE FROM scores WHERE game = ? AND board = ? AND id NOT IN (SELECT id FROM scores WHERE game = ? AND board = ? ORDER BY ${this.orderBy(order)} LIMIT ?)`, game, board, game, board, keep);
  }

  // p: { game, board, order, mode, score, tag, icon, device, who, day, rate, firstMax }
  post(p) {
    const now = Date.now();
    if (p.mode === 'device') {
      const old = this.sql.exec('SELECT id, score, upd FROM scores WHERE game = ? AND board = ? AND device = ?', p.game, p.board, p.device).toArray()[0];
      if (old && now - old.upd < DEVICE_MIN_GAP_MS) return { ok: false, status: 429, error: 'too soon, try again in a minute' };
      if (old) {
        const allowed = old.score + DEVICE_BURST + p.rate * Math.max(0, now - old.upd) / 60000;
        if (p.score > allowed) return { ok: false, status: 400, error: 'that grew faster than looks possible' };
      } else if (p.score > p.firstMax) return { ok: false, status: 400, error: 'score out of range' };
      if (!this.bump(p.day, [['d:' + p.who, DEVICE_PER_VISITOR_DAY], ['all', ALL_DAY]])) return { ok: false, status: 429, error: "that's plenty for today, try again tomorrow" };
      let id;
      if (old) {
        // Keep the best: a new game on the same device never lowers its entry.
        const better = p.order === 'low' ? p.score < old.score : p.score > old.score;
        if (better) this.sql.exec('UPDATE scores SET score = ?, tag = ?, icon = ?, at = ?, upd = ? WHERE id = ?', p.score, p.tag, p.icon, now, now, old.id);
        else this.sql.exec('UPDATE scores SET tag = ?, icon = ?, upd = ? WHERE id = ?', p.tag, p.icon, now, old.id);
        id = old.id;
      } else {
        id = this.sql.exec('INSERT INTO scores (game, board, score, tag, icon, device, at, upd) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id', p.game, p.board, p.score, p.tag, p.icon, p.device, now, now).one().id;
      }
      this.prune(p.game, p.board, p.order, KEEP_DEVICE);
      return { ok: true, rank: this.rankOf(p.game, p.board, p.order, id) };
    }
    if (!this.bump(p.day, [['r:' + p.who, RUN_PER_VISITOR_DAY], ['all', ALL_DAY]])) return { ok: false, status: 429, error: "that's plenty for today, try again tomorrow" };
    const id = this.sql.exec('INSERT INTO scores (game, board, score, tag, icon, device, at, upd) VALUES (?, ?, ?, ?, ?, NULL, ?, ?) RETURNING id', p.game, p.board, p.score, p.tag, p.icon, now, now).one().id;
    const rank = this.rankOf(p.game, p.board, p.order, id);
    this.prune(p.game, p.board, p.order, KEEP);
    return { ok: true, rank: rank && rank <= KEEP ? rank : null };
  }

  leave(game, board, device) {
    this.sql.exec('DELETE FROM scores WHERE game = ? AND board = ? AND device = ?', game, board, device);
    return { ok: true };
  }

  adminList(game, board, order) {
    const boards = this.sql.exec('SELECT board, COUNT(*) AS n FROM scores WHERE game = ? GROUP BY board', game).toArray();
    return { entries: this.rows(game, board, order, 1000).map(r => ({ ...r, created: new Date(r.at).toISOString() })), boards };
  }

  adminDelete(game, id) {
    const cur = this.sql.exec('DELETE FROM scores WHERE game = ? AND id = ?', game, id); cur.toArray();
    const n = cur.rowsWritten;
    return { ok: true, deleted: n };
  }

  adminClear(game, board) {
    const cur = this.sql.exec('DELETE FROM scores WHERE game = ? AND board = ?', game, board); cur.toArray();
    const n = cur.rowsWritten;
    return { ok: true, deleted: n };
  }
}

/* ---------- HTTP side (runs in the Worker, not the Durable Object) ---------- */

function stub(env) { return env.SCORES.get(env.SCORES.idFromName('all')); }

const fmtEntry = e => ({ rank: e.rank, tag: e.tag, icon: e.icon, score: e.score, date: new Date(e.at).toISOString().slice(0, 10) });

export async function scoresApi(request, env, url, { json, sha, today }) {
  if (!env.SCORES) return json({ ok: false, error: 'leaderboard offline' }, 503);
  const parts = url.pathname.split('/').filter(Boolean);   // ['api', 'scores', game?]
  if (parts.length === 2) {
    if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);
    const list = Object.values(GAMES).map(c => ({ slug: c.slug, board: c.board, order: c.order }));
    const tops = await stub(env).summary(list);
    return json({ ok: true, games: Object.values(GAMES).map(c => ({ ...meta(c), top: (tops[c.slug] || []).map(fmtEntry) })) });
  }
  if (parts.length !== 3) return json({ ok: false, error: 'not found' }, 404);
  const c = GAMES[parts[2]];
  if (!c) return json({ ok: false, error: 'no leaderboard for that game' }, 404);

  if (request.method === 'GET') {
    const b = url.searchParams.get('board');
    const board = b && /^[A-Za-z0-9._-]{1,20}$/.test(b) ? b : c.board;
    const top = await stub(env).top(c.slug, board, c.order, TOP);
    return json({ ok: true, game: { ...meta(c), board }, top: top.map(fmtEntry) });
  }

  if (request.method === 'DELETE') {
    const device = url.searchParams.get('device') || '';
    if (c.mode !== 'device' || !/^[a-f0-9]{32}$/.test(device)) return json({ ok: false, error: 'bad request' }, 400);
    return json(await stub(env).leave(c.slug, c.board, device));
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
  if ((request.headers.get('Content-Length') | 0) > 2000) return json({ ok: false, error: 'too long' }, 413);
  let b;
  try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad request' }, 400); }
  if (!b || typeof b !== 'object') return json({ ok: false, error: 'bad request' }, 400);
  if (b.board != null && String(b.board) !== c.board) return json({ ok: false, error: 'this board has been reset, reload the game' }, 409);
  const score = b.score, tag = typeof b.tag === 'string' ? b.tag : '', icon = b.icon, playMs = b.playMs;
  if (!Number.isSafeInteger(score) || score < c.min || score > c.max) return json({ ok: false, error: 'score out of range' }, 400);
  if (!/^[A-Z]{3}$/.test(tag)) return json({ ok: false, error: 'tag must be 3 letters A to Z' }, 400);
  if (BLOCK.has(tag)) return json({ ok: false, error: 'pick a different tag' }, 400);
  if (!Number.isInteger(icon) || icon < 0 || icon >= ICONS) return json({ ok: false, error: 'pick an animal' }, 400);
  let device = null;
  if (c.mode === 'device') {
    device = typeof b.device === 'string' ? b.device : '';
    if (!/^[a-f0-9]{32}$/.test(device)) return json({ ok: false, error: 'bad device' }, 400);
  } else if (!Number.isFinite(playMs) || playMs < c.minPlayMs || playMs > MAX_PLAY_MS) {
    return json({ ok: false, error: 'that run was too short to count' }, 400);
  }
  const day = today();
  const who = await sha((request.headers.get('CF-Connecting-IP') || 'unknown') + '|' + day + '|scores');
  const r = await stub(env).post({ game: c.slug, board: c.board, order: c.order, mode: c.mode, score, tag, icon, device, who, day, rate: c.rate, firstMax: c.firstMax });
  if (!r.ok) return json({ ok: false, error: r.error }, r.status || 400);
  return json({ ok: true, rank: r.rank });
}

export async function scoresAdmin(request, env, url, { json, authed }) {
  if (!env.SCORES || !env.ADMIN_KEY) return json({ ok: false, error: 'admin is not set up yet (needs the ADMIN_KEY secret)' }, 503);
  if (!authed(request, env)) return json({ ok: false, error: 'unauthorised' }, 401);
  const parts = url.pathname.split('/').filter(Boolean);   // ['api', 'admin', 'scores', game?, id?]
  if (parts.length === 3 && request.method === 'GET') return json({ ok: true, games: Object.values(GAMES).map(meta) });
  const c = GAMES[parts[3]];
  if (!c || parts.length > 5) return json({ ok: false, error: 'no leaderboard for that game' }, 404);
  const b = url.searchParams.get('board');
  if (b != null && !/^[A-Za-z0-9._-]{1,20}$/.test(b)) return json({ ok: false, error: 'bad board' }, 400);
  const board = b || c.board;
  if (parts.length === 5) {
    if (request.method !== 'DELETE') return json({ ok: false, error: 'method not allowed' }, 405);
    const id = Number(parts[4]);
    if (!Number.isSafeInteger(id) || id < 1) return json({ ok: false, error: 'bad id' }, 400);
    return json(await stub(env).adminDelete(c.slug, id));
  }
  if (request.method === 'GET') {
    const r = await stub(env).adminList(c.slug, board, c.order);
    return json({ ok: true, game: { ...meta(c), board, current: c.board }, entries: r.entries.map(e => ({ id: e.id, rank: e.rank, tag: e.tag, icon: e.icon, score: e.score, created: e.created })), boards: r.boards });
  }
  if (request.method === 'DELETE') return json(await stub(env).adminClear(c.slug, board));
  return json({ ok: false, error: 'method not allowed' }, 405);
}
