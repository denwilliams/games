/* scores.js: shared leaderboards for games.denw.dev.
 *
 * Include it in a game's page next to /home.js:
 *   <script src="/scores.js" defer></script>
 * Every call is optional and safe: if this script failed to load, guard with window.GameScores
 * (e.g. `window.GameScores && GameScores.submit(...)`). It never blocks or slows the game: the
 * board is fetched with a 3 s timeout, and if that fails a small greyed "Leaderboard offline"
 * note shows instead. Nothing is queued while offline.
 *
 * Run-based games (one row per run):
 *   GameScores.start('slug')                  when a run starts (times the run for the server's
 *                                             minimum-play check)
 *   GameScores.submit('slug', score, opts?)   on game over. If the score makes the top 10, a
 *                                             "Post your score?" panel opens with the table; if
 *                                             not, a small "Top 10" chip shows for a few seconds.
 *                                             opts.playMs overrides the timer from start().
 * Title screens:
 *   <div data-gs-show="slug"></div>           in the title card: becomes the button below
 *                                             (light or dark colours follow the card's background;
 *                                             data-gs-light forces the light-card style).
 *   GameScores.show('slug', container, opts?) adds a "🏆 Top 10" button (with the leader) to
 *                                             container; tapping it opens the table.
 *   GameScores.open('slug')                   opens the table.
 * Never-ending games (mode "device" in /scores-config.json; one row per device that only grows):
 *   GameScores.progress('slug', total, { ask }) call now and then (pause, milestones, every few
 *                                             minutes). With ask:true and the player not asked
 *                                             before, it asks once; after they join it updates
 *                                             quietly. The table has a "Stop posting" button.
 *   show(slug, container, { score: () => total }) lets a player who said "not now" join later.
 * Also: GameScores.close(), GameScores.isOpen().
 *
 * Names are a 3-letter tag (A-Z) plus an animal icon, remembered in localStorage. No free text.
 * Everything is drawn with textContent (never innerHTML from data). The panel sits under the
 * home/reload buttons from /home.js, and keys and taps on it never reach the game.
 */
