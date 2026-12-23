/* home.js: shared "back to all games" button for games.denw.dev.
 *
 * Include it in every game's page (after the game's own <head> links is fine):
 *   <script src="/home.js" defer></script>
 * It adds a small round home button (48px) in a screen corner, inside the safe-area insets,
 * and registers the site's service worker (/sw.js) so the installed app works offline.
 * window.gamesHomeLink is set to "/" for games that want their own "Games" links.
 *
 * Position: put data-pos on the script tag to move the button off a game's HUD or controls:
 *   data-pos="top-left" (default) | "top-right" | "top-center"
 *          | "bottom-left" | "bottom-right" | "bottom-center"
 * For finer tweaks a game can style the button itself with a selector stronger than
 * "#games-home", e.g. `html #games-home { top: 70px }`.
 *
 * Confirming mid-run: a game may define
 *   window.gameHome = {
 *     inRun:  () => boolean,  // true while a run is in progress that leaving would end
 *     pause:  () => void,     // optional: pause the game (called before the confirm shows)
 *     resume: () => void,     // optional: called on "Keep playing". Leave it out if pause()
 *   };                        //   opens the game's own pause screen, so the player resumes there.
 * On tap: if gameHome.inRun() is true, the game is paused and a confirm dialog asks
 * "Leave this game?" (Keep playing / Back to games). Otherwise it goes straight to "/".
 * While the dialog is open, keydown events do not reach the game.
 *
 * Reload: the installed iPad app has no reload button, so home.js adds one.
 *   - A round reload button sits just below the home button, shown only while no run is in
 *     progress (title and game-over screens), so it can't be hit mid-game.
 *   - Mid-run, the home button's dialog also offers "Reload game".
 *   - window.gamesReload() does the work: it asks the service worker to update, drops the
 *     cached pages (not the CDN/font cache, and never localStorage, so best scores and saved
 *     settings are kept), then reloads the page from the network.
 */
