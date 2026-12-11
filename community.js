// Community roster, PIN sign-in and the all-time leaderboard.
// Everything lives in one JSON document: in Postgres (DATABASE_URL) when deployed, or a local file otherwise.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MIN_MANAGERS = 7; // only leagues with 7+ managers count (older, smaller leagues stay stored but don't count)
const LOCAL_FILE = path.join(__dirname, '.community.json');

function emptyDoc() {
  return { nextId: 1, profiles: {}, sessions: {}, leagues: [] };
}

function norm(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/\d+$/, '');
}
function lev(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
function looksAlike(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x))) return true;
  return lev(x, y) <= (Math.min(x.length, y.length) >= 6 ? 2 : 1);
}
function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString('hex');
}
function validPin(pin) { return /^\d{4}$/.test(String(pin || '')); }
function cleanName(name) { return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20); }

class Community {
  constructor() {
    this.doc = emptyDoc();
    this.pool = null;
    this.persistent = false;
    this.saving = Promise.resolve();
    this.fails = new Map(); // profileId -> { n, until }
  }

  async init() {
    if (process.env.DATABASE_URL) {
      const { Pool } = require('pg');
      this.pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
      await this.pool.query('CREATE TABLE IF NOT EXISTS bidxi_store (id INT PRIMARY KEY, doc JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())');
      const r = await this.pool.query('SELECT doc FROM bidxi_store WHERE id = 1');
      if (r.rows[0]) this.doc = { ...emptyDoc(), ...r.rows[0].doc };
      else await this.pool.query('INSERT INTO bidxi_store (id, doc) VALUES (1, $1)', [this.doc]);
      this.persistent = true;
      console.log(`Community: Postgres, ${Object.keys(this.doc.profiles).length} profiles`);
    } else {
      if (fs.existsSync(LOCAL_FILE)) this.doc = { ...emptyDoc(), ...JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8')) };
      console.log('Community: local file (set DATABASE_URL to keep the leaderboard across restarts)');
    }
  }

  save() {
    const snapshot = JSON.stringify(this.doc);
    this.saving = this.saving.then(async () => {
      try {
        if (this.pool) await this.pool.query('UPDATE bidxi_store SET doc = $1::jsonb, updated_at = now() WHERE id = 1', [snapshot]);
        else fs.writeFileSync(LOCAL_FILE, snapshot);
      } catch (e) { console.error('Community save failed:', e.message); }
    });
    return this.saving;
  }

  // ---------- profiles ----------
  activeProfiles() {
    return Object.values(this.doc.profiles).filter((p) => !p.mergedInto);
  }
  roster() {
    return this.activeProfiles()
      .map((p) => ({ id: p.id, name: p.name, isNew: p.status === 'new', hasPin: !!p.hash }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  similar(name) {
    return this.activeProfiles().filter((p) => looksAlike(p.name, name)).map((p) => ({ id: p.id, name: p.name }));
  }
  nameTaken(name, exceptId) {
    const n = cleanName(name).toLowerCase();
    return this.activeProfiles().some((p) => p.id !== exceptId && p.name.toLowerCase() === n);
  }
  createProfile({ name, pin, status, force }) {
    name = cleanName(name);
    if (name.length < 2) return { error: 'Names need at least 2 characters.' };
    if (this.nameTaken(name)) return { error: `${name} is already on the roster. Pick it from the list instead.` };
    if (pin !== undefined && pin !== '' && !validPin(pin)) return { error: 'PINs are 4 digits.' };
    if (!force) {
      const alike = this.similar(name);
      if (alike.length) return { similar: alike };
    }
    const id = this.doc.nextId++;
    const p = { id, name, status: status || 'new', created: Date.now() };
    if (pin) { p.salt = crypto.randomBytes(8).toString('hex'); p.hash = hashPin(pin, p.salt); }
    this.doc.profiles[id] = p;
    this.save();
    return { profile: p };
  }
  // Sign in with a PIN. If the profile has no PIN yet (added by the admin or reset), this sets it.
  signIn(id, pin) {
    const p = this.doc.profiles[id];
    if (!p || p.mergedInto) return { error: 'That profile no longer exists.' };
    if (!validPin(pin)) return { error: 'Enter your 4-digit PIN.' };
    const f = this.fails.get(p.id);
    if (f && f.until > Date.now()) return { error: 'Too many wrong PINs. Try again in a few minutes.' };
    if (!p.hash) {
      p.salt = crypto.randomBytes(8).toString('hex');
      p.hash = hashPin(pin, p.salt);
      this.save();
    } else if (!crypto.timingSafeEqual(Buffer.from(hashPin(pin, p.salt), 'hex'), Buffer.from(p.hash, 'hex'))) {
      const n = (f && f.until > Date.now() - 600000 ? f.n : 0) + 1;
      this.fails.set(p.id, { n, until: n >= 5 ? Date.now() + 5 * 60000 : 0 });
      return { error: 'Wrong PIN.' };
    }
    this.fails.delete(p.id);
    return { session: this.newSession(p.id), profile: { id: p.id, name: p.name } };
  }
  newSession(profileId) {
    const token = crypto.randomBytes(24).toString('hex');
    this.doc.sessions[token] = { pid: profileId, at: Date.now() };
    this.save();
    return token;
  }
  // Resolve a session token to a live profile (following merges).
  whoIs(session) {
    if (typeof session !== 'string') return null;
    const s = this.doc.sessions[session];
    if (!s) return null;
    let p = this.doc.profiles[s.pid];
    while (p && p.mergedInto) p = this.doc.profiles[p.mergedInto];
    return p ? { id: p.id, name: p.name } : null;
  }
  signOut(session) {
    if (this.doc.sessions[session]) { delete this.doc.sessions[session]; this.save(); }
  }

  // ---------- admin ----------
  // Leagues added by hand from another site, newest first.
  importedLeagues() {
    return this.doc.leagues.filter((lg) => lg.imported).slice().reverse().map((lg) => ({
      id: lg.id, at: lg.at, size: lg.size,
      table: lg.rows.map((r) => { const id = this.resolveId(r.pid); return id ? this.doc.profiles[id].name : r.nick; }),
    }));
  }
  adminList() {
    const stats = this.statsById();
    return Object.values(this.doc.profiles)
      .filter((p) => !p.mergedInto)
      .map((p) => ({ id: p.id, name: p.name, status: p.status, hasPin: !!p.hash, created: p.created, leagues: (stats[p.id] || {}).leagues || 0 }))
      .sort((a, b) => (a.status === 'new' ? -1 : 0) - (b.status === 'new' ? -1 : 0) || a.name.localeCompare(b.name));
  }
  adminAction(type, d) {
    const p = d.id && this.doc.profiles[d.id];
    switch (type) {
      case 'add': {
        const r = this.createProfile({ name: d.name, pin: d.pin || undefined, status: 'ok', force: true });
        return r.error ? r : { ok: true };
      }
      case 'approve': if (!p) break; p.status = 'ok'; this.save(); return { ok: true };
      case 'rename': {
        if (!p) break;
        const name = cleanName(d.name);
        if (name.length < 2) return { error: 'Names need at least 2 characters.' };
        if (this.nameTaken(name, p.id)) return { error: 'Someone already has that name.' };
        p.name = name; this.save(); return { ok: true };
      }
      case 'resetpin': {
        if (!p) break;
        delete p.hash; delete p.salt;
        for (const [t, s] of Object.entries(this.doc.sessions)) if (s.pid === p.id) delete this.doc.sessions[t];
        this.save(); return { ok: true };
      }
      case 'merge': {
        const into = this.doc.profiles[d.into];
        if (!p || !into || p.id === into.id || into.mergedInto) return { error: 'Pick two different profiles.' };
        p.mergedInto = into.id;
        for (const s of Object.values(this.doc.sessions)) if (s.pid === p.id) s.pid = into.id;
        this.save(); return { ok: true };
      }
      // A league played somewhere else, typed in from its final table.
      // d: { date: 'YYYY-MM-DD', rows: [{ name, w?, d?, l?, gf?, ga? }] } in finishing order.
      case 'importleague': {
        const rows = Array.isArray(d.rows) ? d.rows : [];
        if (rows.length < 2) return { error: 'Add at least two managers, one per line, winner first.' };
        const at = Date.parse(String(d.date || ''));
        if (!Number.isFinite(at)) return { error: 'Pick the date the league was played.' };
        const byName = new Map(this.activeProfiles().map((x) => [norm(x.name), x]));
        const missing = rows.map((r) => cleanName(r.name)).filter((n) => !byName.has(norm(n)));
        if (missing.length) return { error: `Not on the roster: ${missing.join(', ')}. Add them first, or check the spelling.` };
        const seen = new Set();
        const num = (v) => Math.max(0, Math.floor(Number(v) || 0));
        const out = [];
        for (let i = 0; i < rows.length; i++) {
          const prof = byName.get(norm(cleanName(rows[i].name)));
          if (seen.has(prof.id)) return { error: `${prof.name} is in the table twice.` };
          seen.add(prof.id);
          const w = num(rows[i].w), dr = num(rows[i].d), l = num(rows[i].l);
          out.push({ pid: prof.id, nick: prof.name, pos: i + 1, p: w + dr + l, w, d: dr, l, gf: num(rows[i].gf), ga: num(rows[i].ga), pts: w * 3 + dr, best: null });
        }
        const id = 'imp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        this.doc.leagues.push({ id, at, room: 'past', size: out.length, imported: true, rows: out });
        this.doc.leagues.sort((a, b) => a.at - b.at);
        this.save();
        return { ok: true };
      }
      case 'deleteleague': {
        const i = this.doc.leagues.findIndex((lg) => lg.imported && lg.id === d.league);
        if (i < 0) return { error: 'That past league was not found.' };
        this.doc.leagues.splice(i, 1);
        this.save();
        return { ok: true };
      }
      case 'delete': {
        if (!p) break;
        // Keep their past league rows (as unranked) but drop the profile.
        delete this.doc.profiles[p.id];
        for (const [t, s] of Object.entries(this.doc.sessions)) if (s.pid === p.id) delete this.doc.sessions[t];
        this.save(); return { ok: true };
      }
    }
    return { error: 'Unknown profile or action.' };
  }

  // ---------- results ----------
  // rows: [{ pid, nick, pos, p, w, d, l, gf, ga, pts, best: { gf, ga, vs } }]
  recordLeague({ room, size, rows }) {
    if (size < MIN_MANAGERS) return false;
    const ranked = rows.filter((r) => r.pid && this.doc.profiles[r.pid]);
    if (!ranked.length) return false;
    this.doc.leagues.push({ at: Date.now(), room, size, rows: ranked });
    this.save();
    return true;
  }
  resolveId(id) {
    let p = this.doc.profiles[id];
    while (p && p.mergedInto) p = this.doc.profiles[p.mergedInto];
    return p ? p.id : null;
  }
  counted() { return this.doc.leagues.filter((lg) => lg.size >= MIN_MANAGERS); }
  statsById() {
    const out = {};
    for (const lg of this.counted()) {
      for (const r of lg.rows) {
        const id = this.resolveId(r.pid);
        if (!id) continue;
        const s = out[id] || (out[id] = { leagues: 0, titles: 0, runnerUp: 0, third: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, best: null });
        s.leagues++;
        if (r.pos === 1) s.titles++;
        if (r.pos === 2) s.runnerUp++;
        if (r.pos === 3) s.third++;
        s.w += r.w; s.d += r.d; s.l += r.l; s.gf += r.gf; s.ga += r.ga; s.pts += r.pts;
        if (r.best && (!s.best || r.best.gf - r.best.ga > s.best.gf - s.best.ga)) s.best = r.best;
      }
    }
    return out;
  }
  leaderboard() {
    const stats = this.statsById();
    const rows = this.activeProfiles()
      .filter((p) => stats[p.id])
      .map((p) => { const s = stats[p.id]; return { id: p.id, name: p.name, titles: s.titles, runnerUp: s.runnerUp, third: s.third }; })
      .sort((a, b) => b.titles - a.titles || b.runnerUp - a.runnerUp || b.third - a.third || a.name.localeCompare(b.name));
    const recent = this.counted().slice(-8).reverse().map((lg) => ({
      at: lg.at, size: lg.size,
      winner: (() => { const r = lg.rows.find((x) => x.pos === 1); const id = r && this.resolveId(r.pid); return id ? this.doc.profiles[id].name : (r ? r.nick : 'A guest'); })(),
    }));
    return { rows, recent, persistent: this.persistent, minManagers: MIN_MANAGERS, totalLeagues: this.counted().length };
  }
}

module.exports = { Community, MIN_MANAGERS };