(function () {
  'use strict';
  if (window.GameScores) return;
  var API = '/api/scores/', TIMEOUT = 3000;
  var ICONS = ['🦊', '🐼', '🐨', '🦘', '🐧', '🦉', '🐸', '🐢', '🦄', '🐶', '🐱', '🐰'];
  var NAMES = ['Fox', 'Panda', 'Koala', 'Kangaroo', 'Penguin', 'Owl', 'Frog', 'Turtle', 'Unicorn', 'Dog', 'Cat', 'Bunny'];
  // Same list as worker/scores.js (the server checks too).
  var BLOCK = ('ASS ARS AZZ BUM CUM CNT COK CUK DIC DIK DIX DCK FAG FAP FCK FKU FUC FUK FUX FUQ ' +
    'HOE JIZ KKK KYS NAZ NGR NIG NIP PIS POO PEE PUS RAP SEX SHT SUK SUX TIT TWT VAG WTF WOP XXX ' +
    'FFS STD DAM DMN GOD HOR PRN SLT CLT GAS KIL DIE').split(' ');
  var FRIENDLY = ['ACE', 'ELF', 'SKY', 'JOY', 'FOX', 'BEE', 'ZIP', 'POP', 'SUN', 'JAM', 'YAY', 'WOW'];
  var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  var LS = { tag: 'games-scoreTag', icon: 'games-scoreIcon', dev: 'games-scoreDevice', join: 'games-scoreJoin-', last: 'games-scoreLast-' };
  var ls = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  var starts = {}, loadedAt = Date.now(), cache = {};
  var dlg = null, chip = null, chipT = 0, keyBlock = null, lastTap = 0;

  /* ---------- data ---------- */
  function okSlug(s) { return typeof s === 'string' && /^[a-z0-9-]{1,40}$/.test(s); }
  function req(path, opts) {
    if (navigator.onLine === false) return Promise.reject(new Error('offline'));
    var ctl = window.AbortController ? new AbortController() : null, t;
    var p = fetch(path, Object.assign({ cache: 'no-store', signal: ctl && ctl.signal }, opts || {})).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'bad response' }; }).then(function (b) { b.status = r.status; return b; });
    });
    var to = new Promise(function (_, rej) { t = setTimeout(function () { if (ctl) ctl.abort(); rej(new Error('timeout')); }, TIMEOUT); });
    return Promise.race([p, to]).then(function (b) { clearTimeout(t); return b; }, function (e) { clearTimeout(t); throw e; });
  }
  function board(slug, fresh) {
    var c = cache[slug];
    if (!fresh && c && Date.now() - c.t < 15000) return Promise.resolve(c.b);
    return req(API + slug).then(function (b) {
      if (!b || !b.ok || !b.game || !Array.isArray(b.top)) throw new Error((b && b.error) || 'offline');
      cache[slug] = { t: Date.now(), b: b }; return b;
    });
  }
  function tag() { var t = ls.get(LS.tag); return t && /^[A-Z]{3}$/.test(t) && BLOCK.indexOf(t) < 0 ? t : FRIENDLY[Math.floor(Math.random() * FRIENDLY.length)]; }
  function icon() { var i = parseInt(ls.get(LS.icon), 10); return i >= 0 && i < ICONS.length ? i : Math.floor(Math.random() * ICONS.length); }
  function device() {
    var d = ls.get(LS.dev);
    if (d && /^[a-f0-9]{32}$/.test(d)) return d;
    var a = new Uint8Array(16); (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : a.forEach(function (_, i) { a[i] = Math.random() * 256; });
    d = Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    ls.set(LS.dev, d); return d;
  }
  function fmt(n, g) { return Number(n).toLocaleString('en') + ((g && g.unit) || ''); }
  function better(a, b, g) { return g.order === 'low' ? a < b : a > b; }
  function qualifies(score, b) { var t = b.top; return t.length < 10 || better(score, t[t.length - 1].score, b.game); }
  function rankFor(score, b) { var r = 1; for (var i = 0; i < b.top.length; i++) if (!better(score, b.top[i].score, b.game)) r++; return r; }

  /* ---------- styles ---------- */
  var css = [
    '#gs-dlg{all:initial;position:fixed;inset:0;z-index:2147482000;display:flex;align-items:center;justify-content:center;box-sizing:border-box;',
    'padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));',
    'background:rgba(8,6,14,.66);font:16px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;color:#f2effa;-webkit-user-select:none;user-select:none;touch-action:manipulation}',
    '@media(max-width:700px){#gs-dlg{padding-top:calc(max(8px,env(safe-area-inset-top)) + 60px)}}',
    '#gs-dlg *{box-sizing:border-box}',
    '#gs-dlg .gs-box{width:min(880px,100%);max-height:100%;overflow:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background:#1f1c2b;border:1px solid #3a3552;border-radius:20px;padding:16px 18px 18px;box-shadow:0 16px 48px rgba(0,0,0,.55)}',
    '#gs-dlg .gs-box.narrow{width:min(460px,100%)}',
    '#gs-dlg .gs-hd{display:flex;align-items:center;gap:10px;margin:0 0 8px}',
    '#gs-dlg .gs-t{flex:1;font-weight:800;font-size:22px;letter-spacing:.01em}',
    '#gs-dlg .gs-cols{display:grid;grid-template-columns:1fr;gap:16px}',
    '@media(min-width:760px){#gs-dlg .gs-cols.two{grid-template-columns:minmax(0,1.05fr) minmax(0,1fr)}}',
    '#gs-dlg .gs-you{margin:0 0 10px;font-size:18px;color:#d9d4ee}',
    '#gs-dlg .gs-you b{color:#ffc83d;font-size:22px}',
    '#gs-dlg .gs-lbl{font-size:14px;color:#a8a2bd;margin:6px 0 4px}',
    '#gs-dlg .gs-tag{display:flex;gap:10px;justify-content:center;margin:0 0 6px}',
    '#gs-dlg .gs-slot{display:flex;flex-direction:column;align-items:center;gap:4px}',
    '#gs-dlg .gs-let{width:64px;height:58px;border-radius:12px;background:#15131f;border:2px solid #3a3552;display:flex;align-items:center;justify-content:center;font:800 36px/1 ui-monospace,Menlo,Consolas,monospace;color:#fff}',
    '#gs-dlg .gs-slot.on .gs-let{border-color:#ffc83d}',
    '#gs-dlg button{all:unset;box-sizing:border-box;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;text-align:center}',
    '#gs-dlg button:focus-visible{outline:3px solid #fff;outline-offset:2px}',
    '#gs-dlg .gs-arr{width:64px;height:46px;border-radius:12px;background:#2b2740;color:#f2effa;font-size:20px;display:flex;align-items:center;justify-content:center}',
    '#gs-dlg .gs-arr:active,#gs-dlg .gs-ic:active{transform:scale(.94)}',
    '#gs-dlg .gs-icons{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:6px;margin:0 0 8px}',
    '#gs-dlg .gs-ic{height:50px;border-radius:12px;background:#2b2740;font-size:28px;display:flex;align-items:center;justify-content:center;border:2px solid transparent}',
    '#gs-dlg .gs-ic[aria-pressed=true]{border-color:#ffc83d;background:#3a3258}',
    '#gs-dlg .gs-row{display:flex;gap:10px;flex-wrap:wrap;margin-top:8px}',
    '#gs-dlg .gs-go,#gs-dlg .gs-no{flex:1 1 140px;min-height:56px;padding:10px 16px;border-radius:999px;font:700 19px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center}',
    '#gs-dlg .gs-go{background:#ffc83d;color:#1a1626}',
    '#gs-dlg .gs-go[disabled]{opacity:.45;cursor:default}',
    '#gs-dlg .gs-no{background:transparent;color:#f2effa;border:1.5px solid #5a547a}',
    '#gs-dlg .gs-x{width:48px;height:48px;border-radius:50%;font-size:26px;color:#c9c3dc;display:flex;align-items:center;justify-content:center;background:#2b2740}',
    '#gs-dlg .gs-msg{min-height:1.4em;margin:6px 0 0;font-size:16px;color:#c9c3dc}',
    '#gs-dlg .gs-msg.err{color:#ff9a8a}#gs-dlg .gs-msg.ok{color:#8be28b}',
    '#gs-dlg .gs-tbl{list-style:none;margin:0;padding:0}',
    '#gs-dlg .gs-tbl li{display:grid;grid-template-columns:2.2em 1.8em 3.4em 1fr;align-items:center;gap:6px;padding:5px 8px;border-radius:10px;font-size:18px;font-variant-numeric:tabular-nums}',
    '#gs-dlg .gs-tbl li:nth-child(odd){background:rgba(255,255,255,.04)}',
    '#gs-dlg .gs-tbl li.me{background:rgba(255,200,61,.2);outline:2px solid #ffc83d}',
    '#gs-dlg .gs-tbl li.ghost{background:rgba(255,200,61,.1);outline:2px dashed rgba(255,200,61,.7)}',
    '#gs-dlg .gs-tbl .r{color:#a8a2bd;text-align:right}',
    '#gs-dlg .gs-tbl .i{font-size:22px;text-align:center}',
    '#gs-dlg .gs-tbl .n{font:700 19px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.06em}',
    '#gs-dlg .gs-tbl .s{text-align:right;font-weight:700}',
    '#gs-dlg .gs-empty{color:#a8a2bd;padding:12px 4px}',
    '#gs-dlg .gs-off{color:#7d7894;padding:14px 4px;font-weight:600}',
    '#gs-dlg .gs-sm{font-size:14px;color:#a8a2bd;margin:8px 0 0}',
    '#gs-dlg .gs-link{font-size:15px;color:#c9c3dc;text-decoration:underline;padding:10px 4px;min-height:44px}',
    '#gs-chip{all:initial;position:fixed;z-index:2147481000;left:50%;transform:translateX(-50%);bottom:max(14px,env(safe-area-inset-bottom));',
    'display:flex;align-items:center;gap:8px;min-height:48px;padding:8px 20px;border-radius:999px;background:rgba(31,28,43,.92);border:1.5px solid #5a547a;color:#f2effa;',
    'font:700 17px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.4);cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;transition:opacity .3s}',
    '#gs-chip.off{color:#8d88a3;background:rgba(31,28,43,.75);border-color:#3a3552;pointer-events:none;cursor:default}',
    '#gs-chip.hide{opacity:0;pointer-events:none}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*){all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;max-width:100%;margin:10px auto 0;padding:8px 18px;border-radius:999px;',
    'background:rgba(255,200,61,.14);border:1.5px solid rgba(255,200,61,.55);color:#fff3cf;font:700 17px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;',
    '-webkit-tap-highlight-color:transparent;touch-action:manipulation;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:none;min-width:0;text-shadow:none}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*):focus-visible{outline:3px solid #fff;outline-offset:2px}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*):active{transform:scale(.97)}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*).off{background:transparent;border-color:rgba(160,155,180,.35);color:#8d88a3;cursor:default;font-weight:600}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*).light{background:rgba(255,190,40,.22);border-color:rgba(160,110,10,.55);color:#4a3000}',
    '.gs-pill:is(#gs-n,*):is(#gs-n,*).light.off{background:transparent;border-color:rgba(80,70,100,.3);color:#857f96}',
    '.gs-wrap{display:flex;justify-content:center;width:100%}'
  ].join('');
  function style() {
    if (document.getElementById('gs-style')) return;
    var s = document.createElement('style'); s.id = 'gs-style'; s.textContent = css; document.head.appendChild(s);
  }
  // Is the first non-transparent background behind e light? (picks the pill's colours)
  function lightBg(e) {
    for (; e && e.nodeType === 1; e = e.parentElement) {
      var m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(e).backgroundColor || '');
      if (m && (m[4] == null || +m[4] > .5)) return (.299 * m[1] + .587 * m[2] + .114 * m[3]) / 255 > .6;
    }
    return false;
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  // Taps act on pointerup (games often cancel touch events, which cancels the click); click stays
  // for keyboards. Our input never reaches the game.
  function tap(e, fn) {
    var down = false;
    e.addEventListener('pointerdown', function (ev) { down = true; ev.stopPropagation(); });
    e.addEventListener('pointerup', function (ev) {
      ev.stopPropagation(); if (!down) return; down = false;
      if (e.disabled) return; lastTap = Date.now(); ev.preventDefault(); fn(ev);
    });
    e.addEventListener('pointercancel', function () { down = false; });
    e.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); if (e.disabled || Date.now() - lastTap < 700) return; fn(ev); });
    ['touchstart', 'mousedown', 'mouseup'].forEach(function (t) { e.addEventListener(t, function (ev) { ev.stopPropagation(); }, { passive: true }); });
    e.addEventListener('touchend', function (ev) { ev.stopPropagation(); if (ev.cancelable) ev.preventDefault(); }, { passive: false });
    e.addEventListener('keydown', function (ev) { ev.stopPropagation(); });
    e.addEventListener('keyup', function (ev) { ev.stopPropagation(); });
  }

  /* ---------- chip (non-blocking note) ---------- */
  function showChip(text, off, onTap, ms) {
    style(); hideChip(true);
    chip = el('button', off ? 'off' : '', text); chip.id = 'gs-chip'; chip.type = 'button';
    if (off) { chip.setAttribute('aria-disabled', 'true'); chip.tabIndex = -1; } else tap(chip, function () { hideChip(); onTap(); });
    document.body.appendChild(chip);
    chipT = setTimeout(function () { hideChip(); }, ms || 3500);
  }
  function hideChip(now) {
    clearTimeout(chipT); if (!chip) return;
    var c = chip; chip = null;
    if (now) c.remove(); else { c.classList.add('hide'); setTimeout(function () { c.remove(); }, 400); }
  }

  /* ---------- table ---------- */
  function table(b, opts) {
    var ol = el('ol', 'gs-tbl'); ol.setAttribute('aria-label', 'Top 10');
    var rows = b.top.slice(0, 10).map(function (e) { return { r: e.rank, i: e.icon, n: e.tag, s: e.score, me: opts.me && e.rank === opts.me }; });
    if (opts.ghost) {
      var at = rankFor(opts.ghost.s, b) - 1;
      rows.splice(at, 0, { r: at + 1, i: opts.ghost.i, n: opts.ghost.n, s: opts.ghost.s, ghost: true });
      for (var k = at + 1; k < rows.length; k++) rows[k].r = k + 1;
      rows = rows.slice(0, 10);
    }
    if (!rows.length) { ol.appendChild(el('li', 'gs-empty', 'No scores yet. Be the first!')); return ol; }
    rows.forEach(function (x) {
      var li = el('li', x.ghost ? 'ghost' : x.me ? 'me' : '');
      li.appendChild(el('span', 'r', x.r + '.'));
      var ic = el('span', 'i', ICONS[x.i] || '?'); ic.setAttribute('aria-label', NAMES[x.i] || 'animal'); li.appendChild(ic);
      li.appendChild(el('span', 'n', x.n));
      li.appendChild(el('span', 's', fmt(x.s, b.game)));
      if (x.ghost) li.setAttribute('aria-label', 'You would be here');
      ol.appendChild(li);
    });
    return ol;
  }

  /* ---------- the panel ---------- */
  function close() {
    if (!dlg) return;
    window.removeEventListener('keydown', keyBlock, true);
    window.removeEventListener('keypress', keyBlock, true);
    var d = dlg; dlg = null;
    if (d._onClose) { try { d._onClose(); } catch (e) {} }
    d.style.visibility = 'hidden'; d.style.pointerEvents = 'none';
    setTimeout(function () { d.remove(); }, 400);   // the click after this tap lands on us, not the game
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  // mode: 'view' (table only), 'post' (a run's score), 'join' (device mode)
  function openPanel(slug, b, mode, score, o) {
    o = o || {};
    style(); close(); hideChip(true);
    var g = b.game, st = { tag: tag().split(''), pos: 0, icon: icon(), posted: false, busy: false };
    var post = mode === 'post' || mode === 'join';
    var d = el('div'); d.id = 'gs-dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'Leaderboard: ' + g.name);
    var box = el('div', 'gs-box' + (post ? '' : ' narrow')); d.appendChild(box);
    var hd = el('div', 'gs-hd'); hd.appendChild(el('span', 'gs-t', '🏆 ' + g.name));
    var x = el('button', 'gs-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); tap(x, close); hd.appendChild(x);
    box.appendChild(hd);
    var cols = el('div', 'gs-cols' + (post ? ' two' : '')); box.appendChild(cols);
    var left = el('div'), right = el('div'), msg = el('p', 'gs-msg'); msg.setAttribute('role', 'status');
    var tblBox = el('div');
    function drawTable(me) { tblBox.replaceChildren(table(b, { me: me, ghost: post && !st.posted ? { s: score, i: st.icon, n: st.tag.join('') } : null })); }

    if (post) {
      cols.appendChild(left);
      var you = el('p', 'gs-you');
      if (mode === 'join') {
        you.appendChild(document.createTextNode('Put your total on the board? '));
        you.appendChild(el('b', '', fmt(score, g)));
        you.appendChild(el('span', 'gs-sm', ' It keeps itself up to date while you play.'));
      } else {
        you.appendChild(document.createTextNode('You scored '));
        you.appendChild(el('b', '', fmt(score, g)));
        you.appendChild(document.createTextNode(' · that would be #' + rankFor(score, b) + '! Post it?'));
      }
      left.appendChild(you);
      left.appendChild(el('div', 'gs-lbl', 'Your 3 letters'));
      var tagRow = el('div', 'gs-tag'), slots = [];
      [0, 1, 2].forEach(function (i) {
        var s = el('div', 'gs-slot'), up = el('button', 'gs-arr', '▲'), let_ = el('div', 'gs-let'), dn = el('button', 'gs-arr', '▼');
        up.type = dn.type = 'button'; up.setAttribute('aria-label', 'Letter ' + (i + 1) + ' up'); dn.setAttribute('aria-label', 'Letter ' + (i + 1) + ' down');
        tap(up, function () { spin(i, -1); }); tap(dn, function () { spin(i, 1); });
        let_.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); st.pos = i; sync(); });
        s.append(up, let_, dn); tagRow.appendChild(s); slots.push({ s: s, l: let_ });
      });
      left.appendChild(tagRow);
      left.appendChild(el('div', 'gs-lbl', 'Pick your animal'));
      var icons = el('div', 'gs-icons'), icBtns = [];
      ICONS.forEach(function (e, i) {
        var bt = el('button', 'gs-ic', e); bt.type = 'button'; bt.setAttribute('aria-label', NAMES[i]);
        tap(bt, function () { st.icon = i; sync(); }); icons.appendChild(bt); icBtns.push(bt);
      });
      left.appendChild(icons);
      var row = el('div', 'gs-row'), go = el('button', 'gs-go', mode === 'join' ? 'Join' : 'Post score'), no = el('button', 'gs-no', 'Not now');
      go.type = no.type = 'button';
      tap(go, send); tap(no, close);
      // Device mode asks once: closing the prompt any way without joining counts as "not now".
      if (mode === 'join') d._onClose = function () { if (!st.posted) ls.set(LS.join + slug, '0'); };
      row.append(go, no); left.appendChild(row); left.appendChild(msg);
      left.appendChild(el('p', 'gs-sm', 'Only your 3 letters, animal and score are shown. Posting is optional.'));
    }
    cols.appendChild(right);
    right.appendChild(tblBox);
    if (o.extra) right.appendChild(o.extra);
    drawTable(null);

    function spin(i, dir) { if (st.posted) return; st.pos = i; st.tag[i] = A[(A.indexOf(st.tag[i]) + dir + 26) % 26]; sync(); }
    function bad() { return BLOCK.indexOf(st.tag.join('')) >= 0; }
    function sync() {
      if (!post) return;
      slots.forEach(function (o, i) { o.l.textContent = st.tag[i]; o.s.classList.toggle('on', i === st.pos && !st.posted); });
      icBtns.forEach(function (bt, i) { bt.setAttribute('aria-pressed', i === st.icon ? 'true' : 'false'); });
      go.disabled = st.busy || st.posted || bad();
      if (bad()) { msg.textContent = 'Pick different letters.'; msg.className = 'gs-msg err'; }
      else if (!st.busy && !st.posted && msg.className.indexOf('err') >= 0 && msg.textContent === 'Pick different letters.') { msg.textContent = ''; msg.className = 'gs-msg'; }
      if (!st.posted) drawTable(null);
    }
    function send() {
      if (st.busy || st.posted || bad()) return;
      var t = st.tag.join('');
      st.busy = true; msg.textContent = 'Posting…'; msg.className = 'gs-msg'; sync();
      ls.set(LS.tag, t); ls.set(LS.icon, String(st.icon));
      var body = { score: score, tag: t, icon: st.icon, board: g.board };
      if (mode === 'join') body.device = device(); else body.playMs = playMs(slug, o.playMs);
      req(API + slug, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) {
        st.busy = false;
        if (!r.ok) { msg.textContent = "Couldn't post: " + (r.error || 'something went wrong') + '.'; msg.className = 'gs-msg err'; sync(); return; }
        st.posted = true;
        if (mode === 'join') { ls.set(LS.join + slug, '1'); ls.set(LS.last + slug, JSON.stringify({ s: score, t: Date.now() })); }
        msg.textContent = r.rank ? 'Posted! You are #' + r.rank + '.' : 'Posted!'; msg.className = 'gs-msg ok';
        go.textContent = 'Posted ✓'; no.textContent = 'Done';
        sync();
        board(slug, true).then(function (nb) { b = nb; drawTable(r.rank); }, function () { drawTable(null); });
      }, function () {
        st.busy = false; msg.textContent = 'Leaderboard offline. Not posted.'; msg.className = 'gs-msg err'; sync();
      });
    }

    // Keys: letters type the tag, arrows move/spin, Enter posts, Escape closes. None reach the game.
    keyBlock = function (e) {
      if (!dlg) return;
      e.stopPropagation();
      if (e.type !== 'keydown') return;
      var k = e.key;
      if (k === 'Escape' || k === 'Esc') { e.preventDefault(); close(); return; }
      if (k === 'Tab' || ((k === 'Enter' || k === ' ') && document.activeElement && d.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON')) return;
      e.preventDefault();
      if (!post || st.posted) { if (k === 'Enter') close(); return; }
      if (/^[a-z]$/i.test(k) && !e.ctrlKey && !e.metaKey && !e.altKey) { st.tag[st.pos] = k.toUpperCase(); st.pos = Math.min(2, st.pos + 1); sync(); }
      else if (k === 'Backspace') { st.pos = Math.max(0, st.pos - 1); sync(); }
      else if (k === 'ArrowLeft') { st.pos = Math.max(0, st.pos - 1); sync(); }
      else if (k === 'ArrowRight') { st.pos = Math.min(2, st.pos + 1); sync(); }
      else if (k === 'ArrowUp') spin(st.pos, -1);
      else if (k === 'ArrowDown') spin(st.pos, 1);
      else if (k === 'Enter') send();
    };
    window.addEventListener('keydown', keyBlock, true);
    window.addEventListener('keypress', keyBlock, true);
    // Taps on the backdrop close it; nothing underneath gets them.
    ['pointerdown', 'pointerup', 'pointermove', 'touchstart', 'touchend', 'touchmove', 'mousedown', 'mouseup', 'click', 'wheel'].forEach(function (t) {
      d.addEventListener(t, function (e) {
        e.stopPropagation();
        if (e.target === d && t === 'click' && Date.now() - lastTap > 700 && !st.busy) close();
      }, { passive: true });
    });
    dlg = d;
    document.body.appendChild(d);
    sync();
    var f = post ? box.querySelector('.gs-go') : x; if (f && f.focus) f.focus({ preventScroll: true });
    return d;
  }

  function playMs(slug, given) {
    if (typeof given === 'number' && isFinite(given)) return Math.max(0, Math.round(given));
    return Math.round(starts[slug] != null ? performance.now() - starts[slug] : Date.now() - loadedAt);
  }

  function offlinePanel(slug, name) {
    // Only for an explicit tap (title button): a greyed panel so the tap isn't ignored.
    showChip('Leaderboard offline', true, null, 3000);
  }

  /* ---------- public API ---------- */
  var GS = {
    start: function (slug) { if (okSlug(slug)) starts[slug] = performance.now(); },

    submit: function (slug, score, opts) {
      opts = opts || {};
      if (!okSlug(slug) || typeof score !== 'number' || !isFinite(score)) return;
      score = Math.round(score);
      var ms = playMs(slug, opts.playMs);
      board(slug, true).then(function (b) {
        if (b.game.mode !== 'run') return;
        if (score >= 1 && qualifies(score, b)) openPanel(slug, b, 'post', score, { playMs: ms });
        else showChip('🏆 See the top 10', false, function () { GS.open(slug); }, 6000);
      }, function () { showChip('Leaderboard offline', true, null, 3500); });
    },

    open: function (slug, opts) {
      if (!okSlug(slug)) return;
      opts = opts || {};
      board(slug, true).then(function (b) {
        if (b.game.mode === 'device') {
          var joined = ls.get(LS.join + slug) === '1', sc = typeof opts.score === 'function' ? opts.score() : opts.score;
          if (!joined && typeof sc === 'number' && sc >= 1) { openPanel(slug, b, 'join', Math.floor(sc)); return; }
          if (joined) {
            var w = el('div'), lk = el('button', 'gs-link', 'Stop posting my total (and take it off the board)'); lk.type = 'button';
            w.appendChild(el('p', 'gs-sm', 'Your total updates by itself while you play.'));
            tap(lk, function () {
              ls.set(LS.join + slug, '0'); ls.del(LS.last + slug);
              lk.disabled = true; lk.textContent = 'Removing…';
              req(API + slug + '?device=' + device(), { method: 'DELETE' }).then(function () { lk.textContent = 'Done: you are off the board.'; cache[slug] = null; },
                function () { lk.textContent = 'Stopped posting. (Offline, so the old entry stays for now.)'; });
            });
            w.appendChild(lk);
            openPanel(slug, b, 'view', 0, { extra: w }); return;
          }
        }
        openPanel(slug, b, 'view', 0);
      }, function () { offlinePanel(slug); });
    },

    show: function (slug, container, opts) {
      if (!okSlug(slug) || !container) return;
      opts = opts || {}; style();
      if (opts.light == null) opts.light = lightBg(container);
      var old = container.querySelector('.gs-wrap'); if (old) old.remove();
      var wrap = el('div', 'gs-wrap'), b = el('button', 'gs-pill' + (opts.light ? ' light' : ''), '🏆 Top 10'); b.type = 'button';
      wrap.appendChild(b); container.appendChild(wrap);
      tap(b, function () { if (!b.classList.contains('off')) GS.open(slug, opts); });
      board(slug).then(function (r) {
        var t = r.top[0];
        b.textContent = t ? '🏆 Top 10 · ' + (ICONS[t.icon] || '') + ' ' + t.tag + ' ' + fmt(t.score, r.game) : '🏆 Top 10 · be the first!';
      }, function () { b.textContent = 'Leaderboard offline'; b.classList.add('off'); b.setAttribute('aria-disabled', 'true'); });
      return wrap;
    },

    // Device mode: quiet updates once joined; asks once (ask:true) if never asked.
    progress: function (slug, total, opts) {
      opts = opts || {};
      if (!okSlug(slug) || typeof total !== 'number' || !isFinite(total) || total < 1 || dlg) return;
      total = Math.floor(total);
      var j = ls.get(LS.join + slug);
      if (j === '0') return;
      if (j !== '1') {
        if (!opts.ask || navigator.onLine === false) return;
        board(slug, true).then(function (b) { if (b.game.mode === 'device' && !dlg && ls.get(LS.join + slug) == null) openPanel(slug, b, 'join', total); }, function () {});
        return;
      }
      var last = null; try { last = JSON.parse(ls.get(LS.last + slug) || 'null'); } catch (e) {}
      var gap = opts.ask ? 50000 : 150000;
      if (last && (total <= last.s || Date.now() - last.t < gap)) return;
      req(API + slug, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ score: total, tag: tag(), icon: icon(), device: device() }) })
        .then(function (r) { if (r.ok) { ls.set(LS.last + slug, JSON.stringify({ s: total, t: Date.now() })); cache[slug] = null; } }, function () {});
    },

    close: close,
    isOpen: function () { return !!dlg; },
    ICONS: ICONS.slice()
  };
  window.GameScores = GS;

  // Title screens can just hold <div data-gs-show="slug"></div>: it becomes the Top 10 button.
  function auto() { Array.prototype.forEach.call(document.querySelectorAll('[data-gs-show]'), function (e) { GS.show(e.getAttribute('data-gs-show'), e, { light: e.hasAttribute('data-gs-light') || undefined }); }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto); else auto();
})();
