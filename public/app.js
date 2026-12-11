/* Prem Auction client */
(function () {
  const R = window.BIDXI_RULES;
  const SIM = window.BIDXI_SIM;
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');

  // ---------- small helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LS = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* private mode */ } },
  };
  const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const surname = (n) => { const parts = String(n).split(' '); return parts.length > 1 ? parts.slice(1).join(' ') : n; };
  let toastTimer;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 2600);
  }
  // The game server: this site, or another address when the page is hosted as a static site.
  const SERVER = String(window.PREM_SERVER || '').replace(/\/+$/, '');
  async function api(path, body) {
    const opts = { headers: { 'x-session': session || '' } };
    if (body) { opts.method = 'POST'; opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(SERVER + path, opts);
    return r.json();
  }

  // ---------- client state ----------
  let token = LS.get('bidxi-token');
  if (!token) { token = randomToken(); LS.set('bidxi-token', token); }
  let session = LS.get('bidxi-session');
  let profile = null; // { id, name } when signed in
  let guest = LS.get('bidxi-guest') === '1';
  let roster = [];
  let BYID = {};
  let ALL = [];
  let state = null;
  let myId = null;
  let clockOffset = 0, synced = false;
  let lastHTML = '';
  let pitch = null;
  // The pitch canvas and goal flash live outside the re-rendered HTML so animations survive updates.
  const pitchWrap = document.createElement('div');
  pitchWrap.className = 'canvaswrap';
  pitchWrap.innerHTML = '<canvas id="pitch"></canvas><div class="goalflash" id="goalflash"></div>';
  const pitchCanvas = pitchWrap.querySelector('canvas');
  const flashEl = pitchWrap.querySelector('#goalflash');
  const ui = {
    view: location.hash === '#leaderboard' ? 'leaderboard' : 'home',
    id: { step: 'choose' },
    selSlot: null,
    watch: null,
    watchMd: -1,
    seenLot: null,
    goalsSeen: {},
    flash: null,
    joinCode: (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 4),
  };
  // Arrived from an invite link: joining that room is the main action, not creating one.
  const INVITE = /^[A-Z0-9]{4}$/.test(ui.joinCode) ? ui.joinCode : '';
  const serverNow = () => Date.now() + clockOffset;
  const me = () => state && state.managers.find((m) => m.id === myId);
  const mgr = (id) => state && state.managers.find((m) => m.id === id);
  const P = (id) => BYID[id];

  // ---------- socket ----------
  const socket = SERVER ? io(SERVER, { transports: ['websocket', 'polling'] }) : io({ transports: ['websocket', 'polling'] });
  let connected = false;
  socket.on('connect', () => {
    connected = true;
    const code = LS.get('bidxi-room');
    if (code) {
      socket.emit('resume', { code, token, name: LS.get('bidxi-nick') || (profile ? profile.name : '') }, (r) => {
        if (r && r.error) { LS.del('bidxi-room'); state = null; if (ui.view === 'game') { ui.view = 'home'; render(); } }
      });
    }
    render();
  });
  socket.on('disconnect', () => { connected = false; pending = null; render(); });
  if (window.PREM_CHAT) window.PREM_CHAT.init({ socket, inGame: () => ui.view === 'game' && !!state, myId: () => myId });
  socket.on('joined', ({ code, id, spectator }) => {
    myId = id;
    if (spectator && !ui.spectator) toast("This game has already started. You're watching.");
    ui.spectator = !!spectator;
    lastHTML = '';
    LS.set('bidxi-room', code);
    ui.wantColor = !spectator && LS.get('bidxi-color');
    ui.view = 'game';
    history.replaceState(null, '', '/');
  });
  socket.on('kicked', () => {
    LS.del('bidxi-room');
    state = null; myId = null;
    ui.view = 'home';
    toast('The host removed you from the game.');
    render();
  });
  socket.on('state', (s) => {
    // The quickest update gives the truest clock: a slow one must not make the countdown jump.
    const off = s.now - Date.now();
    clockOffset = synced && Math.abs(off - clockOffset) < 2000 ? Math.max(off, clockOffset - 5) : off;
    synced = true;
    state = s;
    holdMine();
    for (const [id, p] of Object.entries(s.extraPlayers || {})) BYID[id] = p;
    // Ask for the colour picked last time, once, if nobody in this lobby has it.
    if (ui.wantColor) {
      if (s.phase === 'lobby' && R.COLORS.includes(ui.wantColor) && !s.managers.some((x) => x.color === ui.wantColor)) act('color', { color: ui.wantColor });
      ui.wantColor = null;
    }
    // Wait for the player list before drawing a game: team ratings and the pitch are worked out
    // (and cached) from it, so drawing early would show wrong numbers after a reload.
    if (ui.view === 'game' && ALL.length) render();
  });
  function act(type, data) {
    const mine = type === 'bid' || type === 'skip' ? pending : null;
    socket.emit('act', { type, data }, (r) => {
      if (r && r.error) toast(r.error);
      if (!mine || pending !== mine) return;
      // Accepted: every update from here on includes it. Refused: put the real price back at once.
      pending = null;
      const a = state && state.auction;
      if (r && r.error && a && a.lot && a.lot.lotNo === mine.lotNo && a.lot.state === 'open') { a.lot = mine.real; render(); }
    });
  }
  // Your own bid (or "I'm out") is drawn the moment it is pressed and stays until the server answers.
  // Updates that were already on their way don't know about it yet; without this they would flash the
  // old price and colour back for a moment.
  let pending = null;
  const copyLot = (lot) => ({ ...lot, skipped: [...lot.skipped], bids: [...(lot.bids || [])] });
  function drawMine(lot) {
    if (pending.skip) {
      if (!lot.skipped.includes(myId)) lot.skipped.push(myId);
      if (lot.leader === myId) { lot.leader = null; lot.bid = 0; } // passing on first refusal
      return;
    }
    lot.bid = pending.amount;
    lot.leader = myId;
    lot.skipped = lot.skipped.filter((x) => x !== myId);
    lot.endsAt = Math.max(lot.endsAt, pending.endsAt);
    lot.closing = false;
    lot.bids = [...(lot.bids || []), { id: myId, amount: pending.amount, at: serverNow() }];
  }
  function pressed(lot, what) {
    pending = { lotNo: lot.lotNo, real: copyLot(lot), endsAt: serverNow() + state.settings.timer * 1000, ...what };
    drawMine(lot);
  }
  function holdMine() {
    if (!pending) return;
    const lot = state.auction && state.auction.lot, m = me();
    if (!lot || !m || lot.lotNo !== pending.lotNo || lot.state !== 'open' || (lot.leader === myId && !pending.skip)) { pending = null; return; }
    pending.real = copyLot(lot);
    if (!pending.skip && lot.bid >= pending.amount) {
      // Somebody got in first. A +1/+5/+10 pressed at the same moment still tops it by $1; others lose.
      if (!pending.step || lot.bid >= m.maxBid) return;
      pending.amount = lot.bid + 1;
    }
    drawMine(lot);
  }
  // A press during the card's short reveal is sent the instant bidding opens, not thrown away.
  function sendWhenOpen(lot, type, data) {
    const wait = lot.opensAt - serverNow(), no = lot.lotNo;
    if (wait <= 0) return act(type, data);
    setTimeout(() => { const cur = state.auction && state.auction.lot; if (cur && cur.lotNo === no && cur.state === 'open') act(type, data); }, wait + 20);
  }
  // Show a bid the moment it is pressed, then send it.
  function placeBid(lot, amount, data) {
    pressed(lot, { amount, step: !data.kind });
    render();
    sendWhenOpen(lot, 'bid', data);
  }

  // ---------- data ----------
  // A free server sleeps when nobody has played for a while and takes up to a minute to start.
  // Until it answers, show a clear "waking up" screen instead of a page that looks broken.
  async function waitForServer() {
    const t0 = Date.now();
    let tick = null;
    const slow = setTimeout(() => {
      ui.waking = t0; render();
      tick = setInterval(() => {
        const secs = Math.round((Date.now() - t0) / 1000);
        const el = document.querySelector('[data-wake]'); if (el) el.textContent = secs + 's';
        if (secs >= 90 && !ui.wakeSlow) { ui.wakeSlow = true; render(); }
      }, 500);
    }, 1200);
    // The live connection coming up also counts as awake.
    const viaSocket = new Promise((res) => { if (socket.connected) res(); else socket.once('connect', res); });
    let up = false;
    viaSocket.then(() => { up = true; });
    while (!up) {
      try {
        const c = new AbortController();
        const to = setTimeout(() => c.abort(), 15000);
        viaSocket.then(() => c.abort());
        const r = await fetch(SERVER + '/healthz?t=' + Date.now(), { signal: c.signal, cache: 'no-store' });
        clearTimeout(to);
        if (r.ok) break;
      } catch (e) { /* still asleep */ }
      if (!up) await Promise.race([viaSocket, new Promise((res) => setTimeout(res, 1500))]);
    }
    clearTimeout(slow);
    if (tick) clearInterval(tick);
    if (ui.waking) { ui.waking = null; ui.wakeSlow = false; if (!socket.connected) socket.connect(); }
  }
  function renderWaking() {
    setApp(`<header class="topbar"><div class="wordmark">PREM <span class="xi">AUCTION</span></div></header>
      <section class="panel waking"><div class="spinner" aria-hidden="true"></div>
        <h2>Waking up the game server</h2>
        <p class="muted">Nobody has played for a while, so the server went to sleep. It takes about 30 to 60 seconds to start, then the game opens by itself.</p>
        <p class="faint">Waiting <b class="num" data-wake>${Math.round((Date.now() - ui.waking) / 1000)}s</b></p>
        ${ui.wakeSlow ? '<p class="muted">This is taking longer than usual.</p><button class="btn primary" onclick="location.reload()">Refresh the page</button>' : ''}</section>`);
  }
  async function boot() {
    render();
    await waitForServer();
    try {
      ALL = await (await fetch(SERVER + '/api/players')).json();
      for (const p of ALL) BYID[p.id] = p;
    } catch (e) { toast('Could not load the player list. Refresh to try again.'); }
    await loadRoster();
    render();
  }
  async function loadRoster() {
    try {
      const r = await api('/api/roster');
      roster = r.roster || [];
      profile = r.me || null;
      if (!profile && session) { session = null; LS.del('bidxi-session'); }
    } catch (e) { roster = []; }
  }

  // ---------- render root ----------
  function setApp(html) {
    if (html === lastHTML) return false;
    lastHTML = html;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    morph(app, tpl.content);
    return true;
  }
  // Bring the live DOM in line with freshly rendered HTML, touching only what changed. Elements
  // stay in place, so a button being pressed while the match clock ticks still gets its click,
  // an open <details> stays open, and the pitch canvas is never torn down.
  function morph(from, to) {
    const olds = [...from.childNodes], news = [...to.childNodes];
    news.forEach((n, i) => {
      const o = olds[i];
      if (!o) { from.appendChild(n); return; }
      if (o === pitchWrap && n.nodeType === 1 && n.id === 'pitchslot') return;
      if (o.id === 'chatslot' && n.id === 'chatslot') return; // chat.js fills this box itself
      if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName || (o.nodeType === 1 && (o.id || '') !== (n.id || ''))) { from.replaceChild(n, o); return; }
      if (o.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
      for (const a of [...n.attributes]) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
      for (const a of [...o.attributes]) {
        if (n.hasAttribute(a.name)) continue;
        if (a.name === 'open' && o.nodeName === 'DETAILS') continue; // the user opened it
        o.removeAttribute(a.name);
      }
      if (o.nodeName === 'INPUT' && o !== document.activeElement && n.hasAttribute('value')) o.value = n.getAttribute('value');
      morph(o, n);
    });
    for (let i = olds.length - 1; i >= news.length; i--) if (olds[i].parentNode === from) from.removeChild(olds[i]);
  }
  function chatSync() { if (window.PREM_CHAT) window.PREM_CHAT.sync(); }
  function render() { draw(); chatSync(); }
  function draw() {
    if (ui.waking) return renderWaking();
    if (ui.view === 'leaderboard') return renderLeaderboard();
    if (ui.view === 'game' && state) return renderGame();
    if (ui.view === 'game' && !state) { setApp(topbar() + '<p class="muted">Connecting to your room…</p>'); return; }
    renderHome();
  }
  // Dark mode, remembered on this device (index.html applies it before the page is drawn).
  let theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  function setTheme(t) { theme = t; document.documentElement.dataset.theme = t; LS.set('bidxi-theme', t); }
  function topbar() {
    const inRoom = ui.view === 'game' && state;
    return `<header class="topbar">
      <div class="wordmark">PREM <span class="xi">AUCTION</span></div>
      <div class="row">
        ${!connected ? '<span class="conn">Reconnecting…</span>' : ''}
        <button class="btn small ghost" data-act="theme" aria-pressed="${theme === 'dark'}">${theme === 'dark' ? 'Light' : 'Dark'}<span class="wide"> mode</span></button>
        ${inRoom ? watchPill() : ''}
        ${inRoom ? `<span class="roomtag" title="Room code">${esc(state.code)}</span><button class="btn small ghost" data-act="leave">Leave</button>` : ''}
      </div>
    </header>${inRoom && ui.spectator && !me() ? `<div class="specbar">You're watching this game${state.phase === 'lobby' ? '. There\'s room to play in the next one.' : '. You can play in the next one if the host starts a rematch.'}
      ${state.phase === 'lobby' ? '<button class="btn small primary" data-act="spec-join">Join this game</button>' : ''}</div>` : ''}`;
  }
  // Pill listing everyone watching without a team. Tap to see names.
  function watchPill() {
    const names = state.spectators || [];
    if (!names.length) return '';
    return `<div class="watchpill">
      <button class="pill" data-act="watchers" aria-expanded="${!!ui.watchersOpen}"><span class="eye" aria-hidden="true"></span>${names.length} watching</button>
      ${ui.watchersOpen ? `<ul class="watchlist">${names.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
    </div>`;
  }

  // ---------- player card ----------
  function tier(p) { return p.ovr >= 90 ? 't-gold' : p.ovr >= 80 ? 't-silver' : p.ovr >= 70 ? 't-bronze' : ''; }
  const ERA = { L: 'Legend', F: 'Former', C: 'Current' };
  function pcard(p, cls = '') {
    if (!p) return '';
    const stats = p.pos === 'GK'
      ? [['DIV', p.DIV], ['HAN', p.HAN], ['KIC', p.KIC], ['REF', p.REF], ['SPD', p.SPD], ['POS', p.POSN]]
      : [['PAC', p.PAC], ['SHO', p.SHO], ['PAS', p.PAS], ['DRI', p.DRI], ['DEF', p.DEF], ['PHY', p.PHY]];
    return `<article class="pcard ${tier(p)} ${cls}">
      <div class="top">
        <div><div class="ovr num">${p.ovr}</div>
        <div class="poscol"><span class="pos">${p.pos}</span>${p.alts.map((a) => `<span class="pos alt">${a}</span>`).join('')}</div></div>
      </div>
      <div class="name">${esc(p.name)}</div>
      <div class="stats">${stats.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('')}</div>
    </article>`;
  }

  // ---------- home ----------
  function identityBlock() {
    if (profile) {
      return `<div class="panel stack">
        <div class="row spread"><div>Playing as <b>${esc(profile.name)}</b></div><button class="btn small ghost" data-act="signout">Not you?</button></div>
        <div class="faint" style="font-size:14px">Your results count towards the all-time leaderboard.</div>
      </div>`;
    }
    if (guest && ui.id.step === 'choose') {
      return `<div class="panel stack">
        <div class="row spread"><div>Playing as a <b>guest</b> (unranked)</div><button class="btn small ghost" data-act="id-reset">Sign in</button></div>
      </div>`;
    }
    const s = ui.id;
    if (s.step === 'pin') {
      const p = roster.find((x) => x.id === s.pid);
      return `<form class="panel stack" data-form="signin">
        <h3>${p && !p.hasPin ? `Choose a PIN, ${esc(p.name)}` : `PIN for ${esc(p ? p.name : '')}`}</h3>
        ${p && !p.hasPin ? '<p class="muted" style="margin:0">This is your first sign-in. Pick 4 digits you will remember.</p>' : ''}
        <input class="input code" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" placeholder="••••" aria-label="4-digit PIN" required autofocus>
        <div class="row"><button class="btn primary" type="submit">Sign in</button><button class="btn ghost" type="button" data-act="id-reset">Back</button></div>
        <p class="faint" style="margin:0;font-size:14px">Forgot it? Ask the admin to reset your PIN.</p>
      </form>`;
    }
    if (s.step === 'new') {
      return `<form class="panel stack" data-form="newprofile">
        <h3>Join the community</h3>
        <div class="field"><label for="np-name">Your name</label><input id="np-name" class="input" name="name" maxlength="20" required value="${esc(s.name || '')}" autocomplete="off"></div>
        <div class="field"><label for="np-pin">Choose a 4-digit PIN</label><input id="np-pin" class="input" name="pin" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required autocomplete="off"></div>
        <p class="faint" style="margin:0;font-size:14px">Use the same name every time. Your nickname in each game can be different.</p>
        <div class="row"><button class="btn primary" type="submit">Create profile</button><button class="btn ghost" type="button" data-act="id-reset">Back</button></div>
      </form>`;
    }
    if (s.step === 'similar') {
      return `<div class="panel stack">
        <h3>Is one of these you?</h3>
        <p class="muted" style="margin:0">We already have ${s.similar.map((x) => `<b>${esc(x.name)}</b>`).join(', ')}.</p>
        <div class="row">${s.similar.map((x) => `<button class="btn" data-act="id-pick" data-id="${x.id}">I'm ${esc(x.name)}</button>`).join('')}</div>
        <button class="btn ghost" data-act="id-force">No, I'm someone else</button>
      </div>`;
    }
    const filter = (s.q || '').toLowerCase();
    const list = roster.filter((p) => !filter || p.name.toLowerCase().includes(filter));
    return `<div class="panel stack">
      <h3>Who are you?</h3>
      ${roster.length > 12 ? `<input class="input" data-input="rosterq" placeholder="Search names" value="${esc(s.q || '')}" aria-label="Search names">` : ''}
      <div class="row">${list.map((p) => `<button class="btn small" data-act="id-pick" data-id="${p.id}">${esc(p.name)}</button>`).join('') || '<span class="faint">No one on the roster yet.</span>'}</div>
      <div class="row"><button class="btn small primary" data-act="id-new">Make new profile</button><button class="btn small ghost" data-act="id-guest">Play as a guest</button></div>
    </div>`;
  }
  function renderHome() {
    const legends = ALL.filter((p) => p.ovr >= 92);
    if (!ui.fan && legends.length >= 3) {
      const pick = [];
      while (pick.length < 3) { const p = legends[Math.floor(Math.random() * legends.length)]; if (!pick.includes(p)) pick.push(p); }
      ui.fan = pick;
    }
    const nick = LS.get('bidxi-nick') || (profile ? profile.name : '');
    const canPlay = profile || guest;
    setApp(`${topbar()}
    <main class="home">
      <section>
        <h1 class="home-title">PREM<br><span class="xi">AUCTION</span></h1>
        <p class="home-lede">Each manager gets a budget (usually $100) to buy a team of Premier League players, old and new. The teams then play each other home and away.</p>
        <div class="fan" aria-hidden="true">${(ui.fan || []).map((p) => pcard(p)).join('')}</div>
      </section>
      <section class="home-forms">
        ${identityBlock()}
        ${canPlay ? `
        <div class="panel stack">
          <div class="field"><label for="nick">Nickname for this game</label><input id="nick" class="input" maxlength="16" value="${esc(nick)}" placeholder="e.g. Big Sam" autocomplete="off"></div>
          ${INVITE ? `<form data-form="join"><input type="hidden" name="code" value="${esc(INVITE)}">
            <button class="btn primary block" type="submit">Join room ${esc(INVITE)}</button></form>
          <div class="or">or start your own</div>
          <button class="btn block" data-act="create">Create a room</button>` : `<button class="btn primary block" data-act="create">Create a room</button>
          <div class="or">or join a friend's room</div>
          <form class="row" data-form="join" style="flex-wrap:nowrap">
            <input class="input code" name="code" maxlength="4" placeholder="CODE" aria-label="Room code" value="${esc(ui.joinCode)}" autocomplete="off" style="flex:1;min-width:0">
            <button class="btn" type="submit">Join</button>
          </form>`}
        </div>` : ''}
        <button class="btn ghost" data-act="go-leaderboard">All-time leaderboard</button>
        <ol class="howto">
          <li>Pick a formation. It decides how many defenders, midfielders and forwards you can buy.</li>
          <li>Bid live in four rounds: keepers, defenders, midfielders, forwards. Every bid resets the clock.</li>
          <li>Set your lineup and tactics, then watch the league play out.</li>
        </ol>
      </section>
    </main>`);
  }

  // ---------- leaderboard ----------
  async function renderLeaderboard() {
    if (!ui.lb || ui.lbStale) {
      setApp(topbar() + '<p class="muted">Loading the leaderboard…</p>');
      try { ui.lb = await api('/api/leaderboard'); } catch (e) { ui.lb = { rows: [], recent: [] }; }
      ui.lbStale = false;
    }
    const lb = ui.lb;
    setApp(`${topbar()}
      <div class="row spread" style="margin-bottom:14px"><h2>All-time leaderboard</h2><button class="btn small ghost" data-act="go-home">Back</button></div>
      ${!lb.persistent ? '<p class="muted">This server has no database yet, so results reset when it restarts.</p>' : ''}
      <div class="panel" style="overflow-x:auto">
        ${lb.rows.length ? `<table class="tbl podium">
          <thead><tr><th>#</th><th>Manager</th><th title="League titles">1st</th><th title="Second places">2nd</th><th title="Third places">3rd</th></tr></thead>
          <tbody>${lb.rows.map((r, i) => `<tr class="${profile && profile.id === r.id ? 'me' : ''}">
            <td>${i + 1}</td><td><span class="tn">${esc(r.name)}</span></td><td class="pts">${r.titles}</td><td>${r.runnerUp}</td><td>${r.third}</td></tr>`).join('')}</tbody>
        </table>` : `<p class="muted" style="margin:0">No leagues recorded yet. Finish a league with ${lb.minManagers || 7} or more managers to get on the board.</p>`}
      </div>
      ${lb.recent && lb.recent.length ? `<h3 style="margin:20px 0 8px">Recent champions</h3><ul class="feed">${lb.recent.map((x) => `<li><b>${esc(x.winner)}</b> won a ${x.size}-team league, ${new Date(x.at).toLocaleDateString()}</li>`).join('')}</ul>` : ''}
      <p class="faint" style="font-size:14px;margin-top:18px">Only leagues with ${lb.minManagers || 7}+ managers count, and only for signed-in managers who finish. Guests and removed managers don't score.</p>`);
  }

  // ---------- game screens ----------
  function renderGame() {
    const s = state;
    let body = '';
    if (s.phase === 'lobby') body = viewLobby();
    else if (s.phase === 'formation') body = viewFormation();
    else if (s.phase === 'auction') body = viewAuction();
    else if (s.phase === 'setup') body = viewSetup();
    else if (s.phase === 'league') body = viewLeague();
    else if (s.phase === 'finished') body = viewFinished();
    const changed = setApp(topbar() + body);
    // A bid typed for one player must never carry over to the next one.
    const typed = app.querySelector('[data-form=custombid]');
    if (typed && ui.typedLot !== typed.dataset.lot) { ui.typedLot = typed.dataset.lot; typed.elements.amount.value = ''; }
    phaseIntro(s);
    if (s.phase === 'auction') flySale(s.auction.lot);
    if (s.phase === 'league') mountPitch(changed);
    else if (pitch) { pitch.destroy(); pitch = null; }
  }

  // Full-screen title when a new phase or auction round begins. Not shown for the phase you load into.
  let introKey = null, introEl = null, introTimer = 0;
  function phaseIntro(s) {
    const key = s.phase === 'auction' && s.auction ? 'auction:' + s.auction.group : s.phase;
    if (key === introKey) return;
    const first = introKey === null;
    introKey = key;
    const titles = { formation: ['Choose formation', 'You have 40 seconds'], setup: ['Choose tactics', 'Lineup, style and mentality'], league: ['League starting', `${s.managers.length} teams, home and away`] };
    let t = titles[s.phase];
    if (s.phase === 'auction' && s.auction) t = [`${R.GROUP_NAMES[s.auction.group]} on sale`, `Round ${s.auction.roundIdx + 1} of ${R.ROUNDS.length}`];
    if (first || !t) return;
    if (!introEl) { introEl = document.createElement('div'); introEl.className = 'intro'; introEl.setAttribute('role', 'status'); document.body.appendChild(introEl); }
    introEl.innerHTML = `<div class="introbox"><h1>${esc(t[0])}</h1><p>${esc(t[1])}</p></div>`;
    introEl.classList.remove('show'); void introEl.offsetWidth; introEl.classList.add('show');
    clearTimeout(introTimer);
    introTimer = setTimeout(() => introEl.classList.remove("show"), 2200);
  }
  // When a player sells, their rating flies from the card into the buyer's tile, which then pulses.
  let flownLot = null;
  function flySale(lot) {
    if (!lot || lot.state !== 'sold' || flownLot === lot.lotNo) return;
    const first = flownLot === null;
    flownLot = lot.lotNo;
    if (first) return; // just loaded into a sold card: nothing to show
    const from = app.querySelector('.lot .bigovr'), to = app.querySelector(`.mt[data-mid="${lot.leader}"]`);
    if (!from || !to) return;
    const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
    if (!b.width || !a.width) return; // tile hidden on this screen size
    const m = mgr(lot.leader);
    const chip = document.createElement('div');
    chip.className = 'flychip num';
    chip.textContent = from.textContent;
    chip.style.cssText = `left:${a.left + a.width / 2}px;top:${a.top + a.height / 2}px;--c:${m ? m.color : '#00FF85'}`;
    document.body.appendChild(chip);
    const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2);
    // Auto-fills fly slower, so everyone can follow which manager the player goes to.
    const ms = lot.quick ? 1300 : 750;
    const anim = chip.animate([
      { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 },
      { transform: `translate(calc(-50% + ${dx * 0.5}px), calc(-50% + ${dy * 0.5 - 60}px)) scale(.8)`, opacity: 1, offset: 0.5 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.45)`, opacity: 0.9 },
    ], { duration: ms, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
    anim.onfinish = () => {
      chip.remove();
      const tile = app.querySelector(`.mt[data-mid="${lot.leader}"]`);
      if (tile) { tile.classList.remove('got'); void tile.offsetWidth; tile.classList.add('got'); }
    };
  }
  function managerTag(m) {
    return `<span class="dot" style="background:${m.color}"></span>`;
  }

  // Pick a team colour: anyone else's is crossed out.
  function colourPicker(m) {
    const owner = Object.fromEntries(state.managers.map((x) => [x.color, x]));
    return `<div class="setting colourset"><span>Your colour</span><div class="swatches" role="group" aria-label="Your colour">${R.COLORS.map((c) => {
      const o = owner[c], mine = o && o.id === m.id;
      const label = mine ? 'Your colour' : o ? `Taken by ${o.name}` : 'Choose this colour';
      return `<button class="swatch" style="--c:${c}" data-act="color" data-v="${c}" aria-pressed="${!!mine}" title="${esc(label)}" aria-label="${esc(label)} (${c})" ${o && !mine ? 'disabled' : ''}></button>`;
    }).join('')}</div></div>`;
  }
  function viewLobby() {
    const s = state, m = me();
    const host = m && m.host;
    const link = `${location.origin}/?room=${s.code}`;
    return `<div class="lobby">
      <section class="panel stack">
        <div class="muted">Room code</div>
        <div class="bigcode">${esc(s.code)}</div>
        <div class="row"><button class="btn" data-act="copy" data-text="${esc(link)}">Copy invite link</button><span class="faint" style="font-size:14px">${esc(location.host)}/?room=${esc(s.code)}</span></div>
        <p class="muted" style="margin:0">Everyone starts with $${s.settings.budget} to fill 11 places: always keep $1 for each empty slot. Leagues with 7+ managers count towards the all-time leaderboard.</p>
      </section>
      <section class="panel stack">
        <div class="row spread"><h3>Managers</h3>
          ${host ? `<div class="row" style="gap:8px"><span class="faint" style="font-size:13px">Places</span><div class="seg" role="group" aria-label="Room capacity">
            <button data-act="cap" data-v="${s.settings.capacity - 1}" ${s.settings.capacity <= Math.max(2, s.managers.length) ? 'disabled' : ''} aria-label="Fewer places">−</button>
            <button disabled style="opacity:1;color:var(--chalk)">${s.managers.length} of ${s.settings.capacity}</button>
            <button data-act="cap" data-v="${s.settings.capacity + 1}" ${s.settings.capacity >= 20 ? 'disabled' : ''} aria-label="More places">+</button></div></div>`
          : `<span class="faint">${s.managers.length} of ${s.settings.capacity}</span>`}</div>
        <ul class="mlist">${s.managers.map((x) => `<li>${managerTag(x)}<span class="name">${esc(x.name)}</span>
          <span class="faint" style="font-size:13px">${x.profile ? esc(x.profile) : 'guest'}${x.host ? ', host' : ''}${!x.connected ? ', offline' : ''}</span>
          ${x.host ? '' : `<span class="chip" style="${x.lobbyReady ? 'color:var(--win);border-color:var(--win)' : ''}">${x.lobbyReady ? 'Ready' : 'Not ready'}</span>`}
          ${host && x.id !== myId ? `<button class="btn small danger" data-act="kick" data-id="${x.id}" aria-label="Remove ${esc(x.name)}">Remove</button>` : ''}</li>`).join('')}</ul>
        ${m ? colourPicker(m) : ''}
        ${!m || host ? '' : `<button class="btn block ${m && m.lobbyReady ? '' : 'primary'}" data-act="lobbyready" data-v="${m && m.lobbyReady ? '0' : '1'}">${m && m.lobbyReady ? 'Not ready yet' : "I'm ready"}</button>`}
        ${host ? `
          <div class="setting"><span>Budget <small class="faint" style="display:block;font-weight:400;font-size:13px">What each manager starts with, $20 to $500</small></span><div class="row budgetset"><div class="seg" role="group" aria-label="Budget">${[50, 100, 150, 200].map((v) => `<button data-act="set-budget" data-v="${v}" aria-pressed="${s.settings.budget === v}">$${v}</button>`).join('')}</div>
            <span class="money"><input class="input" id="budget" inputmode="numeric" maxlength="3" autocomplete="off" aria-label="Other budget" value="${s.settings.budget}"></span></div></div>
          <div class="setting"><span>Star power <small class="faint" style="display:block;font-weight:400;font-size:13px">How many 85+ players come up for sale</small></span><div class="seg">${[['fewer', 'Fewer stars'], ['normal', 'Normal'], ['more', 'More stars']].map(([k, l]) => `<button data-act="set-stars" data-v="${k}" aria-pressed="${s.settings.stars === k}">${l}</button>`).join('')}</div></div>
          <button class="btn primary block" data-act="start" ${s.managers.length < 2 ? 'disabled' : ''}>${s.managers.length < 2 ? 'Waiting for at least 2 managers' : `Start with ${s.managers.length} managers (${s.managers.filter((x) => x.lobbyReady && !x.host).length} of ${s.managers.length - 1} others ready)`}</button>`
        : `<p class="muted" style="margin:0">10-second bid clock, ${s.settings.stars === 'normal' ? 'normal' : s.settings.stars} star power, $${s.settings.budget} each. Waiting for ${esc((s.managers.find((x) => x.host) || {}).name || 'the host')} to start.</p>`}
      </section>
    </div>`;
  }

  // Thumbnail of a shape. Players within a few units of height are drawn level so each line reads
  // as a line, and the lines are spread evenly from the keeper to the front.
  function miniFormation(name) {
    const f = R.FORMATIONS[name];
    const ys = [...new Set(f.map((p) => p[2]))].sort((a, b) => a - b);
    const level = new Map();
    for (let i = 0; i < ys.length;) {
      let j = i;
      while (j + 1 < ys.length && ys[j + 1] - ys[i] <= 6) j++;
      const group = ys.slice(i, j + 1), avg = group.reduce((a, b) => a + b, 0) / group.length;
      for (const y of group) level.set(y, avg);
      i = j + 1;
    }
    const lo = Math.min(...level.values()), hi = Math.max(...level.values());
    const cy = (y) => 71 - ((level.get(y) - lo) / (hi - lo)) * 62;
    return `<svg class="mini" viewBox="0 0 68 80" aria-hidden="true">
      <rect x="1" y="1" width="66" height="78" fill="none" stroke="rgba(255,255,255,.35)" stroke-width=".8"/>
      <line x1="1" y1="40" x2="67" y2="40" stroke="rgba(255,255,255,.35)" stroke-width=".8"/>
      ${f.map(([pos, x, y]) => `<circle cx="${(x * 0.62 + 3).toFixed(1)}" cy="${cy(y).toFixed(1)}" r="3.2" fill="${pos === 'GK' ? '#04F5FF' : '#FFFFFF'}"/>`).join('')}
    </svg>`;
  }
  function countsText(name) {
    const c = R.groupCounts(name);
    const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    return `${pl(c.DEF, 'defender')}, ${pl(c.MID, 'midfielder')}, ${pl(c.FWD, 'forward')}`;
  }
  // Shape buttons, plus a midfield choice under them when the chosen shape has one.
  function formationPicker(cur) {
    const shape = R.shapeOf(cur);
    const shapes = R.SHAPES.map((sh) => {
      const on = sh.name === shape.name;
      return `<button class="btn small ${on ? 'primary' : ''}" data-act="formation" data-v="${on ? cur : sh.variants[0][0]}" aria-pressed="${on}">${sh.name}</button>`;
    }).join('');
    const mids = shape.variants.length > 1 ? `<div class="midpick"><div class="seg" aria-label="Midfield">${shape.variants.map(([k, label, roles]) =>
      `<button data-act="formation" data-v="${esc(k)}" aria-pressed="${k === cur}" title="${esc(roles)}">${esc(label)}</button>`).join('')}</div></div>` : '';
    return `<div class="row" style="gap:6px">${shapes}</div>${mids}`;
  }
  function viewFormation() {
    const m = me();
    const waiting = state.managers.filter((x) => !x.formation);
    const shape = m && m.formation ? R.shapeOf(m.formation) : null;
    const mids = shape && shape.variants.length > 1 ? `<div class="midpick"><div class="seg" aria-label="Midfield">${shape.variants.map(([k, label, roles]) =>
      `<button data-act="formation" data-v="${esc(k)}" aria-pressed="${k === m.formation}" title="${esc(roles)}" >${esc(label)}</button>`).join('')}</div></div>` : '';
    const lockBar = m ? `<div class="lockbar"><div class="lockpick">${m.formation ? `<span class="muted">Your pick</span><b>${esc(R.formationLabel(m.formation))}</b>` : '<span class="muted">Tap a formation</span>'}${mids}</div></div>` : '';
    const dl = state.formationEndsAt ? `<div class="deadline" data-deadline="${state.formationEndsAt}"><span class="muted">Auction starts in</span><b class="num" data-dl>–</b></div>` : '';
    return `<div class="row" style="justify-content:space-between;align-items:flex-start;gap:16px"><div><h2>Pick the formation you'll bid for</h2></div>${dl}</div>
      ${lockBar}
      <div class="fgrid">${R.SHAPES.map((sh) => { const f = sh.variants[0][0], on = !!(m && m.formation && R.shapeOf(m.formation).name === sh.name); return `<button class="fcard" data-act="formation" data-v="${on ? m.formation : f}" aria-pressed="${on}">
        ${miniFormation(on ? m.formation : f)}<span class="fname">${sh.name}</span><span class="counts">${countsText(f)}</span></button>`; }).join('')}</div>
      <p class="muted" style="margin-top:16px">${waiting.length ? `Still to pick: ${waiting.map((x) => esc(x.name)).join(', ')}.` : ''}</p>
      ${m && m.host ? '<button class="btn" data-act="startauction">Start the auction now</button>' + kickList() : ''}`;
  }

  // ----- auction -----
  function viewAuction() {
    const s = state, a = s.auction, m = me();
    const lot = a.lot;
    const rounds = R.ROUNDS.map((g, i) => `<li class="${i === a.roundIdx ? 'now' : i < a.roundIdx ? 'done' : ''}">${R.GROUP_NAMES[g]}</li>`).join('');
    let center = '';
    if (lot && lot.waitFor) {
      const names = lot.waitFor.map((id) => esc((mgr(id) || {}).name || ''));
      center = `<div class="panel waitback"><h3>Waiting for ${names.length > 2 ? `${names.length} managers` : names.join(' and ')} to reconnect</h3>
        <p class="muted" style="margin:0">They still have money to spend. If they aren't back in <b class="num" data-until="${lot.until}">…</b>, their places fill at $1.</p></div>`;
    } else if (lot) {
      center = lotCard(lot);
    }
    const half = Math.ceil(s.managers.length / 2);
    const sales = a.sales.slice(-8).reverse().map((x) => {
      const who = mgr(x.id);
      if (x.type === 'auto') return `<li><b>${esc(who ? who.name : '')}</b> filled ${x.pids.length} at $1</li>`;
      const p = P(x.pid);
      return `<li class="${x.quick ? 'auto' : ''}"><span class="o">${p ? p.ovr : ''}</span><span><b>${esc(p ? p.name : '')}</b> to <b style="color:${who ? who.color : 'inherit'}">${esc(who ? who.name : '')}</b>${x.quick ? ' <span class="autotag">auto</span>' : ''}</span><b class="num">$${x.price}</b></li>`;
    }).join('');
    // $1 auto-fills stay listed under the card, so a fast run of them can be read. They usually come
    // at the end of a round, so the last round's list stays up until this round has its own.
    const quick = a.sales.filter((x) => x.quick);
    const autoGroup = quick.some((x) => x.group === a.group) ? a.group : (quick.length ? quick[quick.length - 1].group : null);
    const autos = quick.filter((x) => x.group === autoGroup).slice(-12).reverse();
    const autoList = autos.length ? `<section class="autolist" aria-label="Auto-filled ${esc(R.GROUP_NAMES[autoGroup].toLowerCase())}"><h3>Auto-filled at $1: ${esc(R.GROUP_NAMES[autoGroup].toLowerCase())}</h3><ul>${autos.map((x) => {
      const who = mgr(x.id), p = P(x.pid);
      return `<li style="--c:${who ? who.color : '#00FF85'}"><span class="dot"></span><b class="am">${esc(who ? who.name : '')}</b><span class="ap"><b class="num">${p ? p.ovr : ''}</b> ${esc(p ? p.name : '')}</span></li>`;
    }).join('')}</ul></section>` : '';
    return `<ol class="rounds">${rounds}</ol>
      <div class="auc">
        <div class="mcol">${s.managers.slice(0, half).map((x) => mtile(x, lot)).join('')}</div>
        <div class="lotcol">${center}${lot ? bidPanel(lot, m) : ''}${autoList}</div>
        <div class="mcol">${s.managers.slice(half).map((x) => mtile(x, lot)).join('')}</div>
      </div>
      <div class="aucfoot">
        ${mySide(m, a.group)}
        <div class="stack">
          <section id="chatslot" class="chatslot"></section>
          <section class="panel"><h3 style="font-size:20px;margin-bottom:8px">Top purchases</h3>${topBuys(a)}</section>
          <section class="panel"><h3 style="font-size:20px;margin-bottom:8px">Recent sales</h3>${sales ? `<ul class="feed sales">${sales}</ul>` : '<p class="faint" style="margin:0">Nothing sold yet.</p>'}</section>
          ${m && m.host ? kickList() : ''}
        </div>
      </div>`;
  }
  // The lot: portrait, identity and stats, with the live bid, leader and clock on the card itself.
  function lotCard(lot) {
    const p = P(lot.pid);
    if (!p) return '';
    const fresh = ui.seenLot !== lot.lotNo;
    if (fresh) { ui.seenLot = lot.lotNo; ui.flipUntil = Date.now() + 400; }
    const flip = Date.now() < (ui.flipUntil || 0);
    const leader = lot.leader && mgr(lot.leader);
    const stats = p.pos === 'GK'
      ? [['DIV', p.DIV], ['HAN', p.HAN], ['KIC', p.KIC], ['REF', p.REF], ['SPD', p.SPD], ['POS', p.POSN]]
      : [['PAC', p.PAC], ['SHO', p.SHO], ['PAS', p.PAS], ['DRI', p.DRI], ['DEF', p.DEF], ['PHY', p.PHY]];
    const bidKey = `${lot.lotNo}:${lot.bid}`;
    if (ui.lastBidKey && ui.lastBidKey !== bidKey && lot.bid > 0) ui.bumpUntil = Date.now() + 220;
    const bump = Date.now() < (ui.bumpUntil || 0) ? 'bump' : '';
    ui.lastBidKey = bidKey;
    let stamp = '';
    if (lot.state === 'sold' && lot.quick) {
      // Auto-fill: say plainly which player goes to which manager, in that manager's colour.
      const why = lot.away ? 'Filled at $1 while they are offline' : lot.alone ? 'The last one who needs this position, so it goes for $1' : 'Nobody has money left to bid, so it goes for $1';
      stamp = `<div class="stampwrap autofill" style="--c:${leader ? leader.color : '#00FF85'}"><div class="stamp auto">AUTO $1</div>
        <div class="autowho"><span class="autop"><b class="num">${p.ovr}</b> ${esc(p.name)}</span><span class="autoarrow">goes to</span><span class="autom">${leader ? esc(leader.name) : ''}</span></div>
        <div class="to">${why}</div></div>`;
    } else if (lot.state === 'sold') stamp = `<div class="stampwrap"><div class="stamp sold">SOLD $${lot.bid}</div><div class="to">${leader ? `to <b style="color:${leader.color}">${esc(leader.name)}</b>` : ""}</div></div>`;
    if (lot.state === 'unsold') {
      const fined = lot.fined || [];
      const meFined = fined.includes(myId);
      const note = !fined.length ? 'Nobody had money to spare' : meFined ? 'You lose $1 for staying silent' : fined.length === 1 ? `${esc((mgr(fined[0]) || {}).name || 'One manager')} loses $1` : `${fined.length} managers lose $1`;
      stamp = `<div class="stampwrap"><div class="stamp pass">NO BIDS</div><div class="to">${note}</div></div>`;
    }
    const ring = lot.state === 'open' ? `<div class="clock" data-clock>
        <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="44" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="7"/>
        <circle class="ringfg" cx="50" cy="50" r="44" fill="none" stroke="#00FF85" stroke-width="7" stroke-linecap="round" pathLength="100" stroke-dasharray="100" stroke-dashoffset="0" data-ends="${lot.endsAt}" data-opens="${lot.opensAt}" data-span="${state.settings.timer * 1000}"/></svg>
        <div class="secs num" data-secs>–</div></div>` : '';
    return `<article class="lot ${tier(p)} ${flip ? 'flip' : ''} ${leader ? 'bidon' : ''}" style="--lead:${leader ? leader.color : 'transparent'}">
      <div class="lotph"><div class="bigovr num">${p.ovr}</div><div class="bigpos">${p.pos}</div></div>
      <div class="lotinfo">
        <h2 class="lotname">${esc(p.name)}</h2>
        <div class="chips"><span class="pos">${p.pos}</span>${p.alts.map((x) => `<span class="pos alt">${x}</span>`).join('')}</div>
        <div class="stats">${stats.map(([k, v]) => `<div><span>${k}</span><b class="${v >= 90 ? 'hi' : ''}">${v}</b></div>`).join('')}</div>
        <div class="lotbid">
          <div><div class="bid ${bump} num"><small>$</small>${lot.bid}</div>
            <div class="leader">${leader ? `<span class="dot" style="background:${leader.color}"></span>${esc(leader.name)}${lot.state === 'open' && lot.closing ? '<small class="closing">Nobody can top this, selling now</small>' : ''}` : 'No bids yet'}</div></div>
          ${ring}
        </div>
      </div>
      ${stamp}
    </article>`;
  }
  // Bid panel: everyone sees it; managers who can't bid get a clear reason instead of dead buttons.
  // First refusal: this card is mine at $1 unless someone bids more, and I can let it go.
  const canPass = (lot) => lot.leader === myId && lot.auto === myId && !!state.auction.canPass;
  // Out of the bidding on this card: pressed out, or the price has gone past the most they can bid.
  // Managers in line for first refusal are still in it until somebody really bids.
  const inLine = (x, lot) => lot.leader === lot.auto && (lot.queue || []).includes(x.id);
  const isOut = (x, lot) => lot.leader !== x.id && (lot.skipped.includes(x.id) || (lot.bid > 0 && x.maxBid <= lot.bid && !inLine(x, lot)));
  function bidPanel(lot, m) {
    if (!m) return `<div class="bidpanel watching"><b>You're watching.</b></div>`;
    const a = state.auction;
    const need = m.needs ? m.needs[a.group] : 0;
    if (need <= 0) {
      const g = R.GROUP_NAMES[a.group].toLowerCase();
      return `<div class="bidpanel watching"><b>Your ${g} are full.</b></div>`;
    }
    if (lot.state !== 'open') return `<div class="bidpanel"><div class="yb"><h3>Your bid</h3><div class="muted">$${m.budget} left</div></div><div class="bidnote muted">${lot.waitFor ? 'Paused until they are back.' : 'Next player coming up…'}</div></div>`;
    const now = serverNow();
    const active = (a.active || []).includes(m.id);
    const leading = lot.leader === m.id;
    const skipped = isOut(m, lot), chose = lot.skipped.includes(m.id), holding = leading && lot.auto === m.id, pass = canPass(lot);
    let note = '';
    const can = active && !leading;
    if (holding) note = !pass ? 'Everyone else is out, so this one is yours for $1.'
      : `You have first refusal: this one is yours for $1 unless you pass or someone bids more.${lot.sole ? ' The last one who hasn\'t passed gets it.' : ''}`;
    else if (inLine(m, lot)) note = "You're in line for this one if it's passed on.";
    else if (leading) note = `You lead at $${lot.bid}.`;
    else if (skipped) note = chose ? "You're out on this player." : `You're out: the most you can bid is $${Math.max(0, m.maxBid)}.`;
    // Buttons only grey out when they can never count: a step that would take you past your max bid.
    // Leading or the card still flipping doesn't grey anything (presses then are handled in the click code).
    // Once you're out on a player, you're out: everything greys.
    const over = (inc) => (skipped || lot.bid + inc > m.maxBid ? 'disabled' : '');
    const dis = skipped || (m.maxBid <= lot.bid && !leading) ? 'disabled' : '';
    return `<div class="bidpanel ${leading ? 'leading' : ''} ${skipped ? 'isout' : ''}">
      <div class="yb"><h3>Your bid</h3><div class="muted">$${m.budget} left</div></div>
      <div class="bidbar" data-opens="${lot.opensAt}" data-can="${can ? 1 : 0}">
        <button class="btn" data-act="bid" data-inc="1" ${over(1)}>+1</button>
        <button class="btn" data-act="bid" data-inc="5" ${over(5)}>+5</button>
        <button class="btn" data-act="bid" data-inc="10" ${over(10)}>+10</button>
        <button class="btn allin" data-act="allin" ${dis}>All in<span>$${Math.max(m.maxBid, 0)}</span></button>
        <button class="btn skip" data-act="skip" ${skipped || (leading && !pass) ? 'disabled' : ''}>${pass ? 'Pass' : "I'm out"}</button>
      </div>
      <form class="typebid" data-form="custombid" data-lot="${lot.lotNo}" novalidate>
        <label for="custombid">Or type a bid</label>
        <span class="money"><input id="custombid" class="input" name="amount" inputmode="numeric" maxlength="3" autocomplete="off" placeholder="${Math.min(lot.bid + 1, Math.max(m.maxBid, 1))}" ${dis}></span>
        <button class="btn" ${dis}>Bid</button>
      </form>
      ${note ? `<div class="bidnote">${note}</div>` : ''}
    </div>`;
  }
  // Manager tile beside the lot: colour stripe, budget, what they still need, and live status.
  function mtile(x, lot) {
    const a = state.auction;
    const need = x.needs ? x.needs[a.group] : 0;
    const c = R.groupCounts(x.formation || '4-4-2');
    const open = lot && lot.state === 'open';
    const last = open ? (lot.bids || []).filter((b) => b.id === x.id).pop() : null;
    const won = lot && lot.state === 'sold' && !lot.quick && lot.leader === x.id, lead = won || (open && lot.leader === x.id);
    const shown = lot && !lot.quick && lot.state !== 'wait';
    let st = '';
    if (won) st = `<b class="lead">Won for $${lot.bid}</b>`;
    else if (lead && lot.auto === x.id) st = '<b class="lead">First refusal $1</b>';
    else if (lead) st = `<b class="lead">Top bid $${lot.bid}</b>`;
    else if (need <= 0) st = 'Full, watching';
    else if (!x.connected) st = 'Offline';
    else if (open && inLine(x, lot)) st = 'Next in line';
    else if (open && isOut(x, lot)) st = 'Out';
    else if (last) st = `Bid $${last.amount}`;
    else st = open ? 'No bid' : '';
    const out = need <= 0 || !x.connected || (open && isOut(x, lot));
    // Out of the bidding on this card, by choice or on price: red.
    const red = lot && !lot.quick && need > 0 && x.connected && shown && isOut(x, lot);
    return `<div data-mid="${x.id}" class="mt ${lead ? 'lead' : red ? 'isout' : out ? 'out' : ''} ${x.id === myId ? 'me' : ''}" style="--c:${x.color}">
      <div class="mtn"><span class="n">${esc(x.name)}</span>${x.id === myId ? '<span class="tag">You</span>' : ''}${x.host ? '<span class="tag">Host</span>' : ''}</div>
      <div class="mts"><span class="need">${c[a.group] - need}/${c[a.group]} ${a.group}</span><span>${st}</span><span class="b num">$${x.budget}</span></div>
    </div>`;
  }
  // Where a formation slot sits on a drawn pitch, as a % from the top. Formation y runs 4 (keeper)
  // to ~84 (striker); this keeps the keeper and the front line, with their labels, inside the pitch.
  function slotTop(y) { return +(91 - y * 0.94).toFixed(1); }
  // Your squad on a pitch that fills in as you buy, with the team overall so far.
  function mySide(m, group) {
    if (!m) return '<section class="panel"><h3 style="font-size:20px">Spectating</h3></section>';
    const slots = R.FORMATIONS[m.formation] || R.FORMATIONS['4-4-2'];
    const bought = m.squad.map((s) => P(s.pid)).filter(Boolean);
    // Place each player in a slot of their own group, best fit first.
    const lineup = new Array(slots.length).fill(null);
    const pairs = [];
    slots.forEach(([pos], i) => bought.forEach((p) => {
      if (R.POS_GROUP[pos] === R.POS_GROUP[p.pos]) pairs.push({ i, p, v: R.slotRating(p, pos) + (p.pos === pos ? 0.5 : 0) });
    }));
    pairs.sort((x, y) => y.v - x.v);
    const used = new Set();
    for (const { i, p } of pairs) if (!lineup[i] && !used.has(p.id)) { lineup[i] = p.id; used.add(p.id); }
    const rated = [];
    const dots = slots.map(([pos, x, y], i) => {
      const p = lineup[i] && P(lineup[i]);
      const style = `left:clamp(9%, ${x}%, 91%);top:${slotTop(y)}%`;
      if (!p) return `<div class="sq empty" style="${style}"><i>+</i><span class="sl">${pos}</span></div>`;
      const r = R.slotRating(p, pos);
      rated.push(r);
      const last = p.name.split(' ').slice(-1)[0];
      return `<div class="sq ${R.positionClass(p, pos) === 'natural' ? '' : 'oop'}" style="${style}" title="${esc(p.name)}, ${p.pos} playing ${pos}"><b>${esc(last)}</b><span class="num">${r}</span><span class="sl">${pos}</span></div>`;
    }).join('');
    const ovr = rated.length ? Math.round(rated.reduce((a, b) => a + b, 0) / rated.length) : null;
    const c = R.groupCounts(m.formation);
    return `<section class="panel myside">
      <div class="sqhead"><h3>My squad</h3><span class="muted">${bought.length}/${slots.length} players</span><span class="sqbudget"><b class="num">$${m.budget}</b> left</span></div>
      <div class="sqmeta"><span class="faint">${esc(R.formationLabel(m.formation))}</span><span class="faint">Max bid $${Math.max(0, m.maxBid)}</span></div>
      <div class="sqpitch"><div class="box top"></div><div class="half"></div><div class="circle"></div><div class="box bot"></div>${dots}</div>
      <div class="teamovr"><div><div class="muted">Team overall</div><div class="big num">${ovr ?? '–'}</div></div>
        <div class="needs">${['DEF', 'MID', 'FWD', 'GK'].map((g) => `<div class="${g === group ? 'cur' : ''} ${m.needs[g] === 0 ? 'full' : ''}"><b>${c[g] - m.needs[g]}/${c[g]}</b>${g}</div>`).join('')}</div></div>
    </section>`;
  }
  // The five most expensive signings in the room so far.
  function topBuys(a) {
    const list = a.top || [];
    if (!list.length) return '<p class="faint" style="margin:0">Nothing sold yet.</p>';
    return `<ol class="topbuys">${list.map((x) => {
      const p = P(x.pid), who = mgr(x.id);
      return `<li><span class="o">${p ? p.ovr : ''}</span><div><b>${esc(p ? p.name : '')}</b><small>by <span style="color:${who ? who.color : 'inherit'}">${esc(who ? who.name : 'someone')}</span></small></div><b class="num price">$${x.price}</b></li>`;
    }).join('')}</ol>`;
  }

  // ----- setup -----
  function fitClass(c) { return c === 'natural' ? 'f-good' : c === 'cover' ? 'f-ok' : 'f-bad'; }
  function viewSetup() {
    const m = me();
    if (!m) {
      // Spectators see who's ready and each team's strength while managers set up.
      return `<div class="row spread" style="margin-bottom:12px"><h2>Managers are setting their teams</h2>${deadline()}</div>
        <div class="tcards">${state.managers.filter((x) => !x.left).map((x) => teamCard(x, `<div class="tstate ${x.ready ? 'ok' : ''}">${x.ready ? 'Ready' : 'Setting up'}</div>`)).join('')}</div>`;
    }
    if (m.ready) {
      const waiting = state.managers.filter((x) => !x.ready && !x.left);
      const order = [m, ...state.managers.filter((x) => x.id !== myId && !x.left)];
      return `<div class="row spread" style="margin-bottom:12px"><div><h2>The teams</h2>
          <p class="muted" style="margin:4px 0 0">${waiting.length ? `Waiting for ${waiting.map((x) => esc(x.name)).join(', ')}. Kicks off as soon as everyone is ready.` : 'Everyone is ready. Kicking off.'}</p></div>
        ${deadline()}</div>
        <div class="tcards">${order.map((x) => teamCard(x, `<div class="tstate ${x.ready ? 'ok' : ''}">${x.ready ? 'Ready' : 'Still picking, may change'}</div>`)).join('')}</div>
        <div class="row" style="margin-top:16px"><button class="btn" data-act="ready" data-v="0">Change my team</button></div>`;
    }
    const slots = R.FORMATIONS[m.formation];
    const pitchHTML = slots.map(([pos, x, y], i) => {
      const p = P(m.lineup[i]);
      const cls = p ? R.positionClass(p, pos) : 'out';
      const rating = p ? R.slotRating(p, pos) : 0;
      const loss = p ? p.ovr - rating : 0;
      const why = { cover: 'can cover', out: 'out of position', keeper: 'out of position' }[cls];
      return `<button class="slot ${fitClass(cls)} ${ui.selSlot === i ? 'sel' : ''}" style="left:clamp(var(--sh), ${x}%, calc(100% - var(--sh)));top:${slotTop(y)}%" data-act="slot" data-i="${i}" draggable="true" aria-label="${pos}: ${esc(p ? p.name : 'empty')}, rated ${rating}${loss ? `, down ${loss}, ${why}` : ''}">
        <span class="shirt num">${p ? rating : ''}${loss ? `<span class="ded ${cls}" aria-hidden="true">−${loss}</span>` : ''}</span><span class="lbl">${esc(p ? surname(p.name) : '')}</span><span class="sp">${pos}</span></button>`;
    }).join('');
    const tr = SIM.teamRatings(m, BYID);
    const bar = (l, v) => `<div><span>${l}</span><i style="--w:${Math.max(0, Math.min(100, (v - 40) * 1.8))}%"></i><b>${v}</b></div>`;
    const st = R.STYLES;
    const suitNote = tr.suit > 0.03 ? 'Your squad suits this style.' : tr.suit < -0.02 ? "Your squad isn't built for this style." : 'Your squad is an average fit for this style.';
    const others = state.managers.filter((x) => x.id !== myId);
    return `<div class="row spread" style="margin-bottom:12px"><div><h2>Set your team</h2><p class="muted" style="margin:4px 0 0">Tap two players to swap them.</p></div>
      ${deadline()}</div>
    <div class="setup">
      <section class="stack">
        ${formationPicker(m.formation)}
        <div class="vpitch"><div class="box"></div>${styleMarks(m.formation, m.tactic.style)}${pitchHTML}</div>
        <div class="row spread"><div class="legend"><span class="g">Natural position</span><span class="o">Can cover, −1</span><span class="b">Out of position, −5</span></div><button class="btn small" data-act="autolineup">Best fit</button></div>
      </section>
      <section class="stack">
        <div class="panel bars">${bar('Attack', tr.att)}${bar('Midfield', tr.mid)}${bar('Defence', tr.def)}${bar('Keeper', tr.gk)}${bar('Overall', tr.ovr)}</div>
        <div><h3 style="margin-bottom:8px">Mentality</h3><div class="seg">${Object.entries(R.MENTALITIES).map(([k, v]) => `<button data-act="mentality" data-v="${k}" aria-pressed="${m.tactic.mentality === k}">${v.label}</button>`).join('')}</div>
          <p class="faint" style="font-size:14px;margin:6px 0 0">${esc(R.MENTALITIES[m.tactic.mentality].blurb)}</p></div>
        <div><h3 style="margin-bottom:8px">Style</h3>
          <div class="styles">${Object.entries(st).map(([k, v]) => `<button class="style" data-act="style" data-v="${k}" aria-pressed="${m.tactic.style === k}">
            <span class="t">${v.label}</span><span class="d">${esc(v.blurb)}</span>
            <span class="v">Strong against ${v.beats.map((b) => st[b].label).join(', ')}. Weak against ${v.weak.map((b) => st[b].label).join(', ')}.</span></button>`).join('')}</div>
          <p class="muted" style="margin:8px 0 0">${suitNote}</p></div>
        <div class="readybar">
          <button class="btn ${m.ready ? '' : 'primary'} block" data-act="ready" data-v="${m.ready ? '0' : '1'}">${m.ready ? 'Not ready yet' : "I'm ready"}</button>
          <div class="faint" style="font-size:14px">${m.ready ? 'Kicks off as soon as everyone is ready. ' : ''}${others.map((x) => `${esc(x.name)}: ${x.ready ? 'ready' : 'setting up'}`).join('. ')}</div>
        </div>
        ${m.host ? kickList() : ''}
      </section>
    </div>`;
  }
  // Chalk markings that sketch how the chosen style plays, drawn under the players.
  // SVG units match the pitch: 68 wide, 88 tall, attacking upwards.
  function styleMarks(formation, style) {
    const slots = R.FORMATIONS[formation] || [];
    // The disc sits above the middle of each slot (the name label is below it), hence the -3.5.
    const pts = slots.map(([pos, x, y]) => ({ pos, x: x * 0.68, y: slotTop(y) * 0.88 - 3.5 }));
    const by = (...ps) => pts.filter((p) => ps.includes(p.pos));
    const f = (n) => n.toFixed(1);
    // Pull an end point back so arrows stop short of a player's disc.
    const short = (a, b, d) => { const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1; return { x: b.x - (dx / l) * d, y: b.y - (dy / l) * d }; };
    const out = [];
    const line = (a, b, cls = '', trimA = 5, trimB = 5) => {
      // A player's name and position sit under the disc, so an arrow that meets a player from
      // below, or leaves one heading down, stops further out to keep the label readable.
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1, down = (b.y - a.y) / len;
      if (trimB) trimB += 7 * Math.max(0, -down);
      if (trimA) trimA += 7 * Math.max(0, down);
      const s = short(b, a, trimA), e = short(a, b, trimB);
      out.push(`<path class="${cls}" d="M${f(s.x)} ${f(s.y)} L${f(e.x)} ${f(e.y)}" marker-end="url(#arr)"/>`);
    };
    const curve = (a, c, b, cls = '') => out.push(`<path class="${cls}" d="M${f(a.x)} ${f(a.y)} Q${f(c.x)} ${f(c.y)} ${f(b.x)} ${f(b.y)}" marker-end="url(#arr)"/>`);
    const fwd = by('ST', 'LW', 'RW', 'AM');
    const st = by('ST');
    const box = { x: 34, y: 8 };
    const mids = by('CM', 'DM', 'AM', 'LM', 'RM');
    const near = (p, pool, n) => pool.filter((q) => q !== p).sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y)).slice(0, n);
    switch (style) {
      case 'tiki': {
        // Short passing triangles through the middle.
        out.push('<ellipse class="glow" cx="34" cy="40" rx="20" ry="16"/>');
        const web = [...mids, ...fwd];
        const seen = new Set();
        for (const p of web) for (const q of near(p, web, 2)) {
          const k = [p, q].map((o) => pts.indexOf(o)).sort().join('-');
          if (seen.has(k) || Math.hypot(p.x - q.x, p.y - q.y) > 26) continue;
          seen.add(k);
          line(q.y > p.y ? q : p, q.y > p.y ? p : q, 'dash');
        }
        break;
      }
      case 'gegen': {
        // Press high: everyone in front of the back line steps up at the ball.
        out.push('<rect class="zone" x="2" y="2" width="64" height="24" rx="2"/>');
        out.push('<circle class="ball" cx="34" cy="9" r="1.6"/>');
        for (const p of [...fwd, ...by('CM', 'LM', 'RM', 'AM')]) { const e = { x: p.x + (34 - p.x) * 0.45, y: Math.max(11, p.y - 16) }; curve(short(e, p, 5), { x: (p.x + e.x) / 2 + (p.x < 34 ? -3 : 3), y: (p.y + e.y) / 2 }, e, ''); }
        break;
      }
      case 'counter': {
        // Deep block, then long sprints in behind.
        out.push('<rect class="zone" x="2" y="46" width="64" height="40" rx="2"/>');
        for (const p of by('ST', 'LW', 'RW', 'LM', 'RM', 'AM')) { const s = { x: p.x, y: p.y - 5 }; const e = { x: p.x + (34 - p.x) * 0.55, y: 7 }; curve(s, { x: p.x + (p.x < 30 ? -5 : p.x > 38 ? 5 : 0), y: (s.y + e.y) / 2 }, e, 'run'); }
        const launch = by('CM', 'DM')[0];
        if (launch && st[0]) line(launch, st[0], 'dash');
        break;
      }
      case 'wing': {
        // Full-backs and wide men bomb on, then cross into the box.
        const left = by('LB', 'LM', 'LW').sort((a, b) => b.y - a.y), right = by('RB', 'RM', 'RW').sort((a, b) => b.y - a.y);
        for (const side of [left, right]) {
          const p = side[0];
          if (!p) continue;
          const edge = p.x < 34 ? 5 : 63;
          curve({ x: p.x, y: p.y - 4 }, { x: edge, y: (p.y + 10) / 2 }, { x: edge + (p.x < 34 ? 4 : -4), y: 12 }, 'run');
          const top = side[side.length - 1];
          if (top !== p) line(top, { x: edge, y: Math.max(14, top.y - 14) }, 'dash', 4, 0);
          line({ x: edge + (p.x < 34 ? 4 : -4), y: 12 }, st[0] || box, 'dash', 0, 5);
        }
        break;
      }
      case 'long': {
        // Go route one: from the back straight to the target man.
        const from = by('CB')[Math.floor(by('CB').length / 2)] || by('GK')[0];
        const target = st[0] || box;
        out.push(`<circle class="zone" cx="${f(target.x)}" cy="${f(target.y)}" r="9"/>`);
        curve({ x: from.x, y: from.y - 4 }, { x: (from.x + target.x) / 2 + 12, y: (from.y + target.y) / 2 }, short(from, target, 7), 'dash');
        for (const p of by('LW', 'RW', 'AM', 'LM', 'RM').slice(0, 3)) line(p, { x: p.x + (target.x - p.x) * 0.5, y: target.y - 2 }, 'dash', 4, 2);
        break;
      }
      case 'bus': {
        // Two compact banks in front of goal.
        const defs = by('LB', 'CB', 'RB', 'DM');
        const mid = by('CM', 'LM', 'RM', 'AM');
        const band = (arr) => { if (!arr.length) return; const ys = arr.map((p) => p.y); out.push(`<rect class="zone" x="4" y="${f(Math.min(...ys) - 4)}" width="60" height="${f(Math.max(...ys) - Math.min(...ys) + 8)}" rx="3"/>`); };
        band(defs); band(mid);
        for (const p of [...mid, ...fwd]) line(p, { x: p.x + (34 - p.x) * 0.2, y: p.y + 12 }, 'dash', 5, 0);
        break;
      }
    }
    return `<svg class="marks" viewBox="0 0 68 88" preserveAspectRatio="none" aria-hidden="true">
      <defs><marker id="arr" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="3.4" markerHeight="3.4" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="rgba(238,243,236,.75)"/></marker></defs>
      ${out.join('')}</svg>`;
  }
  // Countdown to kick-off. The frame loop keeps the seconds current without re-rendering.
  // A team at a glance: shape, names and in-position ratings, plus tactics.
  // pots: { pid, why } marks the player of the season with a star.
  function teamCard(m, extra = '', pots = null) {
    const slots = R.FORMATIONS[m.formation] || [];
    const t = m.tactic || {};
    const starIcon = (p) => (pots && p && p.id === pots.pid ? `<i class="potsstar" title="${esc(pots.why)}" aria-label="${esc(pots.why)}">★</i>` : '');
    const dots = slots.map(([pos, x, y], i) => {
      const p = P((m.lineup || [])[i]);
      return `<div class="tdot ${p && p.ovr >= 90 ? 'star' : ''}" style="left:clamp(9%, ${x}%, 91%);top:${slotTop(y)}%"><b class="num">${p ? R.slotRating(p, pos) : ''}${starIcon(p)}</b><span>${esc(p ? surname(p.name) : pos)}</span></div>`;
    }).join('');
    const tac = [R.MENTALITIES[t.mentality], R.STYLES[t.style]].filter(Boolean).map((x) => x.label).join(', ');
    return `<article class="tcard ${m.id === myId ? 'me' : ''}" style="--c:${m.color}">
      <header><span class="nm">${managerTag(m)}${esc(m.name)}</span><span class="ovr num">${teamOvr(m)}</span></header>
      <div class="tpitch">${dots}</div>
      <footer><b>${esc(m.formation || '')}</b><span>${esc(tac)}</span></footer>${extra}</article>`;
  }
  function deadline() {
    if (!state.setupEndsAt) return '';
    return `<div class="deadline" data-deadline="${state.setupEndsAt}"><span class="muted">League kicks off in</span><b class="num" data-dl>–</b></div>`;
  }
  function kickList() {
    const others = state.managers.filter((x) => x.id !== myId && !x.left);
    if (!others.length) return '';
    return `<details class="panel"><summary style="cursor:pointer;font-weight:700">Remove a manager</summary>
      <ul class="mlist" style="margin-top:10px">${others.map((x) => `<li>${managerTag(x)}<span class="name">${esc(x.name)}</span>${!x.connected ? '<span class="faint">offline</span>' : ''}<button class="btn small danger" data-act="kick" data-id="${x.id}">Remove</button></li>`).join('')}</ul></details>`;
  }

  // ----- league -----
  function clockText(c) {
    if (!c) return 'KO';
    if (c.ft) return 'FT';
    if (c.ht) return 'HT';
    return c.plus ? `${c.m}+${c.plus}'` : `${c.m}'`;
  }
  // The score as the pitch has shown it: a goal counts once the ball is in the net on screen.
  function shown(w) {
    const L = state.league;
    const seen = ui.goalsSeen[`${L.md}:${L.fi || 0}`];
    if (L.stage !== 'live' || seen === undefined || !w.events) return w.score;
    const sc = { h: 0, a: 0 };
    w.events.filter((e) => e.type === 'goal').slice(0, seen).forEach((g) => sc[g.team]++);
    return sc;
  }
  function liveTable() {
    const L = state.league;
    const rows = L.table.map((t) => ({ ...t }));
    if (L.stage === 'live') {
      const by = Object.fromEntries(rows.map((r) => [r.id, r]));
      for (const m0 of L.matches) {
        const mt = { ...m0, score: shown(m0) };
        const h = by[mt.h], a = by[mt.a];
        h.p++; a.p++; h.gf += mt.score.h; h.ga += mt.score.a; a.gf += mt.score.a; a.ga += mt.score.h;
        if (mt.score.h > mt.score.a) { h.pts += 3; h.w++; a.l++; } else if (mt.score.h < mt.score.a) { a.pts += 3; a.w++; h.l++; } else { h.pts++; a.pts++; h.d++; a.d++; }
      }
      rows.sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf);
    }
    return rows;
  }
  // Team overall from in-position ratings, cached per lineup.
  const ovrCache = {};
  function teamOvr(m) {
    if (!m || !m.formation || !m.lineup || !m.lineup.length || m.lineup.some((id) => !BYID[id])) return '–';
    const key = m.formation + m.lineup.join(',');
    if (!ovrCache[key]) ovrCache[key] = SIM.teamRatings(m, BYID).ovr;
    return ovrCache[key];
  }
  function tableHTML(rows) {
    return `<table class="tbl"><thead><tr><th>#</th><th>Team</th><th title="Team overall rating">OVR</th><th>P</th><th>W</th><th>D</th><th>L</th><th>GD</th><th>Pts</th></tr></thead><tbody>
      ${rows.map((r, i) => { const m = mgr(r.id); return `<tr class="${r.id === myId ? 'me' : ''}"><td>${i + 1}</td>
        <td><span class="tn">${managerTag(m)}${esc(m.name)}${m.left ? ' (left)' : ''}</span><span class="form">${(r.form || []).slice(-5).map((f) => `<i class="${f}"></i>`).join('')}</span></td>
        <td class="faint">${teamOvr(m)}</td><td>${r.p}</td><td>${r.w}</td><td>${r.d}</td><td>${r.l}</td><td>${r.gf - r.ga > 0 ? '+' : ''}${r.gf - r.ga}</td><td class="pts">${r.pts}</td></tr>`; }).join('')}
    </tbody></table>`;
  }
  function scorersHTML(list, label) {
    if (!list || !list.length) return '';
    return `<h3 style="font-size:18px;margin:16px 0 6px">${label}</h3><ul class="feed">${list.slice(0, 5).map((x) => { const p = P(x.pid); const o = mgr(x.owner); return `<li><b>${esc(p ? p.name : '')}</b> ${x.n} <span class="faint">(${esc(o ? o.name : '')})</span></li>`; }).join('')}</ul>`;
  }
  function viewLeague() {
    const L = state.league, m = me();
    const host = m && m.host;
    ui.watch = 0; // one game on show at a time
    const games = L.games || 1, gameNo = (L.fi || 0) + 1;
    const lastOfDay = gameNo >= games, lastOfAll = lastOfDay && L.md + 1 >= L.total;
    const controls = host ? `<div class="speed">
        <div class="seg">${[1, 4, 10, 25].map((v) => `<button data-act="speed" data-v="${v}" aria-pressed="${L.speed === v}">x${v}</button>`).join('')}</div>
        ${L.stage === 'live' ? `<button class="btn small" data-act="pause">${L.paused ? 'Resume' : 'Pause'}</button>` : ''}
        ${L.stage !== 'post' ? '<button class="btn small" data-act="skipft">Skip to full time</button>' : ''}
      </div>` : `<span class="faint">Speed x${L.speed}${L.paused ? ', paused' : ''}</span>`;
    // The matchday's games in order: played ones with scores, the one on show highlighted.
    const today = (L.today || []).length > 1 ? `<ol class="today">${L.today.map((x, i) => {
      const H = mgr(x.h), A = mgr(x.a), on = i === L.fi;
      const mid = on && L.stage === 'live' && L.matches[0] ? `${shown(L.matches[0]).h}-${shown(L.matches[0]).a}` : x.r ? `${x.r.h}-${x.r.a}` : 'v';
      return `<li class="${on ? 'on' : x.r ? 'done' : ''}"><span style="--c:${H.color}">${esc(H.name)}</span><b class="num">${mid}</b><span style="--c:${A.color}">${esc(A.name)}</span></li>`;
    }).join('')}</ol>` : '';
    const w = L.matches[0];
    let main = '';
    if (L.stage === 'pre' && w) {
      const H = mgr(w.h), A = mgr(w.a);
      main = `<div class="panel stack nextgame"><div class="row spread"><h3>Kick-off</h3></div>
        <div class="board"><div class="tm">${managerTag(H)}<span>${esc(H.name)}</span><small class="tovr">${teamOvr(H)}</small></div>
          <div><div class="score">v</div></div>
          <div class="tm away"><small class="tovr">${teamOvr(A)}</small><span>${esc(A.name)}</span>${managerTag(A)}</div></div>
        ${winBar(H, A)}</div>`;
    } else if (L.stage === 'live' && w) {
      const H = mgr(w.h), A = mgr(w.a);
      // A red card beside the manager's name for each of their players sent off, like a TV scoreboard.
      const reds = (t) => (w.events || []).filter((e) => e.type === 'red' && e.team === t).map((e) => `<i class="card-r sbred" title="${esc((P(e.pid) || {}).name || 'Player')} sent off, ${e.min}'"></i>`).join('');
      main = `<div class="board"><div class="tm">${managerTag(H)}<span>${esc(H.name)}</span>${reds('h')}<small class="tovr">${teamOvr(H)}</small></div>
          <div><div class="score">${shown(w).h}-${shown(w).a}</div><div class="clk">${clockText(w.clock)}</div></div>
          <div class="tm away"><small class="tovr">${teamOvr(A)}</small>${reds('a')}<span>${esc(A.name)}</span>${managerTag(A)}</div></div>
        ${winBar(H, A)}
        <div id="pitchslot"></div>
        ${matchPanel(w, H, A)}`;
    } else if (w) {
      const H = mgr(w.h), A = mgr(w.a);
      const nextLabel = lastOfAll ? 'See final standings' : lastOfDay ? 'Next matchday' : 'Next game';
      main = `<div class="panel stack"><div class="row spread"><h3>Full time</h3>${host ? `<button class="btn primary" data-act="next">${nextLabel}</button>` : ''}</div>
        <div class="board"><div class="tm">${managerTag(H)}<span>${esc(H.name)}</span></div>
          <div><div class="score">${w.score ? `${w.score.h}-${w.score.a}` : ''}</div><div class="clk">FT</div></div>
          <div class="tm away"><span>${esc(A.name)}</span>${managerTag(A)}</div></div>
        <p class="faint" style="margin:0;text-align:center">${(w.events || []).filter((e) => e.type === 'goal').map((e) => `${esc(surname((P(e.pid) || {}).name || ''))} ${e.min}'`).join(', ')}</p>
        <p class="faint" style="margin:0">${nextLabel} in <span data-until="${L.postUntil}">…</span></p></div>
        ${matchPanel(w, H, A)}`;
    }
    return `<div class="row spread" style="margin-bottom:14px"><h2>Matchday ${L.md + 1} <span class="faint" style="font-size:.6em">of ${L.total}${games > 1 ? `, game ${gameNo} of ${games}` : ''}</span></h2>${controls}</div>
      ${today}
      <div class="league"><section>${main}</section>
        <aside class="panel">${tableHTML(liveTable())}${scorersHTML(L.scorers, 'Top scorers')}${host ? kickList() : ''}</aside></div>`;
  }
  // ----- match panel: tabs under the pitch -----
  const MTABS = [['events', 'Events'], ['stats', 'Match stats'], ['lineups', 'Lineups'], ['table', 'Table'], ['results', 'Last games'], ['tourn', 'Tournament']];
  const EV_LABEL = { goal: 'Goal', save: 'Saved', miss: 'Chance missed', post: 'Off the woodwork', block: 'Blocked', stop: 'Defensive stop', yellow: 'Yellow card', red: 'Red card' };
  // Pre-match win probability from the two team overalls.
  function winBar(H, A) {
    const h = teamOvr(H), a = teamOvr(A);
    if (typeof h !== 'number' || typeof a !== 'number') return '';
    const p = R.percentages(R.winProbability(h - a));
    return `<div class="winprob" aria-label="Win probability: ${esc(H.name)} ${p.home}%, draw ${p.draw}%, ${esc(A.name)} ${p.away}%">
      <div class="wl"><span>${esc(H.name)}</span><span class="c">Win probability</span><span>${esc(A.name)}</span></div>
      <div class="wl num"><b style="color:${H.color}">${p.home}%</b><span class="c">Draw ${p.draw}%</span><b style="color:${A.color}">${p.away}%</b></div>
      <div class="wbar"><i style="flex:${p.home};background:${H.color}"></i><i style="flex:${p.draw}" class="d"></i><i style="flex:${p.away};background:${A.color}"></i></div></div>`;
  }
  function matchPanel(w, H, A) {
    const tab = ui.mtab || 'events';
    const body = { events: tabEvents, stats: tabStats, lineups: tabLineups, table: () => tableHTML(liveTable()), results: tabResults, tourn: tabTournament }[tab] || tabEvents;
    return `<section class="mpanel">
      <div class="mtabs" role="tablist">${MTABS.map(([k, l]) => `<button role="tab" class="${k === 'table' ? 'only-narrow' : ''}" data-act="mtab" data-v="${k}" aria-selected="${k === tab}">${l}</button>`).join('')}</div>
      <div class="mbody">${body(w, H, A)}</div></section>`;
  }
  function tabEvents(w, H, A) {
    // A goal joins the list when the pop-up shows it, not a moment before.
    const L = state.league, seen = L.stage === 'live' ? ui.goalsSeen[`${L.md}:${L.fi || 0}`] : undefined;
    let n = 0;
    const list = (w.events || []).filter((e) => e.type !== 'goal' || seen === undefined || ++n <= seen).reverse();
    if (!list.length) return '<p class="faint" style="margin:0">Kick-off. Nothing to report yet.</p>';
    return `<ol class="timeline">${list.map((e) => {
      const t = e.team === 'h' ? H : A;
      return `<li class="ev ${e.type} ${e.team}" style="--c:${t.color}"><span class="mn num">${e.min}${e.plus ? '+' + e.plus : ''}'</span><i class="dot"></i>
        <div><b>${EV_LABEL[e.type] || e.type}</b> <span class="who">${esc(t.name)}</span><p>${esc(e.text)}</p></div></li>`;
    }).join('')}</ol>`;
  }
  function tabStats(w, H, A) {
    const s = w.stats;
    if (!s) return '<p class="faint" style="margin:0">Stats appear once the match kicks off.</p>';
    const rows = [['Possession', s.h.poss, s.a.poss, '%'], ['Shots', s.h.shots, s.a.shots], ['On target', s.h.sot, s.a.sot], ['Expected goals', s.h.xg, s.a.xg],
      ['Big chances', s.h.big ?? 0, s.a.big ?? 0], ['Attacks in the final third', s.h.att ?? 0, s.a.att ?? 0], ['Yellow cards', s.h.yel, s.a.yel], ['Red cards', s.h.red, s.a.red]];
    return `<div class="sthead"><span style="color:${H.color}">${esc(H.name)}</span><span style="color:${A.color}">${esc(A.name)}</span></div>
      <div class="strows">${rows.map(([l, a, b, u = '']) => {
        const tot = (+a) + (+b) || 1;
        return `<div class="strow"><span class="num">${a}${u}</span><span class="l">${l}</span><span class="num">${b}${u}</span>
          <i class="bar h"><i style="width:${(a / tot) * 100}%;background:${H.color}"></i></i><i class="bar a"><i style="width:${(b / tot) * 100}%;background:${A.color}"></i></i></div>`;
      }).join('')}</div>`;
  }
  function tabLineups(w, H, A) {
    const side = (m, team) => {
      const slots = R.FORMATIONS[m.formation] || [];
      const evs = (w.events || []);
      return `<div class="lu"><h4 style="color:${m.color}">${esc(m.name)}</h4><div class="faint" style="font-size:13px;margin-bottom:6px">${esc(R.formationLabel(m.formation))}, ${esc((R.MENTALITIES[m.tactic.mentality] || {}).label || '')}, ${esc((R.STYLES[m.tactic.style] || {}).label || '')}</div>
        <ul>${slots.map(([pos], i) => {
          const p = P(m.lineup[i]);
          if (!p) return '';
          const g = evs.filter((e) => e.type === 'goal' && e.pid === p.id).length;
          const a = evs.filter((e) => e.type === 'goal' && e.aid === p.id).length;
          const y = evs.some((e) => e.type === 'yellow' && e.pid === p.id), r = evs.some((e) => e.type === 'red' && e.pid === p.id);
          return `<li class="${r ? 'off' : ''}"><span class="lpos">${pos}</span><span class="nm">${esc(p.name)}</span><span class="ic">${'<i class="ball"></i>'.repeat(g)}${a ? `<small>A${a > 1 ? a : ''}</small>` : ''}${y ? '<i class="card-y"></i>' : ''}${r ? '<i class="card-r"></i>' : ''}</span><span class="num">${R.slotRating(p, pos)}</span></li>`;
        }).join('')}</ul></div>`;
    };
    return `<div class="lus">${side(H, 'h')}${side(A, 'a')}</div>`;
  }
  function tabResults() {
    const L = state.league;
    const done = [];
    (L.results || []).forEach((md, i) => md.forEach((f) => { if (f.r) done.push({ ...f, md: i }); }));
    if (!done.length) return '<p class="faint" style="margin:0">No games finished yet.</p>';
    return `<ul class="results">${done.slice(-10).reverse().map((f) => {
      const h = mgr(f.h), a = mgr(f.a);
      const res = f.r.h > f.r.a ? 'hw' : f.r.h < f.r.a ? 'aw' : 'dr';
      return `<li class="${res}"><span class="md faint">MD${f.md + 1}</span><span class="h" style="--c:${h.color}">${esc(h.name)}</span><b class="num">${f.r.h}-${f.r.a}</b><span class="a" style="--c:${a.color}">${esc(a.name)}</span></li>`;
    }).join('')}</ul>`;
  }
  function tabTournament() {
    const L = state.league;
    const done = [];
    (L.results || []).forEach((md) => md.forEach((f) => { if (f.r) done.push(f); }));
    const goals = done.reduce((n, f) => n + f.r.h + f.r.a, 0);
    let big = null;
    for (const f of done) { const d = Math.abs(f.r.h - f.r.a); if (d && (!big || d > big.d || (d === big.d && f.r.h + f.r.a > big.t))) big = { f, d, t: f.r.h + f.r.a }; }
    const rows = L.table || [];
    const bestAtt = rows.slice().sort((x, y) => y.gf - x.gf)[0], bestDef = rows.filter((r) => r.p).sort((x, y) => x.ga / x.p - y.ga / y.p)[0];
    const leaders = (list, unit) => list && list.length ? `<ol class="leaders">${list.slice(0, 5).map((x) => { const p = P(x.pid), o = mgr(x.owner); return `<li><span class="nm">${esc(p ? p.name : '')}<small style="color:${o ? o.color : 'inherit'}">${esc(o ? o.name : '')}</small></span><b class="num">${x.n}</b></li>`; }).join('')}</ol>` : `<p class="faint" style="margin:0">No ${unit} yet.</p>`;
    const fact = (l, v) => `<div class="fact"><span>${l}</span><b>${v}</b></div>`;
    return `<div class="tourn">
      <div class="tcol"><h4>Top scorers</h4>${leaders(L.scorers, 'goals')}</div>
      <div class="tcol"><h4>Top assists</h4>${leaders(L.assists, 'assists')}</div>
      <div class="facts">
        ${fact('Games played', `<span class="num">${done.length}</span> of ${L.total * (L.matches || []).length}`)}
        ${fact('Goals', `<span class="num">${goals}</span>${done.length ? ` <small class="faint">(${(goals / done.length).toFixed(1)} a game)</small>` : ''}`)}
        ${big ? fact('Biggest win', `${esc(mgr(big.f.r.h > big.f.r.a ? big.f.h : big.f.a).name)} <span class="num">${Math.max(big.f.r.h, big.f.r.a)}-${Math.min(big.f.r.h, big.f.r.a)}</span> v ${esc(mgr(big.f.r.h > big.f.r.a ? big.f.a : big.f.h).name)}`) : ''}
        ${bestAtt && bestAtt.gf ? fact('Best attack', `${esc(mgr(bestAtt.id).name)}, <span class="num">${bestAtt.gf}</span> scored`) : ''}
        ${bestDef ? fact('Best defence', `${esc(mgr(bestDef.id).name)}, <span class="num">${bestDef.ga}</span> conceded`) : ''}
      </div></div>`;
  }

  function mountPitch(changed) {
    const L = state.league;
    if (L.stage !== 'live') { if (pitch) { pitch.destroy(); pitch = null; } ui.flash = null; flashEl.innerHTML = ''; flashEl.dataset.k = ''; return; }
    const slot = document.getElementById('pitchslot');
    if (slot) slot.replaceWith(pitchWrap);
    if (!pitch) { pitch = new PitchView(pitchCanvas); window.__pitch = pitch; pitch.onGoal = () => goalFlow(); }
    else if (changed && Math.abs(pitchCanvas.width - pitchCanvas.getBoundingClientRect().width * Math.min(2, window.devicePixelRatio || 1)) > 4) pitch.resize();
    const w = L.matches[ui.watch] || L.matches[0];
    const H = stand(w.h), A = stand(w.a);
    // The key includes whether the player list has loaded, so names fill in after a refresh.
    pitch.setTeams(`${L.md}:${L.fi || 0}:${ALL.length ? 1 : 0}`, H, A, (id) => P(id));
    const red = new Set(w.events.filter((e) => e.type === 'red').map((e) => e.pid));
    pitch.update(w, L.msPerTick, red, L.paused);
    goalFlow();
  }
  // A manager who has left still has a team on the fixture list: draw them with a stand-in.
  const stand = (id) => mgr(id) || { id, name: 'Left the game', color: '#9A8AA0', formation: '4-4-2', lineup: [], tactic: { mentality: 'balanced', style: 'tiki' } };
  // The GOAL pop-up for the game on show. Each goal is matched by its minute to the ball going in on
  // the pitch, so the score, the pop-up and the celebration are always about the same goal. Runs on
  // every update and every frame, because nothing new arrives while the clock waits on a goal.
  function goalFlow() {
    const L = state && state.phase === 'league' && state.league;
    if (!L || L.stage !== 'live' || !pitch || !L.matches[0] || ui.view !== 'game') return;
    const w = L.matches[0];
    const key = `${L.md}:${L.fi || 0}`;
    const goals = w.events.filter((e) => e.type === 'goal');
    // First look at this game: goals already gone are old news, but not one the clock is stopped on now.
    if (ui.goalsSeen[key] === undefined) { ui.goalsSeen[key] = goals.filter((e) => !(L.holdUntil && e.i === L.tick)).length; ui.goalWait = null; }
    // Came back to a tab that was asleep: only the latest goal is worth showing.
    if (goals.length > ui.goalsSeen[key] + 1) ui.goalsSeen[key] = goals.length - 1;
    const g = goals[ui.goalsSeen[key]], pace = R.PACE[L.speed] || R.PACE[1];
    if (!g || L.paused) ui.goalWait = null;
    else if (!ui.goalWait) ui.goalWait = Date.now();
    // In the net on screen, or (only if the picture is not running at all) after a few seconds.
    if (g && (pitch.netted.has(g.i) || (ui.goalWait && Date.now() - ui.goalWait > Math.min(3400, pace.goal * 0.6)))) {
      ui.goalsSeen[key]++;
      ui.goalWait = null;
      const H = stand(w.h), A = stand(w.a), sc = shown(w);
      // Gone in time for the walk back to kick-off before the clock starts again.
      const left = L.holdUntil ? L.holdUntil - serverNow() : pace.goal;
      const ms = pace.quick ? Math.max(350, left - 60) : Math.max(1200, Math.min(3200, left - 900));
      const by = g.team === 'h' ? H : A;
      ui.flash = { ms, c: by.color, until: Date.now() + ms, html: `<span class="gl" style="color:${by.color}">GOAL</span>
        <span class="gs"><span>${esc(H.name)}</span><b class="num">${sc.h}-${sc.a}</b><span>${esc(A.name)}</span></span>
        <small>${esc((P(g.pid) || {}).name || '')}<i>${g.min}'</i></small>` };
    }
    // Snap back to kick-off as the pop-up starts to fade, not after it has gone.
    if (ui.flash && !ui.flash.snapped && Date.now() >= ui.flash.until - (pace.quick ? 80 : 250)) { ui.flash.snapped = true; if (pitch) pitch.skipCelebration(pace.quick ? 120 : 750); }
    if (ui.flash && ui.flash.until > Date.now()) {
      if (flashEl.dataset.k !== String(ui.flash.until)) {
        flashEl.dataset.k = String(ui.flash.until);
        flashEl.innerHTML = `<div style="animation-duration:${ui.flash.ms || 1600}ms;--gc:${ui.flash.c || '#00FF85'}">${ui.flash.html}</div>`;
        render();
      }
    } else if (flashEl.innerHTML) {
      // Clear a finished flash: re-inserting the pitch for the next match would replay its animation.
      if (pitch && ui.flash && !ui.flash.snapped) pitch.skipCelebration();
      ui.flash = null;
      flashEl.innerHTML = '';
      flashEl.dataset.k = '';
    }
  }

  // ----- finished -----
  function viewFinished() {
    const L = state.league, m = me();
    const table = L.table;
    const champ = mgr(table[0].id);
    const aw = state.awards || {};
    const top = L.scorers[0], ast = L.assists[0];
    const award = (title, who, detail) => `<div class="award"><h3>${title}</h3><div class="who">${who}</div><div class="muted">${detail}</div></div>`;
    const pn = (id) => esc((P(id) || {}).name || '');
    return `<div class="champ"><div class="muted">Champions</div><div class="cup" style="color:${champ.color}">${esc(champ.name)}</div>
        <p class="muted">${table[0].pts} points from ${table[0].p} games</p></div>
      <div class="panel"><h3 style="margin-bottom:8px">League table</h3><div class="tblwrap">${finalTableHTML(table, aw.best || {})}</div></div>
      <div class="awards">
        ${top ? award('Golden Boot', pn(top.pid), `${top.n} goals for ${esc(mgr(top.owner).name)}`) : ''}
        ${ast ? award('Playmaker', pn(ast.pid), `${ast.n} assists for ${esc(mgr(ast.owner).name)}`) : ''}
        ${aw.bargain ? award('Steal of the auction', pn(aw.bargain.pid), `${(P(aw.bargain.pid) || {}).ovr} rated for $${aw.bargain.price}, ${esc(mgr(aw.bargain.owner).name)}`) : ''}
        ${aw.priciest ? award('Biggest splash', pn(aw.priciest.pid), `$${aw.priciest.price} by ${esc(mgr(aw.priciest.owner).name)}`) : ''}
      </div>
      <section><h3 style="margin:8px 0 10px">The teams</h3><div class="tcards">${table.map((r, i) => {
        const tm = mgr(r.id), b = (aw.best || {})[r.id], bp = b && P(b.pid);
        return teamCard(tm, '', bp ? { pid: bp.id, why: `Player of the season: ${bp.name}${b.rating ? `, ${b.rating.toFixed(1)} avg rating` : ''}${bestWhy(b) ? `, ${bestWhy(b)}` : ''}` } : null);
      }).join('')}</div></section>
      ${tournamentStats(table)}
      <p class="muted">${state.counted ? 'This league has been saved to the all-time leaderboard.' : (state.managers.length < 7 ? 'Leagues with 7 or more managers count towards the all-time leaderboard.' : 'Nobody was signed in, so this league is not on the all-time leaderboard.')}</p>
      <div class="row">${m && m.host ? '<button class="btn primary" data-act="rematch">Play again with this room</button>' : ''}<button class="btn" data-act="go-leaderboard">All-time leaderboard</button><button class="btn ghost" data-act="leave">Leave room</button></div>`;
  }

  // Small line icons for the end-of-tournament cards.
  const ICON = {
    net: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18v12H3zM3 10h18M3 14h18M7 6v12M11 6v12M15 6v12M19 6v12"/></svg>',
    shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg>',
    star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
    cup: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h10v5a5 5 0 01-10 0zM7 6H4v2a3 3 0 003 3M17 6h3v2a3 3 0 01-3 3M12 14v4M8 21h8M9 18h6"/></svg>',
  };
  function tournamentStats(table) {
    const name = (id) => esc(mgr(id).name);
    const attack = table.slice().sort((a, b) => b.gf - a.gf || (b.gf - b.ga) - (a.gf - a.ga))[0];
    const defence = table.slice().sort((a, b) => a.ga - b.ga || (b.gf - b.ga) - (a.gf - a.ga))[0];
    const ovr = table.map((r) => ({ id: r.id, o: teamOvr(mgr(r.id)) })).filter((x) => typeof x.o === 'number').sort((a, b) => b.o - a.o)[0];
    const champ = table[0];
    const card = (icon, title, who, detail) => `<div class="tstat">${ICON[icon]}<div><h4>${title}</h4><div class="muted">${who}, ${detail}</div></div></div>`;
    return `<section class="panel"><h3 style="margin-bottom:10px">Tournament stats</h3><div class="tstats">
      ${attack.gf > 0 ? card('net', 'Top attack', name(attack.id), `${attack.gf} goal${attack.gf === 1 ? '' : 's'}`) : ''}
      ${card('shield', 'Best defence', name(defence.id), `${defence.ga} conceded`)}
      ${ovr ? card('star', 'Highest overall', name(ovr.id), `${ovr.o} OVR`) : ''}
      ${card('cup', 'Champion', name(champ.id), `${teamOvr(mgr(champ.id))} OVR`)}
    </div></section>`;
  }
  function bestWhy(b) {
    const n = (k, one, many) => (b[k] ? `${b[k]} ${b[k] === 1 ? one : many}` : '');
    return [n('g', 'goal', 'goals'), n('a', 'assist', 'assists'), n('cs', 'clean sheet', 'clean sheets'), n('sv', 'save', 'saves'), n('st', 'tackle', 'tackles')].filter(Boolean).slice(0, 3).join(', ');
  }
  function finalTableHTML(rows, best) {
    return `<table class="tbl full"><thead><tr><th>#</th><th>Manager</th><th title="Team overall rating">OVR</th><th>P</th><th>W</th><th>D</th><th>L</th><th>GF</th><th>GA</th><th>GD</th><th>Pts</th><th>Best player</th></tr></thead><tbody>
      ${rows.map((r, i) => { const m = mgr(r.id), gd = r.gf - r.ga, b = best[r.id], bp = b && P(b.pid);
        const why = b ? `${b.rating ? b.rating.toFixed(1) + ' avg rating. ' : ''}${bestWhy(b)}` : '';
        return `<tr class="${r.id === myId ? 'me' : ''}"><td>${i + 1}</td>
        <td><span class="tn">${managerTag(m)}${esc(m.name)}</span></td><td class="faint">${teamOvr(m)}</td>
        <td>${r.p}</td><td>${r.w}</td><td>${r.d}</td><td>${r.l}</td><td>${r.gf}</td><td>${r.ga}</td>
        <td class="${gd > 0 ? 'gd-pos' : gd < 0 ? 'gd-neg' : ''}">${gd > 0 ? '+' : ''}${gd}</td><td class="pts">${r.pts}</td>
        <td class="bp" title="${esc(why)}">${bp ? esc(bp.name) : ''}</td></tr>`; }).join('')}</tbody></table>`;
  }

  // ---------- timers (no re-render) ----------
  function frame() {
    const now = serverNow();
    goalFlow();
    for (const el of app.querySelectorAll('[data-deadline]')) {
      const left = Math.max(0, +el.dataset.deadline - now);
      const b = el.querySelector('[data-dl]');
      const txt = `${Math.ceil(left / 1000)}s`;
      if (b && b.textContent !== txt) b.textContent = txt;
      el.classList.toggle('hot', left < 10000);
    }
    for (const el of app.querySelectorAll('.ringfg')) {
      const ends = +el.dataset.ends, opens = +el.dataset.opens, span = +el.dataset.span;
      const clock = el.closest('[data-clock]');
      const secsEl = clock && clock.querySelector('[data-secs]');
      if (now < opens) {
        el.setAttribute('stroke-dashoffset', '0');
        if (secsEl) { secsEl.textContent = 'Get\nready'; secsEl.classList.add('pre'); }
      } else {
        const left = Math.max(0, ends - now);
        el.setAttribute('stroke-dashoffset', String(100 - Math.min(100, (left / span) * 100)));
        if (secsEl) { secsEl.textContent = `${Math.ceil(left / 1000)}s`; secsEl.classList.remove('pre'); }
        if (clock) clock.classList.toggle('hot', left < 3000);
        el.setAttribute('stroke', left < 3000 ? '#E90052' : '#00FF85');
      }
    }
    for (const el of app.querySelectorAll('[data-until]')) {
      el.textContent = `${Math.max(0, Math.ceil((+el.dataset.until - now) / 1000))}s`;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- events ----------
  // Desktop: drag one player onto another to swap them.
  app.addEventListener('dragstart', (ev) => {
    const s = ev.target.closest && ev.target.closest('.slot[data-i]');
    if (!s) return;
    ev.dataTransfer.setData('text/plain', s.dataset.i);
    ev.dataTransfer.effectAllowed = 'move';
    s.classList.add('dragging');
  });
  app.addEventListener('dragend', (ev) => { const s = ev.target.closest && ev.target.closest('.slot'); if (s) s.classList.remove('dragging'); });
  app.addEventListener('dragover', (ev) => {
    const s = ev.target.closest('.slot[data-i]');
    if (!s) return;
    ev.preventDefault();
    for (const x of app.querySelectorAll('.slot.over')) if (x !== s) x.classList.remove('over');
    s.classList.add('over');
  });
  app.addEventListener('dragleave', (ev) => { const s = ev.target.closest('.slot'); if (s && !s.contains(ev.relatedTarget)) s.classList.remove('over'); });
  app.addEventListener('drop', (ev) => {
    const s = ev.target.closest('.slot[data-i]');
    if (!s) return;
    ev.preventDefault();
    s.classList.remove('over');
    const from = +ev.dataTransfer.getData('text/plain'), to = +s.dataset.i;
    const m = me();
    if (!m || Number.isNaN(from) || from === to) return;
    const lineup = m.lineup.slice();
    [lineup[from], lineup[to]] = [lineup[to], lineup[from]];
    ui.selSlot = null;
    act('lineup', { lineup });
  });

  app.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const a = b.dataset.act, v = b.dataset.v;
    switch (a) {
      case 'create': case 'join-btn': {
        const nick = (document.getElementById('nick') || {}).value || (profile ? profile.name : 'Manager');
        LS.set('bidxi-nick', nick);
        if (!connected) return toast('Still connecting. Try again in a second.');
        socket.emit('create', { name: nick, token, session }, (r) => { if (r && r.error) toast(r.error); });
        break;
      }
      case 'leave':
        socket.emit('leave');
        LS.del('bidxi-room');
        state = null; myId = null; ui.view = 'home'; ui.lbStale = true; ui.spectator = false;
        render();
        break;
      case 'copy':
        try { await navigator.clipboard.writeText(b.dataset.text); toast('Invite link copied.'); } catch (e) { toast(b.dataset.text); }
        break;
      case 'kick': {
        const x = mgr(b.dataset.id);
        if (x && confirm(`Remove ${x.name} from the game? They won't be able to rejoin this room.`)) act('kick', { id: x.id });
        break;
      }
      case 'set-stars': act('settings', { stars: v }); break;
      case 'set-budget': act('settings', { budget: +v }); break;
      case 'theme': setTheme(theme === 'dark' ? 'light' : 'dark'); render(); break;
      case 'color': LS.set('bidxi-color', v); act('color', { color: v }); break;
      case 'start': act('start'); break;
      case 'formation': act('formation', { formation: v }); ui.selSlot = null; break;
      case 'bid': {
        const lot = state && state.auction && state.auction.lot, m = me();
        if (!lot || lot.state !== 'open' || !m || lot.leader === myId) break;
        const to = Math.min(lot.bid + (+b.dataset.inc || 1), m.maxBid);
        if (to <= lot.bid) { toast(`You can bid at most $${Math.max(0, m.maxBid)}.`); break; }
        placeBid(lot, to, { inc: +b.dataset.inc || 1, to, lot: lot.lotNo });
        break;
      }
      case 'allin': {
        // All in needs a second tap within 3 seconds. Any re-render (a new bid) cancels it.
        if (b.dataset.armed === '1') { const lot = state.auction && state.auction.lot, m = me(); if (lot && lot.state === 'open' && m && lot.leader !== myId && m.maxBid > lot.bid) placeBid(lot, m.maxBid, { kind: 'allin', lot: lot.lotNo }); break; }
        b.dataset.armed = '1';
        b.classList.add('armed');
        const amt = (b.querySelector('span') || {}).textContent || '';
        b.innerHTML = `Tap again<span>to bid ${esc(amt)}</span>`;
        setTimeout(() => {
          if (!b.isConnected || b.dataset.armed !== '1') return;
          b.dataset.armed = '';
          b.classList.remove('armed');
          b.innerHTML = `All in<span>${esc(amt)}</span>`;
        }, 3000);
        break;
      }
      case 'skip': { const lot = state.auction && state.auction.lot; if (lot && lot.state === 'open' && (lot.leader !== myId || canPass(lot))) { if (!lot.skipped.includes(myId)) { pressed(lot, { skip: true }); render(); act('skip'); } } break; }
      case 'slot': {
        const i = +b.dataset.i;
        const m = me();
        if (ui.selSlot === null) { ui.selSlot = i; lastHTML = ''; render(); }
        else if (ui.selSlot === i) { ui.selSlot = null; lastHTML = ''; render(); }
        else {
          const lineup = m.lineup.slice();
          [lineup[ui.selSlot], lineup[i]] = [lineup[i], lineup[ui.selSlot]];
          ui.selSlot = null;
          act('lineup', { lineup });
        }
        break;
      }
      case 'autolineup': ui.selSlot = null; act('autolineup'); break;
      case 'mentality': act('tactic', { mentality: v }); break;
      case 'style': act('tactic', { style: v }); break;
      case 'ready': act('ready', { ready: v === '1' }); break;
      case 'forcestart': {
        const notReady = state.managers.filter((x) => !x.ready).length;
        if (!notReady || confirm(`${notReady} manager${notReady > 1 ? 's are' : ' is'} not ready. Start anyway? They play with their current team.`)) act('forcestart');
        break;
      }
      case 'cap': act('settings', { capacity: +v }); break;
      case 'lobbyready': act('lobbyready', { ready: v === '1' }); break;
      case 'startauction': act('startauction'); break;
      case 'speed': act('speed', { speed: +v }); break;
      case 'pause': act('pause'); break;
      case 'skipft': act('skipft'); break;
      case 'next': act('next'); break;
      case 'watch': ui.watch = +b.dataset.i; lastHTML = ''; render(); break;
      case 'mtab': ui.mtab = v; render(); break;
      case 'watchers': ui.watchersOpen = !ui.watchersOpen; render(); break;
      case 'spec-join': {
        const nick = LS.get('bidxi-nick') || (profile ? profile.name : 'Manager');
        socket.emit('join', { code: state.code, name: nick, token, session }, (r) => { if (r && r.error) toast(r.error); });
        break;
      }
      case 'rematch': act('rematch'); break;
      case 'go-leaderboard': ui.view = 'leaderboard'; ui.lbStale = true; history.replaceState(null, '', '#leaderboard'); render(); break;
      case 'go-home': ui.view = state ? 'game' : 'home'; history.replaceState(null, '', '/'); lastHTML = ''; render(); break;
      case 'signout':
        await api('/api/signout', {});
        session = null; profile = null; LS.del('bidxi-session'); guest = false; LS.del('bidxi-guest');
        ui.id = { step: 'choose' }; await loadRoster(); render();
        break;
      case 'id-reset': ui.id = { step: 'choose' }; guest = false; LS.del('bidxi-guest'); await loadRoster(); render(); break;
      case 'id-pick': ui.id = { step: 'pin', pid: +b.dataset.id }; render(); focusFirst('[name=pin]'); break;
      case 'id-new': ui.id = { step: 'new' }; render(); focusFirst('#np-name'); break;
      case 'id-guest': guest = true; LS.set('bidxi-guest', '1'); ui.id = { step: 'choose' }; render(); break;
      case 'id-force': {
        const r = await api('/api/profile', { name: ui.id.name, pin: ui.id.pin, force: true });
        handleSignin(r);
        break;
      }
    }
  });
  function focusFirst(sel) { const el = app.querySelector(sel); if (el) el.focus(); }
  function handleSignin(r) {
    if (r.error) return toast(r.error);
    if (r.similar) { ui.id = { ...ui.id, step: 'similar', similar: r.similar }; render(); return; }
    session = r.session; profile = r.profile;
    LS.set('bidxi-session', session);
    guest = false; LS.del('bidxi-guest');
    if (!LS.get('bidxi-nick')) LS.set('bidxi-nick', profile.name);
    ui.id = { step: 'choose' };
    toast(`Signed in as ${profile.name}.`);
    loadRoster().then(render);
  }
  app.addEventListener('submit', async (ev) => {
    const f = ev.target.closest('[data-form]');
    if (!f) return;
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(f));
    if (f.dataset.form === 'custombid') {
      const lot = state && state.auction && state.auction.lot, m = me();
      if (!lot || lot.state !== 'open' || !m || String(lot.lotNo) !== f.dataset.lot) return;
      if (lot.leader === myId) return toast(`You already lead at $${lot.bid}.`);
      const txt = String(data.amount || '').replace(/[$\s]/g, '');
      if (!/^\d+$/.test(txt)) return toast('Type a whole number of dollars.');
      const to = +txt;
      if (to > m.maxBid) return toast(`You can bid at most $${Math.max(0, m.maxBid)}.`);
      if (to <= lot.bid) return toast(`The price is $${lot.bid}. Bid more than that.`);
      f.elements.amount.value = '';
      placeBid(lot, to, { kind: 'custom', to, lot: lot.lotNo });
      return;
    }
    if (f.dataset.form === 'join') {
      const code = String(data.code || '').toUpperCase().trim();
      if (code.length !== 4) return toast('Room codes are 4 letters.');
      const nick = (document.getElementById('nick') || {}).value || (profile ? profile.name : 'Manager');
      LS.set('bidxi-nick', nick);
      socket.emit('join', { code, name: nick, token, session }, (r) => { if (r && r.error) toast(r.error); });
    }
    if (f.dataset.form === 'signin') {
      handleSignin(await api('/api/signin', { id: ui.id.pid, pin: data.pin }));
    }
    if (f.dataset.form === 'newprofile') {
      ui.id = { step: 'new', name: data.name, pin: data.pin };
      handleSignin(await api('/api/profile', { name: data.name, pin: data.pin }));
    }
  });
  app.addEventListener('change', (ev) => {
    if (ev.target.id !== 'budget') return;
    const b = Number(ev.target.value.replace(/[$\s]/g, ''));
    if (Number.isInteger(b) && b >= 20 && b <= 500) return act('settings', { budget: b });
    toast('The budget can be $20 to $500.');
    ev.target.value = state.settings.budget;
  });
  app.addEventListener('keydown', (ev) => { if (ev.target.id === 'budget' && ev.key === 'Enter') ev.target.blur(); });
  app.addEventListener('input', (ev) => {
    if (ev.target.dataset.input === 'rosterq') {
      ui.id.q = ev.target.value;
      const pos = ev.target.selectionStart;
      render();
      const el = app.querySelector('[data-input=rosterq]');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    }
    if (ev.target.name === 'code') ui.joinCode = ev.target.value.toUpperCase();
    if (ev.target.id === 'nick') LS.set('bidxi-nick', ev.target.value);
  });
  window.addEventListener('hashchange', () => {
    ui.view = location.hash === '#leaderboard' ? 'leaderboard' : (state ? 'game' : 'home');
    ui.lbStale = true; render();
  });

  boot();
})();
