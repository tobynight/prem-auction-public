// Prem Auction server: static files, community API and Socket.IO game rooms.
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { parsePlayers } = require('./shared/rules');
const { Game } = require('./shared/game');
const { Community } = require('./community');

const DATA_DIR = path.join(__dirname, 'shared', 'data');
const FILES = ['gk.txt', 'cb.txt', 'fb.txt', 'cm.txt', 'wide.txt', 'st.txt'];
const PLAYERS = parsePlayers(
  FILES.filter((f) => fs.existsSync(path.join(DATA_DIR, f))).map((f) => fs.readFileSync(path.join(DATA_DIR, f), 'utf8'))
);
const PLAYERS_JSON = JSON.stringify(PLAYERS);
console.log(`Loaded ${PLAYERS.length} footballers`);

const community = new Community();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '20kb' }));
// The page can also be hosted as a separate static site (it loads instantly while this server
// wakes up). ALLOWED_ORIGINS lists those sites, comma-separated, e.g. https://prem-auction-site.onrender.com
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'content-type, x-session, x-admin-password');
    res.set('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
// The socket.io browser client, at a fixed path the static site copies too.
const SIO_CLIENT = path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.min.js');
app.get('/vendor/socket.io.min.js', (req, res) => res.sendFile(SIO_CLIENT));
// Small files: always revalidate (ETag) so players get updates as soon as a new version deploys.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.use('/shared', express.static(path.join(__dirname, 'shared'), { maxAge: 0 }));
app.get('/api/players', (req, res) => {
  // Revalidate every time (cheap via ETag) so a deploy never leaves cards showing old ratings.
  res.set('Cache-Control', 'no-cache');
  res.type('application/json').send(PLAYERS_JSON);
});
app.get('/healthz', (req, res) => res.send('ok'));
// How many games are under way, so a deploy (which restarts the server and ends them) can wait.
app.get('/api/live', (req, res) => {
  const live = [...rooms.values()].filter((r) => !['lobby', 'finished'].includes(r.game.phase) && Date.now() - (r.lastActive || 0) < 30 * 60000);
  res.json({ live: live.length, managers: live.reduce((n, r) => n + r.game.managers.filter((m) => m.connected).length, 0) });
});

// ---------- community ----------
const session = (req) => req.get('x-session') || '';
app.get('/api/roster', (req, res) => res.json({ roster: community.roster(), me: community.whoIs(session(req)) }));
app.post('/api/signin', (req, res) => {
  const { id, pin } = req.body || {};
  res.json(community.signIn(Number(id), String(pin || '')));
});
app.post('/api/profile', (req, res) => {
  const { name, pin, force } = req.body || {};
  if (!/^\d{4}$/.test(String(pin || ''))) return res.json({ error: 'Choose a 4-digit PIN.' });
  const r = community.createProfile({ name, pin: String(pin), status: 'new', force: !!force });
  if (r.error || r.similar) return res.json(r);
  res.json(community.signIn(r.profile.id, String(pin)));
});
app.post('/api/signout', (req, res) => { community.signOut(session(req)); res.json({ ok: true }); });
app.get('/api/leaderboard', (req, res) => res.json(community.leaderboard()));

// Admin: protected by the ADMIN_PASSWORD environment variable.
let adminFails = 0;
function adminOk(req, res) {
  const want = process.env.ADMIN_PASSWORD;
  if (!want) { res.status(503).json({ error: 'Set ADMIN_PASSWORD on the server to use the admin page.' }); return false; }
  const got = String(req.get('x-admin-password') || '');
  const a = crypto.createHash('sha256').update(got).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  if (adminFails > 20 || !crypto.timingSafeEqual(a, b)) {
    adminFails++;
    setTimeout(() => { adminFails = Math.max(0, adminFails - 1); }, 10 * 60000);
    res.status(401).json({ error: 'Wrong admin password.' });
    return false;
  }
  return true;
}
app.post('/api/admin/list', (req, res) => {
  if (!adminOk(req, res)) return;
  res.json({ profiles: community.adminList(), past: community.importedLeagues(), persistent: community.persistent });
});
// Admin: games in progress.
app.post('/api/admin/rooms', (req, res) => {
  if (!adminOk(req, res)) return;
  const list = [...rooms.entries()].filter(([, r]) => r.game.phase !== 'finished').map(([code, r]) => {
    const g = r.game, a = g.auction;
    const lot = a && a.lot && a.lot.pid != null ? g.playerById(a.lot.pid) : null;
    return { code, phase: g.phase, round: a && a.group, managers: g.managers.map((m) => m.name),
      onSale: lot ? lot.name : null };
  });
  res.json({ rooms: list });
});
app.post('/api/admin/act', (req, res) => {
  if (!adminOk(req, res)) return;
  const { type, ...d } = req.body || {};
  res.json(community.adminAction(String(type || ''), d));
});

// ---------- rooms ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false } });

const rooms = new Map(); // code -> { game, lastActive, recorded, chat, chatN, chatters }
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newCode() {
  for (let i = 0; i < 1000; i++) {
    let c = '';
    for (let j = 0; j < 4; j++) c += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
  throw new Error('No room codes left');
}

// At most one state message per room every 40ms: a burst of actions (or a misbehaving client
// spamming them) is merged into one update instead of flooding every socket's send buffer.
const BROADCAST_GAP_MS = 40;
function broadcast(code) {
  const room = rooms.get(code);
  if (!room) return;
  const wait = (room.lastSent || 0) + BROADCAST_GAP_MS - Date.now();
  if (wait > 0) {
    if (!room.sendTimer) room.sendTimer = setTimeout(() => { room.sendTimer = null; broadcast(code); }, wait);
    return;
  }
  room.lastSent = Date.now();
  room.lastActive = Date.now();
  const g = room.game;
  if (g.phase === 'finished' && !room.recorded) {
    room.recorded = true;
    room.counted = community.recordLeague(g.leagueSummary());
  } else if (g.phase !== 'finished') {
    room.recorded = false;
    room.counted = false;
  }
  const state = g.publicState(Date.now());
  if (g.phase === 'finished') state.counted = room.counted;
  // Spectator names, one per person (a spectator with two tabs open counts once).
  const watching = new Map();
  for (const id of io.sockets.adapter.rooms.get(code) || []) {
    const s = io.sockets.sockets.get(id);
    if (s && !s.data.mid && s.data.spec) watching.set(s.data.spec.token, s.data.spec.name);
  }
  state.spectators = [...watching.values()];
  io.to(code).emit('state', state);
}

// ---------- chat ----------
const CHAT_KEEP = 100, CHAT_MAX = 200, CHAT_BURST = 5, CHAT_WINDOW_MS = 6000;
// One line of plain text: no control characters, no invisible ones that reorder or hide text.
function cleanChat(t) {
  if (typeof t !== 'string') return '';
  const line = t.slice(0, 5000).replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(line)) return '';
  return Array.from(line).slice(0, CHAT_MAX).join('').trim(); // by character, so an emoji is never cut in half
}
// One entry per person (by token, so reconnecting doesn't reset the limit). Spectators have no
// manager id, so they get a public one here: their token must never be sent to others.
function chatter(room, token) {
  let c = room.chatters.get(token);
  if (!c) room.chatters.set(token, c = { id: 'w' + crypto.randomBytes(6).toString('hex'), times: [] });
  return c;
}
// False when this person has sent too many messages in the last few seconds.
function chatAllowed(times, now) {
  while (times.length && now - times[0] >= CHAT_WINDOW_MS) times.shift();
  return times.length < CHAT_BURST;
}
function sendChatLog(socket, code, me) {
  const room = rooms.get(code);
  if (room) socket.emit('chatlog', { code, me, messages: room.chat });
}

function attach(socket, code, manager) {
  if (socket.data.code && socket.data.code !== code) socket.leave(socket.data.code);
  socket.data.code = code;
  socket.data.mid = manager.id;
  socket.join(code);
  socket.emit('joined', { code, id: manager.id, token: manager.token });
  sendChatLog(socket, code, manager.id);
}

// People who open the link after the game has started watch without a team.
function spectate(socket, code, token, name) {
  if (socket.data.code && socket.data.code !== code) socket.leave(socket.data.code);
  socket.data.code = code;
  socket.data.mid = null;
  socket.data.spec = { token, name: String(name || '').trim().slice(0, 18) || 'Someone' };
  socket.join(code);
  socket.emit('joined', { code, id: null, spectator: true });
  sendChatLog(socket, code, chatter(rooms.get(code), token).id);
}

function validToken(t) {
  return typeof t === 'string' && t.length >= 8 && t.length <= 64;
}

io.on('connection', (socket) => {
  // Every handler gets an object payload and a callable ack, and an exception in one handler
  // never takes the process (and every room in it) down.
  const on = socket.on.bind(socket);
  socket.on = (ev, fn) => on(ev, (payload, ack) => {
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const reply = typeof ack === 'function' ? ack : () => {};
    try { fn(p, reply); } catch (e) {
      console.error('handler ' + ev + ' failed:', e);
      try { reply({ error: 'Something went wrong. Try again.' }); } catch (_) { /* ignore */ }
    }
  });
  let created = 0;
  socket.on('create', ({ name, token, session } = {}, ack) => {
    if (!validToken(token)) return ack && ack({ error: 'Refresh the page and try again.' });
    if (++created > 20 || rooms.size >= 2000) return ack && ack({ error: 'Too many rooms right now. Try again in a while.' });
    const code = newCode();
    const game = new Game(code, PLAYERS);
    rooms.set(code, { game, lastActive: Date.now(), recorded: false, chat: [], chatN: 0, chatters: new Map() });
    const r = game.addManager(name, token, community.whoIs(session));
    attach(socket, code, r.manager);
    ack && ack({ ok: true, code });
    broadcast(code);
  });

  socket.on('join', ({ code, name, token, session } = {}, ack) => {
    code = String(code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return ack && ack({ error: `There's no room called ${code || 'that'}. Check the code with your host.` });
    if (!validToken(token)) return ack && ack({ error: 'Refresh the page and try again.' });
    if (room.game.isBanned(token)) return ack && ack({ error: 'The host removed you from this game.' });
    const existing = room.game.findByToken(token);
    if (existing && !existing.left) {
      room.game.setConnected(existing.id, true);
      attach(socket, code, existing);
    } else if (room.game.phase !== 'lobby') {
      spectate(socket, code, token, name);
    } else {
      const r = room.game.addManager(name, token, community.whoIs(session));
      if (r.error) return ack && ack({ error: r.error });
      attach(socket, code, r.manager);
    }
    ack && ack({ ok: true, code });
    broadcast(code);
  });

  socket.on('resume', ({ code, token, name } = {}, ack) => {
    code = String(code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room || !validToken(token) || room.game.isBanned(token)) return ack && ack({ error: 'gone' });
    const m = room.game.findByToken(token);
    if (!m || m.left) {
      // A spectator reloading the page keeps watching.
      if (room.game.phase === 'lobby') return ack && ack({ error: 'gone' });
      spectate(socket, code, token, name);
      ack && ack({ ok: true, code });
      return broadcast(code);
    }
    room.game.setConnected(m.id, true);
    attach(socket, code, m);
    ack && ack({ ok: true, code });
    broadcast(code);
  });

  socket.on('leave', () => {
    const { code, mid } = socket.data;
    const room = code && rooms.get(code);
    if (!room) return;
    if (mid && room.game.phase === 'lobby') room.game.removeManager(mid);
    else if (mid) room.game.setConnected(mid, false);
    socket.leave(code);
    socket.data = {};
    broadcast(code);
  });

  socket.on('act', ({ type, data } = {}, ack) => {
    const { code, mid } = socket.data;
    const room = code && rooms.get(code);
    if (!room) return ack && ack({ error: 'You are not in a room.' });
    if (typeof type !== 'string') return ack && ack({ error: 'Bad request.' });
    const err = room.game.action(mid, type, data && typeof data === 'object' ? data : {}, Date.now());
    ack && ack(err ? { error: err } : { ok: true });
    if (!err && type === 'kick') {
      for (const id of [...(io.sockets.adapter.rooms.get(code) || [])]) {
        const s = io.sockets.sockets.get(id);
        if (s && s.data.mid === data.id) {
          s.emit('kicked', { code });
          s.leave(code);
          s.data = {};
        }
      }
    }
    if (!err) broadcast(code);
  });

  const chatTimes = []; // this connection's own limit, so swapping tokens doesn't get round the other one
  socket.on('chat', ({ text } = {}, ack) => {
    const { code, mid, spec } = socket.data;
    const room = code && rooms.get(code);
    if (!room) return ack && ack({ error: 'You are not in a room.' });
    const m = mid && room.game.get(mid);
    if (mid ? !m || m.left : !spec) return ack && ack({ error: 'You are not in this game.' });
    const line = cleanChat(text);
    if (!line) return ack && ack({ error: 'Type a message first.' });
    const now = Date.now();
    const who = chatter(room, m ? m.token : spec.token);
    if (!chatAllowed(who.times, now) || !chatAllowed(chatTimes, now)) return ack && ack({ error: 'Slow down a little.' });
    who.times.push(now);
    chatTimes.push(now);
    const msg = { n: ++room.chatN, id: m ? m.id : who.id, name: m ? m.name : spec.name, color: m ? m.color : null, spec: !m, text: line, at: now };
    room.chat.push(msg);
    if (room.chat.length > CHAT_KEEP) room.chat.shift();
    room.lastActive = now;
    io.to(code).emit('chat', msg);
    ack && ack({ ok: true });
  });

  socket.on('disconnect', () => {
    const { code, mid } = socket.data;
    const room = code && rooms.get(code);
    if (!room) return;
    if (!mid) return broadcast(code); // a spectator left: refresh the watchers pill
    const others = [...(io.sockets.adapter.rooms.get(code) || [])]
      .map((id) => io.sockets.sockets.get(id))
      .some((s) => s && s.data.mid === mid);
    if (!others) {
      room.game.setConnected(mid, false);
      broadcast(code);
    }
  });
});

// Game clock.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    try {
      if (room.game.tick(now)) broadcast(code);
    } catch (e) {
      console.error(`Room ${code} tick failed:`, e);
    }
  }
}, 100);

// Clean up idle rooms after 3 hours.
setInterval(() => {
  const cutoff = Date.now() - 3 * 60 * 60 * 1000;
  for (const [code, room] of rooms) if (room.lastActive < cutoff) rooms.delete(code);
}, 10 * 60 * 1000);

const PORT = process.env.PORT || 3000;
community.init().then(() => {
  server.listen(PORT, () => console.log(`Prem Auction running on http://localhost:${PORT}`));
}).catch((e) => {
  console.error('Could not start the community store:', e);
  process.exit(1);
});