(function () {
  'use strict';
  var HOME = '/';
  window.gamesHomeLink = HOME;

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    var reg = function () { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {}); };
    if (document.readyState === 'complete') reg(); else window.addEventListener('load', reg);
  }

  var script = document.currentScript || document.querySelector('script[src$="/home.js"]');
  var pos = (script && script.getAttribute('data-pos')) || 'top-left';
  if (!/^(top|bottom)-(left|right|center)$/.test(pos)) pos = 'top-left';

  var css = [
    '#games-home{all:initial;box-sizing:border-box;position:fixed;z-index:2147483000;width:48px;height:48px;border-radius:50%;',
    'display:flex;align-items:center;justify-content:center;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;',
    'background:rgba(20,18,28,.5);border:1.5px solid rgba(255,255,255,.35);color:#fff;opacity:.72;',
    '-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);box-shadow:0 2px 8px rgba(0,0,0,.25);transition:opacity .15s,transform .1s;',
    '-webkit-user-select:none;user-select:none}',
    '#games-home:hover,#games-home:focus-visible{opacity:1}',
    '#games-home:focus-visible{outline:3px solid #ffc83d;outline-offset:2px}',
    '#games-home:active{transform:scale(.92);opacity:1}',
    '#games-home svg,#games-reload svg{width:24px;height:24px;display:block;pointer-events:none}',
    '#games-reload{all:initial;box-sizing:border-box;position:fixed;z-index:2147483000;width:48px;height:48px;border-radius:50%;',
    'display:none;align-items:center;justify-content:center;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;',
    'background:rgba(20,18,28,.5);border:1.5px solid rgba(255,255,255,.35);color:#fff;opacity:.72;',
    '-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);box-shadow:0 2px 8px rgba(0,0,0,.25);-webkit-user-select:none;user-select:none}',
    '#games-reload.on{display:flex}',
    '#games-reload:hover,#games-reload:focus-visible{opacity:1}',
    '#games-reload:focus-visible{outline:3px solid #ffc83d;outline-offset:2px}',
    '#games-reload:active{transform:scale(.92);opacity:1}',
    '#games-reload.spin svg{animation:gh-spin .8s linear infinite}',
    '@keyframes gh-spin{to{transform:rotate(360deg)}}',
    '#games-reload[data-pos^=top]{top:calc(max(8px,env(safe-area-inset-top)) + 56px)}',
    '#games-reload[data-pos^=bottom]{bottom:calc(max(8px,env(safe-area-inset-bottom)) + 56px)}',
    '#games-reload[data-pos$=left]{left:max(8px,env(safe-area-inset-left))}',
    '#games-reload[data-pos$=right]{right:max(8px,env(safe-area-inset-right))}',
    '#games-reload[data-pos$=center]{left:50%;margin-left:-24px}',
    '#games-home[data-pos^=top]{top:max(8px,env(safe-area-inset-top))}',
    '#games-home[data-pos^=bottom]{bottom:max(8px,env(safe-area-inset-bottom))}',
    '#games-home[data-pos$=left]{left:max(8px,env(safe-area-inset-left))}',
    '#games-home[data-pos$=right]{right:max(8px,env(safe-area-inset-right))}',
    '#games-home[data-pos$=center]{left:50%;margin-left:-24px}',
    '#games-home-dlg{all:initial;position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;',
    'background:rgba(8,6,14,.6);padding:20px;box-sizing:border-box;font:17px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}',
    '#games-home-dlg .gh-box{box-sizing:border-box;max-width:360px;width:100%;background:#1f1c2b;color:#f2effa;border:1px solid #34304a;',
    'border-radius:16px;padding:22px 20px 18px;box-shadow:0 12px 40px rgba(0,0,0,.5);text-align:center}',
    '#games-home-dlg .gh-t{font-weight:700;font-size:20px;margin:0 0 6px}',
    '#games-home-dlg .gh-p{margin:0 0 18px;color:#c9c3dc}',
    '#games-home-dlg .gh-row{display:flex;gap:10px;flex-wrap:wrap}',
    '#games-home-dlg button{all:initial;box-sizing:border-box;flex:1 1 130px;min-height:48px;padding:10px 14px;border-radius:12px;cursor:pointer;',
    'font:600 17px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;text-align:center;-webkit-tap-highlight-color:transparent;touch-action:manipulation}',
    '#games-home-dlg .gh-keep{background:#ffc83d;color:#1a1626}',
    '#games-home-dlg .gh-leave{background:transparent;color:#f2effa;border:1.5px solid #5a547a}',
    '#games-home-dlg .gh-reload{all:initial;display:inline-block;margin-top:14px;color:#c9c3dc;font:500 15px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;',
    'text-decoration:underline;cursor:pointer;padding:10px;min-height:44px;box-sizing:border-box}',
    '#games-home-dlg button:focus-visible{outline:3px solid #fff;outline-offset:2px}',
    '#games-home-dlg button:active{transform:scale(.97)}'
  ].join('');

  var HOUSE = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M3.5 11 12 4l8.5 7"/><path d="M6 9.5V20h4.5v-5.5h3V20H18V9.5"/></svg>';
  var ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/></svg>';

  var btn, rbtn, dlg, lastTap = 0, blockKeys = null;

  function go() { location.href = HOME; }

  function reload() {
    var done = false, finish = function () { if (done) return; done = true; location.reload(); };
    setTimeout(finish, 2500); // never leave the player waiting if something hangs
    var jobs = [];
    try {
      if ('serviceWorker' in navigator) jobs.push(navigator.serviceWorker.getRegistration('/').then(function (r) { return r && r.update(); }).catch(function () {}));
      if (window.caches) jobs.push(caches.keys().then(function (keys) {
        return Promise.all(keys.filter(function (k) { return /^games-core-/.test(k); }).map(function (k) { return caches.delete(k); }));
      }).catch(function () {}));
    } catch (e) {}
    Promise.all(jobs).then(finish, finish);
  }
  window.gamesReload = reload;

  function inRun() {
    var g = window.gameHome;
    try { return !!(g && typeof g.inRun === 'function' && g.inRun()); } catch (e) { return false; }
  }

  function activate() {
    if (dlg) return;
    if (!inRun()) { go(); return; }
    try { if (typeof window.gameHome.pause === 'function') window.gameHome.pause(); } catch (e) {}
    openDialog();
  }

  function openDialog() {
    dlg = document.createElement('div');
    dlg.id = 'games-home-dlg';
    dlg.setAttribute('role', 'alertdialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('aria-labelledby', 'games-home-t');
    dlg.setAttribute('aria-describedby', 'games-home-p');
    dlg.innerHTML = '<div class="gh-box"><p class="gh-t" id="games-home-t">Leave this game?</p>' +
      '<p class="gh-p" id="games-home-p">Your current run will end.</p>' +
      '<div class="gh-row"><button type="button" class="gh-keep">Keep playing</button>' +
      '<button type="button" class="gh-leave">Back to games</button></div>' +
      '<button type="button" class="gh-reload">Reload game (gets the latest version)</button></div>';
    var keep = dlg.querySelector('.gh-keep'), leave = dlg.querySelector('.gh-leave');
    tapHandler(keep, function () { closeDialog(true); });
    tapHandler(leave, go);
    tapHandler(dlg.querySelector('.gh-reload'), reload);
    // Taps on the dimmed backdrop keep playing; nothing underneath gets them.
    ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].forEach(function (t) {
      dlg.addEventListener(t, function (e) {
        e.stopPropagation();
        if (e.target === dlg && t === 'click' && Date.now() - lastTap > 700) closeDialog(true);
      });
    });
    // Keyboard: Escape keeps playing, Tab stays in the dialog, and keys don't reach the game.
    blockKeys = function (e) {
      if (!dlg) return;
      if (e.type === 'keydown') {
        if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); closeDialog(true); }
        else if (e.key === 'Tab') {
          e.preventDefault();
          (document.activeElement === keep ? leave : keep).focus();
        } else if (!dlg.contains(document.activeElement)) { keep.focus(); }
      }
      e.stopPropagation();
      if (e.target && dlg && !dlg.contains(e.target) && e.type !== 'keyup') e.preventDefault();
    };
    window.addEventListener('keydown', blockKeys, true);
    window.addEventListener('keypress', blockKeys, true);
    document.body.appendChild(dlg);
    keep.focus();
  }

  function closeDialog(resume) {
    if (!dlg) return;
    window.removeEventListener('keydown', blockKeys, true);
    window.removeEventListener('keypress', blockKeys, true);
    // Hide now, remove a moment later, so the click that follows this tap lands on the
    // (hidden) dialog and not on whatever game button sits underneath.
    var old = dlg; dlg = null;
    old.style.visibility = 'hidden'; old.style.pointerEvents = 'none';
    setTimeout(function () { old.remove(); }, 500);
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    if (resume) { try { if (window.gameHome && typeof window.gameHome.resume === 'function') window.gameHome.resume(); } catch (e) {} }
  }

  // Games often cancel touch events (which also cancels the click), so act on pointerup and
  // keep click for keyboard/assistive activation. Input on our controls never reaches the game.
  function tapHandler(el, fn) {
    var downOn = false;
    el.addEventListener('pointerdown', function (e) { downOn = true; e.stopPropagation(); });
    el.addEventListener('pointerup', function (e) {
      e.stopPropagation();
      if (!downOn) return; downOn = false;
      lastTap = Date.now(); e.preventDefault(); fn();
    });
    el.addEventListener('pointercancel', function () { downOn = false; });
    el.addEventListener('click', function (e) {
      e.stopPropagation(); e.preventDefault();
      if (Date.now() - lastTap < 700) return;
      fn();
    });
    ['touchstart', 'mousedown', 'mouseup'].forEach(function (t) {
      el.addEventListener(t, function (e) { e.stopPropagation(); }, { passive: true });
    });
    // Cancelling touchend stops the browser's follow-up click, which could otherwise land on
    // the game once our dialog has gone.
    el.addEventListener('touchend', function (e) { e.stopPropagation(); if (e.cancelable) e.preventDefault(); }, { passive: false });
  }

  function mount() {
    if (document.getElementById('games-home')) return;
    var style = document.createElement('style');
    style.id = 'games-home-style';
    style.textContent = css;
    document.head.appendChild(style);
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'games-home';
    btn.setAttribute('data-pos', pos);
    btn.setAttribute('aria-label', 'Back to all games');
    btn.title = 'All games';
    btn.innerHTML = HOUSE;
    tapHandler(btn, function () { btn.blur(); activate(); });
    // Keyboard Space/Enter on a focused button must not also drive the game.
    btn.addEventListener('keydown', function (e) { e.stopPropagation(); });
    btn.addEventListener('keyup', function (e) { e.stopPropagation(); });
    document.body.appendChild(btn);

    rbtn = document.createElement('button');
    rbtn.type = 'button';
    rbtn.id = 'games-reload';
    rbtn.setAttribute('data-pos', pos);
    rbtn.setAttribute('aria-label', 'Reload to get the latest version');
    rbtn.title = 'Reload (get the latest version)';
    rbtn.innerHTML = ARROW;
    tapHandler(rbtn, function () { rbtn.classList.add('spin'); reload(); });
    rbtn.addEventListener('keydown', function (e) { e.stopPropagation(); });
    rbtn.addEventListener('keyup', function (e) { e.stopPropagation(); });
    document.body.appendChild(rbtn);
    var sync = function () { rbtn.classList.toggle('on', !inRun() && !dlg); };
    sync(); setInterval(sync, 400);
  }

  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
