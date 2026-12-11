// Authoritative game state for one room. Pure logic: the server calls action() and tick(now).
(function (root) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const R = isNode ? require('./rules') : root.BIDXI_RULES;
  const S = isNode ? require('./sim') : root.BIDXI_SIM;
  const { POS_GROUP, ROUNDS, FORMATIONS, MENTALITIES, STYLES, groupCounts, autoLineup } = R;
  const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k); // rejects inherited keys like 'constructor'

  const { COLORS } = R;
  const MAX_MANAGERS = 20;
  const BUDGET = 100;
  const SQUAD = 11;
  const REVEAL_MS = 0; // bidding opens the moment a player is shown

  const QUICK_MS = 2600; // how long each $1 quick sale stays on screen
  const RESULT_MS = 1800;
  const DRAMA_P = +((typeof process !== 'undefined' && process.env && process.env.DRAMA_P) || 0.45); // share of leagues where a runaway leader gets reined in until the last day
  const INTRO_MS = 2200; // the full-screen title at the start of each phase and auction round
  const BLIP_MS = 15000; // offline for less than this and you still count as bidding on the card that is up
  const RETURN_MS = 60000; // with only offline managers left to bid, the auction waits this long for them
  const CLOSING_MS = 4000; // a bid nobody can top still stays up this long before it sells
  const COLLIDE_MS = 700; // bids this close together count as pressed at the same time
  const FORMATION_MS = 40000;
  const PLAN_SQUEEZE = Number((typeof process !== 'undefined' && process.env && process.env.PLAN_SQUEEZE) || 0.45); // how far apart neighbours in the final table end up, as a share of their natural gap // time to pick a formation; whatever is selected when it runs out counts
  const SETUP_MS = 60000; // time everyone gets to set lineup and tactics before the league kicks off
  const SPEEDS = Object.keys(R.PACE).map(Number);

  // Share of lots per tier, by star-power setting.
  const TIERS = [
    { min: 90, max: 99 }, { min: 85, max: 89 }, { min: 80, max: 84 }, { min: 75, max: 79 }, { min: 71, max: 74 }, { min: 0, max: 70 },
  ];
  const QUOTAS = {
    // Share of each tier in a round's pool (90+, 85-89, 80-84, 75-79, 71-74, 70 and under). Tuned in test/balance.js.
    fewer: [0.05, 0.18, 0.4, 0.28, 0.07, 0.02],
    normal: [0.08, 0.24, 0.4, 0.21, 0.055, 0.015],
    more: [0.12, 0.3, 0.385, 0.15, 0.035, 0.01],
  };

  function shuffle(arr, rand) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

  // Running match stats up to minute index t, from the per-minute flow and the events so far.
  function liveStats(sim, t) {
    const z = () => ({ poss: 0, shots: 0, sot: 0, xg: 0, att: 0, big: 0, yel: 0, red: 0 });
    const st = { h: z(), a: z() };
    for (const f of sim.flow) {
      if (f.i > t) break;
      if (f.ht) continue;
      const x = st[f.p];
      x.poss++;
      if (f.z >= 70) x.att++;
      if (f.s) { x.shots++; x.xg += f.xg || 0; if (f.goal || f.shot === 'save') x.sot++; if ((f.xg || 0) >= 0.3) x.big++; }
    }
    for (const e of sim.events) { if (e.i > t) break; if (e.type === 'yellow') st[e.team].yel++; if (e.type === 'red') st[e.team].red++; }
    const tot = st.h.poss + st.a.poss || 1;
    st.h.poss = Math.round((st.h.poss / tot) * 100); st.a.poss = 100 - st.h.poss;
    st.h.xg = +st.h.xg.toFixed(2); st.a.xg = +st.a.xg.toFixed(2);
    return st;
  }

  class Game {
    constructor(code, players, opts = {}) {
      this.code = code;
      this.players = players;
      this.byId = {};
      for (const p of players) this.byId[p.id] = p;
      this.rand = S.rng(opts.seed || (Date.now() ^ Math.floor(Math.random() * 1e9)));
      this.managers = [];
      this.phase = 'lobby';
      this.settings = { timer: 10, stars: 'normal', capacity: 10, budget: BUDGET };
      this.auction = null;
      this.league = null;
      this.log = [];
      this.version = 0;
      this.academy = 0;
      this.extraPlayers = {};
      this.banned = new Set();
      this.kicked = [];
    }
    isBanned(token) { return this.banned.has(token); }

    // ---------- managers ----------
    addManager(name, token, profile) {
      if (this.phase !== 'lobby') return { error: 'This game has already started.' };
      if (this.managers.length >= this.settings.capacity) return { error: `This room is full (${this.settings.capacity} managers). Ask the host to make room.` };
      if (profile && this.managers.some((m) => m.profileId === profile.id)) return { error: `${profile.name} is already in this room.` };
      const clean = String(name || '').trim().slice(0, 16) || 'Manager';
      let finalName = clean, n = 2;
      while (this.managers.some((m) => m.name.toLowerCase() === finalName.toLowerCase())) finalName = `${clean} ${n++}`;
      const used = new Set(this.managers.map((m) => m.color));
      const m = {
        id: 'm' + Math.floor(this.rand() * 1e9).toString(36),
        token,
        name: finalName,
        color: COLORS.find((c) => !used.has(c)) || COLORS[0],
        host: this.managers.length === 0,
        connected: true,
        budget: this.settings.budget,
        formation: null,
        squad: [],
        lineup: [],
        tactic: { mentality: 'balanced', style: 'tiki' },
        ready: false,
        lobbyReady: false,
        profileId: profile ? profile.id : null,
        profileName: profile ? profile.name : null,
      };
      this.managers.push(m);
      if (!this.ownerId) this.ownerId = m.id; // the room's creator; see setConnected
      this.touch();
      return { manager: m };
    }
    findByToken(token) { return this.managers.find((m) => m.token === token); }
    get(id) { return this.managers.find((m) => m.id === id); }
    host() { return this.managers.find((m) => m.host); }
    setConnected(id, on) {
      const m = this.get(id);
      if (!m) return;
      // First one back after the whole room dropped (a server or wifi outage): everyone else gets the
      // full time to return from now, not from when they dropped.
      if (on && !this.managers.some((x) => x.connected)) for (const x of this.managers) if (x.offlineSince != null) x.offlineSince = this.clock || 0;
      m.connected = on;
      m.offlineSince = on ? null : (this.clock || 0);
      if (!on && m.host) {
        const next = this.managers.find((x) => x.connected && !x.left && x.id !== id);
        if (next) { m.host = false; next.host = true; }
      }
      // Whoever created the room gets host back when they reconnect (a reload or a locked phone
      // shouldn't cost them control); otherwise anyone reconnecting to a hostless room takes it.
      if (on && (m.id === this.ownerId || !this.host())) {
        for (const x of this.managers) x.host = false;
        m.host = true;
      }
      if (this.phase === 'auction') {
        const now = this.clock || Date.now();
        // Someone the auction was waiting for is back: carry on.
        if (on && this.auction.lot && this.auction.lot.waitFor) this.nextLot(now);
        else this.checkLotResolution(now);
      }
      this.touch();
    }
    removeManager(id) {
      if (this.phase !== 'lobby') return;
      const m = this.get(id);
      this.managers = this.managers.filter((x) => x.id !== id);
      if (m && m.host && this.managers[0]) (this.managers.find((x) => x.connected) || this.managers[0]).host = true;
      this.touch();
    }
    touch() { this.version++; }
    playerById(id) { return this.byId[id] || this.extraPlayers[id]; }

    // ---------- helpers ----------
    need(m, group) {
      if (!m.formation) return 0;
      const want = groupCounts(m.formation)[group];
      const have = m.squad.filter((s) => POS_GROUP[this.playerById(s.pid).pos] === group).length;
      return Math.max(0, want - have);
    }
    openSlots(m) { return SQUAD - m.squad.length; }
    maxBid(m) { return m.budget - (this.openSlots(m) - 1); }

    // ---------- actions ----------
    action(mid, type, data = {}, now = Date.now()) {
      this.clock = now;
      const m = this.get(mid);
      if (!m) return 'You are not in this room.';
      const fn = this['act_' + type];
      if (!fn) return 'Unknown action.';
      const err = fn.call(this, m, data, now);
      if (!err) this.touch();
      return err || null;
    }

    act_settings(m, d) {
      if (!m.host || this.phase !== 'lobby') return 'Only the host can change settings in the lobby.';
      if (own(QUOTAS, d.stars)) this.settings.stars = d.stars;
      if (d.capacity !== undefined) {
        const c = Math.round(Number(d.capacity));
        if (!(c >= 2 && c <= MAX_MANAGERS)) return `Rooms hold 2 to ${MAX_MANAGERS} managers.`;
        if (c < this.managers.length) return `There are already ${this.managers.length} managers here. Remove someone first.`;
        this.settings.capacity = c;
      }
      if (d.budget !== undefined) {
        const b = Number(d.budget);
        if (!(Number.isInteger(b) && b >= 20 && b <= 500)) return 'The budget can be $20 to $500.';
        this.settings.budget = b;
        for (const x of this.managers) x.budget = b;
      }
    }
    // "I'm ready" in the lobby is only an AFK indicator; the host can always start.
    act_lobbyready(m, d) {
      if (this.phase !== 'lobby') return 'Not now.';
      m.lobbyReady = d.ready !== false;
    }
    act_startauction(m, d, now) {
      if (!m.host || this.phase !== 'formation') return 'Only the host can start the auction.';
      this.endFormation(now);
    }
    // Managers can switch formation freely until the clock runs out (or the host starts early);
    // whatever is selected then counts, and anyone who never picked gets 4-4-2.
    endFormation(now) {
      for (const x of this.managers) if (!x.formation) x.formation = '4-4-2';
      this.formationEndsAt = null;
      this.startAuction(now);
    }
    // Host can boot anyone at any stage. Booted tokens cannot rejoin this room.
    act_kick(m, d, now) {
      if (!m.host) return 'Only the host can remove managers.';
      const t = this.get(d.id);
      if (!t) return 'That manager has already gone.';
      if (t.id === m.id) return 'You cannot remove yourself.';
      if (t.left) return 'They have already left.';
      const preLeague = ['formation', 'auction', 'setup'].includes(this.phase);
      if (preLeague && this.managers.length <= 2) return 'You need at least 2 managers to keep playing.';
      this.banned.add(t.token);
      this.kicked.push(t.id);
      if (this.phase === 'lobby' || preLeague) {
        if (this.phase === 'auction' && this.auction) {
          const a = this.auction;
          // Their footballers go back into the pool for this or later rounds.
          for (const s of t.squad) {
            a.used.delete(s.pid);
            const g = POS_GROUP[this.playerById(s.pid).pos];
            if (g === a.group) a.pool.push(s.pid);
          }
          const lot = a.lot;
          if (lot && lot.state === 'open') {
            lot.skipped = lot.skipped.filter((x) => x !== t.id);
            if (lot.leader === t.id) {
              const prev = lot.bids.filter((b) => b.id !== t.id && !lot.skipped.includes(b.id) && this.get(b.id) && b.amount <= this.maxBid(this.get(b.id))).pop();
              lot.leader = prev ? prev.id : null;
              lot.bid = prev ? prev.amount : 0;
              if (!prev) this.offerNext(now);
              lot.endsAt = now + this.settings.timer * 1000;
            }
            lot.bids = lot.bids.filter((b) => b.id !== t.id);
          }
        }
        this.managers = this.managers.filter((x) => x.id !== t.id);
        // A lot they just won is showing as sold: move straight on so nobody's screen points at them.
        if (this.phase === 'auction' && this.auction && this.auction.lot && this.auction.lot.state !== 'open' && (this.auction.lot.leader === t.id || this.auction.lot.waitFor)) this.nextLot(now);
        else if (this.phase === 'auction') this.checkLotResolution(now);
      } else {
        // League already running: their team stays so fixtures and the table stay valid.
        t.left = true;
        t.connected = false;
        t.ready = true;
      }
    }
    act_color(m, d) {
      if (this.phase !== 'lobby') return 'You can only change colour in the lobby.';
      if (!COLORS.includes(d.color)) return 'Unknown colour.';
      const taken = this.managers.find((x) => x.id !== m.id && x.color === d.color);
      if (taken) return `${taken.name} already has that colour.`;
      m.color = d.color;
    }
    act_start(m, d, now) {
      if (!m.host) return 'Only the host can start.';
      if (this.phase !== 'lobby') return 'Already started.';
      if (this.managers.length < 2) return 'You need at least 2 managers.';
      this.phase = 'formation';
      this.formationEndsAt = now + INTRO_MS + FORMATION_MS;
      this.startedFormationAt = now + INTRO_MS;
    }
    act_formation(m, d, now) {
      if (!own(FORMATIONS, d.formation)) return 'Unknown formation.';
      if (this.phase === 'formation') {
        m.formation = d.formation;
        // Once everyone has picked, start soon instead of waiting out the clock (3s to change your mind).
        if (this.managers.every((x) => x.left || x.formation)) this.formationEndsAt = Math.min(this.formationEndsAt, Math.max(now, this.startedFormationAt || 0) + 3000);
        return;
      }
      if (this.phase === 'setup') {
        m.formation = d.formation;
        m.lineup = autoLineup(m.formation, m.squad.map((s) => this.playerById(s.pid)));
        m.ready = false;
        return;
      }
      return 'You cannot change formation right now.';
    }
    act_bid(m, d, now) {
      const a = this.auction;
      if (this.phase !== 'auction' || !a || !a.lot || a.lot.state !== 'open') return 'No player is up for sale.';
      const lot = a.lot;
      if (d.lot != null && d.lot !== lot.lotNo) return 'That player has already gone.';
      if (now < lot.opensAt) return 'Bidding opens in a moment.';
      if (lot.leader === m.id) return 'You already have the top bid.';
      if (lot.skipped.includes(m.id)) return "You're out on this player.";
      if (this.need(m, a.group) <= 0) return 'Your ' + a.group.toLowerCase() + ' are full.';
      const max = this.maxBid(m);
      let amount;
      if (d.kind === 'allin') amount = max;
      else if (d.kind === 'custom') {
        // A typed price is exact: it is never rounded, raised or cut down to something else.
        amount = d.to;
        if (!Number.isInteger(amount) || amount < 1) return 'Type a whole number of dollars.';
        if (amount > max) return `You can bid at most $${max}.`;
        if (amount <= lot.bid) return `The price is now $${lot.bid}. Bid more than that.`;
      }
      else {
        // The client sends the price it is aiming for (what it saw plus the step it pressed).
        const inc = { 1: 1, 5: 5, 10: 10 }[d.inc] || 1;
        const to = Number.isFinite(d.to) ? Math.floor(d.to) : Number.isFinite(d.base) ? d.base + inc : lot.bid + inc;
        amount = to;
        if (amount <= lot.bid) {
          // Two managers pressed at almost the same moment. Both bids count: the later one tops it by $1,
          // so a faster connection never simply wins the tie.
          const last = lot.bids[lot.bids.length - 1];
          if (last && now - last.at <= COLLIDE_MS && lot.bid - amount < 10) amount = lot.bid + 1;
          else return 'The price is now $' + lot.bid + '.';
        }
      }
      amount = Math.min(amount, max);
      if (amount <= lot.bid) return `You can bid at most $${max}.`;
      lot.bid = amount;
      lot.leader = m.id;
      lot.skipped = lot.skipped.filter((x) => x !== m.id);
      lot.endsAt = now + this.settings.timer * 1000;
      lot.bids.push({ id: m.id, amount, at: now });
      lot.closing = false;
      this.checkLotResolution(now);
    }
    act_skip(m, d, now) {
      const a = this.auction;
      if (this.phase !== 'auction' || !a || !a.lot || a.lot.state !== 'open') return 'No player is up for sale.';
      const lot = a.lot, pass = this.canPass(m, lot);
      if (lot.leader === m.id && !pass) return lot.auto === m.id ? 'This one is yours unless someone bids more.' : 'You have the top bid.';
      if (!lot.skipped.includes(m.id)) lot.skipped.push(m.id);
      if (pass) {
        this.offerNext(now);
        lot.endsAt = Math.max(lot.endsAt, now + CLOSING_MS);
        lot.closing = false;
      }
      this.checkLotResolution(now);
    }
    act_lineup(m, d) {
      if (this.phase !== 'setup') return 'You can only change your lineup before the league.';
      const ids = m.squad.map((s) => s.pid);
      if (!Array.isArray(d.lineup) || d.lineup.length !== FORMATIONS[m.formation].length) return 'Invalid lineup.';
      if (new Set(d.lineup).size !== d.lineup.length || !d.lineup.every((x) => ids.includes(x))) return 'Invalid lineup.';
      m.lineup = d.lineup.slice();
      m.ready = false;
    }
    act_autolineup(m) {
      if (this.phase !== 'setup') return 'Not now.';
      // Best fit: the formation and XI with the highest team overall. Ties go to the higher total
      // of slot ratings, then to the formation already picked.
      const squad = m.squad.map((s) => this.playerById(s.pid));
      const by = new Proxy({}, { get: (_, k) => this.playerById(Number(k)) });
      let best = null;
      for (const formation of [m.formation, ...Object.keys(FORMATIONS).filter((f) => f !== m.formation)]) {
        const lineup = autoLineup(formation, squad);
        const ovr = S.teamRatings({ formation, lineup, tactic: m.tactic }, by).ovr;
        const sum = FORMATIONS[formation].reduce((t, [pos], i) => t + R.slotRating(this.playerById(lineup[i]), pos), 0);
        if (!best || ovr > best.ovr || (ovr === best.ovr && sum > best.sum)) best = { formation, lineup, ovr, sum };
      }
      m.formation = best.formation;
      m.lineup = best.lineup;
      m.ready = false;
    }
    act_tactic(m, d) {
      if (this.phase !== 'setup') return 'You can only change tactics before the league.';
      if (own(MENTALITIES, d.mentality)) m.tactic.mentality = d.mentality;
      if (own(STYLES, d.style)) m.tactic.style = d.style;
      m.ready = false;
    }
    act_ready(m, d, now) {
      if (this.phase !== 'setup') return 'Not now.';
      m.ready = d.ready !== false;
      // Everyone ready: kick off a moment later instead of waiting out the clock.
      if (this.setupEndsAt && this.managers.every((x) => x.left || x.ready)) this.setupEndsAt = Math.min(this.setupEndsAt, now + 1500);
    }
    act_forcestart(m, d, now) {
      if (!m.host || this.phase !== 'setup') return 'Only the host can do that.';
      this.startLeague(now);
    }
    act_speed(m, d, now) {
      if (!m.host || this.phase !== 'league') return 'Only the host controls the speed.';
      if (!SPEEDS.includes(d.speed)) return 'Unknown speed.';
      const L = this.league;
      if (L.stage === 'live') {
        const cur = this.liveTick(now);
        L.speed = d.speed;
        L.anchorTick = cur;
        L.anchorAt = Math.max(now, L.anchorAt);
      } else L.speed = d.speed;
    }
    act_pause(m, d, now) {
      if (!m.host || this.phase !== 'league') return 'Only the host can pause.';
      const L = this.league;
      if (L.stage !== 'live') return 'Nothing to pause.';
      // Pausing during a goal or half time keeps what is left of that stop for when play resumes.
      if (L.paused) { L.paused = false; L.anchorAt = now + (L.holdLeft || 0); L.holdLeft = 0; }
      else { L.anchorTick = this.liveTick(now); L.holdLeft = Math.max(0, L.anchorAt - now); L.paused = true; }
    }
    act_skipft(m, d, now) {
      if (!m.host || this.phase !== 'league') return 'Only the host can skip.';
      const L = this.league;
      if (L.stage === 'pre') this.kickOff(now);
      if (L.stage !== 'live') return 'Nothing to skip.';
      this.finishMatchday(now);
    }
    act_next(m, d, now) {
      if (!m.host || this.phase !== 'league') return 'Only the host can continue.';
      const L = this.league;
      if (L.stage === 'post') this.advanceMatchday(now);
      else if (L.stage === 'pre') this.kickOff(now);
    }
    act_rematch(m, d, now) {
      if (!m.host || this.phase !== 'finished') return 'Only the host can restart.';
      for (const x of this.managers) {
        Object.assign(x, { budget: this.settings.budget, formation: null, squad: [], lineup: [], ready: false, lobbyReady: false, tactic: { mentality: 'balanced', style: 'tiki' } });
      }
      this.auction = null; this.league = null; this.log = [];
      this.managers = this.managers.filter((x) => x.connected);
      if (!this.host() && this.managers[0]) this.managers[0].host = true;
      this.phase = 'lobby';
    }

    // ---------- auction ----------
    buildPool(group, exclude) {
      const quotas = QUOTAS[this.settings.stars] || QUOTAS.normal;
      const totalNeed = this.managers.reduce((s, m) => s + this.need(m, group), 0);
      const size = Math.max(totalNeed * 2 + 4, 10);
      const candidates = this.players.filter((p) => POS_GROUP[p.pos] === group && !exclude.has(p.id));
      const pool = [];
      TIERS.forEach((t, i) => {
        const inTier = shuffle(candidates.filter((p) => p.ovr >= t.min && p.ovr <= t.max), this.rand);
        // Round by chance, so a small pool (keepers) still sometimes gets a star.
        const want = size * quotas[i];
        pool.push(...inTier.slice(0, Math.floor(want) + (this.rand() < want % 1 ? 1 : 0)));
      });
      // Top up if a tier ran short.
      if (pool.length < size) {
        const have = new Set(pool.map((p) => p.id));
        pool.push(...shuffle(candidates.filter((p) => !have.has(p.id) && p.ovr >= 75), this.rand).slice(0, size - pool.length));
      }
      return shuffle(pool.map((p) => p.id), this.rand);
    }
    makeAcademy(group) {
      const pos = { DEF: 'CB', MID: 'CM', FWD: 'ST', GK: 'GK' }[group];
      const id = 900000 + ++this.academy;
      const ovr = 70 + Math.floor(this.rand() * 4);
      const s = () => 58 + Math.floor(this.rand() * 20);
      const p = pos === 'GK'
        ? { id, name: `Academy Keeper ${this.academy}`, ovr, pos, alts: [], era: 'C', DIV: s(), HAN: s(), KIC: s(), REF: s(), SPD: s(), POSN: s() }
        : { id, name: `Academy Kid ${this.academy}`, ovr, pos, alts: [], era: 'C', PAC: s(), SHO: s(), PAS: s(), DRI: s(), DEF: s(), PHY: s() };
      this.extraPlayers[id] = p;
      return id;
    }
    startAuction(now) {
      this.phase = 'auction';
      this.auction = { roundIdx: -1, group: null, pool: [], used: new Set(), passed: [], lot: null, sales: [] };
      this.nextRound(now);
    }
    nextRound(now) {
      const a = this.auction;
      a.roundIdx++;
      if (a.roundIdx >= ROUNDS.length) return this.finishAuction(now);
      a.group = ROUNDS[a.roundIdx];
      a.pool = this.buildPool(a.group, a.used);
      a.passed = [];
      // Nothing is shown, sold or dealt while the round's title is on screen: the first card comes
      // up once it has gone (the tick deals it when `until` passes).
      a.lot = { state: 'wait', until: now + INTRO_MS + 400, skipped: [], bids: [] };
    }
    nextLot(now) {
      const a = this.auction;
      const needers = this.managers.filter((m) => this.need(m, a.group) > 0);
      if (needers.length === 0) return this.nextRound(now);
      // Every card comes up for auction, with first refusal for managers down to $1 a place: one of them
      // (fewest players first) holds it at $1 from the start, and anyone with money can outbid them.
      // The last manager who needs this position has nobody to bid against, so they are simply given a
      // player for $1; so is everybody once nobody has money. If someone with money has dropped out and
      // there are not two others online to bid, the auction waits for them: losing connection must never
      // fill someone's places, or leave the last one online flicking through cards on their own. With
      // nobody online at all it simply stays paused.
      const monied = needers.filter((m) => this.maxBid(m) > 1);
      const rivals = monied.filter((m) => m.connected).length;
      if (rivals < 2) {
        const anyone = this.managers.some((m) => m.connected);
        const back = anyone ? monied.filter((m) => !m.connected && now - m.offlineSince < RETURN_MS) : needers;
        if (back.length) {
          const until = anyone ? Math.max(...back.map((m) => m.offlineSince + RETURN_MS)) : now + RETURN_MS;
          a.lot = { state: 'wait', waitFor: back.map((m) => m.id), until, skipped: [], bids: [] };
          return;
        }
      }
      if (needers.length === 1 || !rivals) {
        // Managers with no money left are filled first, before anyone who still has some.
        const rich = (x) => (this.maxBid(x) > 1 ? 1 : 0);
        const m = needers.slice().sort((x, y) => rich(x) - rich(y) || x.squad.length - y.squad.length)[0];
        // Dealt in the order they come up. A connected manager who gambled on waiting gets whoever is
        // next, star or not; a disconnected manager is never handed a 90+ star for $1 (it stays in
        // the pile, unseen, and the next card goes to them instead).
        let pid;
        const ok = (id) => m.connected || this.playerById(id).ovr < 90;
        if (!a.pool.some(ok)) a.pool.push(...this.buildPool(a.group, a.used));
        for (const arr of [a.pool, a.passed]) {
          const i = arr.findIndex(ok);
          if (i >= 0) { pid = arr.splice(i, 1)[0]; break; }
        }
        if (pid === undefined) pid = this.makeAcademy(a.group);
        a.used.add(pid);
        m.squad.push({ pid, price: 1, auto: true });
        m.budget -= 1;
        a.sales.push({ type: 'sold', id: m.id, pid, price: 1, group: a.group, quick: true });
        a.lot = { state: 'sold', quick: true, away: !m.connected, alone: needers.length === 1, broke: this.maxBid(m) <= 1, pid, bid: 1, leader: m.id, skipped: [], bids: [], until: now + QUICK_MS, lotNo: (a.lotNo = (a.lotNo || 0) + 1) };
        return;
      }
      if (a.pool.length === 0) {
        // Fresh players first: anyone everybody was out on only comes back once every other
        // player in this position has been shown (a.used holds everyone already offered).
        a.pool = this.buildPool(a.group, a.used);
        if (!a.pool.length && a.passed.length) { a.pool = shuffle(a.passed, this.rand); a.passed = []; }
        if (!a.pool.length) a.pool = [this.makeAcademy(a.group)];
      }
      const here = (m) => m.connected ? this.maxBid(m) <= 1 : this.maxBid(m) <= 1 && now - m.offlineSince < BLIP_MS;
      const pid = a.pool.shift();
      a.used.add(pid);
      a.lot = {
        state: 'open', pid, bid: 0, leader: null, skipped: [], bids: [],
        opensAt: now + REVEAL_MS, endsAt: now + REVEAL_MS + this.settings.timer * 1000,
        lotNo: (a.lotNo = (a.lotNo || 0) + 1),
        // First refusal, in order. Someone gone for good counts too, but never gets a 90+ star this way.
        // With only one manager left who has money every card goes to somebody (see offerNext).
        auto: null, sole: rivals < 2,
        queue: needers.filter((m) => !(m.connected && this.maxBid(m) > 1) && (here(m) || (this.playerById(pid).ovr < 90 && (this.maxBid(m) <= 1 || now - m.offlineSince >= RETURN_MS))))
          .sort((x, y) => (here(y) ? 1 : 0) - (here(x) ? 1 : 0) || x.squad.length - y.squad.length).map((m) => m.id),
      };
      this.offerNext(now);
    }
    // The next manager in line holds the card at $1. With nobody (left) in line it is open to any bid.
    offerNext(now) {
      const a = this.auction, lot = a.lot;
      lot.leader = lot.auto = null;
      lot.bid = 0;
      while (lot.queue.length && !lot.leader) {
        const m = this.get(lot.queue.shift());
        if (!m || lot.skipped.includes(m.id)) continue;
        lot.leader = lot.auto = m.id;
        lot.bid = 1;
        lot.bids.push({ id: m.id, amount: 1, at: now, auto: true });
      }
      // Everyone in line passed, and only one manager has money left: they are the last one who hasn't
      // refused it, so it is theirs for $1. Otherwise cards could be passed over until a star came up.
      const last = !lot.leader && lot.sole && this.activeBidders().find((m) => m.connected);
      if (last) {
        lot.leader = lot.auto = last.id;
        lot.bid = 1;
        lot.bids.push({ id: last.id, amount: 1, at: now, auto: true });
      }
    }
    // Holding a card on first refusal, and free to let it go. With only one manager left who has money,
    // that needs somebody else still in it who could take the card.
    canPass(m, lot) {
      if (lot.auto !== m.id || lot.leader !== m.id) return false;
      return !lot.sole || lot.queue.some((id) => this.get(id) && !lot.skipped.includes(id)) || this.activeBidders().some((x) => x.connected);
    }
    // Managers who can still act on the current lot. A dropped connection counts for a few seconds, so
    // a blip never ends the bidding early.
    activeBidders() {
      const a = this.auction, lot = a.lot, now = this.clock || 0;
      return this.managers.filter((m) =>
        (m.connected || now - m.offlineSince < BLIP_MS) && this.need(m, a.group) > 0 && m.id !== lot.leader &&
        !lot.skipped.includes(m.id) && this.maxBid(m) > lot.bid);
    }
    checkLotResolution(now) {
      const a = this.auction;
      if (!a || !a.lot || a.lot.state !== 'open') return;
      if (this.activeBidders().length) return;
      // Nobody can top the bid (an all in, say), but someone has only been priced out, not chosen to
      // sit out: leave it up for a moment so it never just vanishes into someone's squad.
      const lot = a.lot;
      // The same goes for a card held on first refusal, so there is time to pass on it.
      const holder = lot.leader && lot.leader === lot.auto;
      const priced = lot.leader && ((holder && this.canPass(this.get(lot.leader), lot) && this.get(lot.leader).connected)
        || this.managers.some((m) => m.connected && m.id !== lot.leader && this.need(m, a.group) > 0 && !lot.skipped.includes(m.id) && !(holder && lot.queue.includes(m.id))));
      if (priced) { lot.endsAt = Math.min(lot.endsAt, now + CLOSING_MS); lot.closing = true; return; }
      // Everyone else is out: sell to the leader now (or pass if nobody bid).
      this.resolveLot(now);
    }
    resolveLot(now) {
      const a = this.auction, lot = a.lot;
      if (lot.leader) {
        const m = this.get(lot.leader);
        m.budget -= lot.bid;
        m.squad.push({ pid: lot.pid, price: lot.bid });
        lot.state = 'sold';
        a.sales.push({ type: 'sold', id: m.id, pid: lot.pid, price: lot.bid, group: a.group });
      } else {
        lot.state = 'unsold';
        a.passed.push(lot.pid);
        // Silence costs $1: everyone who still needs this group and was here when the card came up
        // pays (dropping out just before the end doesn't dodge it), but only out of spare money above
        // the $1 kept for each empty place.
        const needers = this.managers.filter((m) => this.need(m, a.group) > 0);
        lot.fined = [];
        if (this.managers.some((m) => m.connected)) for (const m of needers) {
          if (!m.connected && m.offlineSince < lot.opensAt) continue;
          if (m.budget - this.openSlots(m) >= 1) { m.budget -= 1; lot.fined.push(m.id); }
        }
      }
      lot.until = now + RESULT_MS;
    }
    finishAuction(now) {
      this.phase = 'setup';
      this.auction.lot = null;
      this.setupEndsAt = now + INTRO_MS + SETUP_MS;
      for (const m of this.managers) {
        m.lineup = autoLineup(m.formation, m.squad.map((s) => this.playerById(s.pid)));
        m.ready = false;
      }
    }

    // ---------- league ----------
    startLeague(now) {
      const ids = this.managers.map((m) => m.id);
      const list = ids.length % 2 ? [...ids, null] : [...ids];
      shuffle(list, this.rand);
      const n = list.length;
      const first = [];
      let arr = list.slice();
      for (let r = 0; r < n - 1; r++) {
        const md = [];
        for (let i = 0; i < n / 2; i++) {
          const a = arr[i], b = arr[n - 1 - i];
          if (a && b) md.push(r % 2 === 0 ? { h: a, a: b } : { h: b, a: a });
        }
        first.push(md);
        arr = [arr[0], arr[n - 1], ...arr.slice(1, n - 1)];
      }
      this.setupEndsAt = null;
      const second = first.map((md) => md.map((f) => ({ h: f.a, a: f.h })));
      const table = {};
      for (const id of ids) table[id] = { id, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, form: [] };
      this.phase = 'league';
      this.league = {
        matchdays: [...first, ...second].map((md) => md.map((f) => ({ ...f, result: null }))),
        md: 0, fi: 0, stage: 'pre', speed: 4, paused: false, table, scorers: {}, assists: {}, best: {},
        preUntil: now + INTRO_MS,
        drama: this.rand() < DRAMA_P,
      };
      this.league.plan = this.planSeason();
    }
    // ---------- season plan ----------
    // Tactics are locked for the league, so every match can be worked out when it starts. For each match
    // we simulate a few possible results (all real simulations of that match), then pick one per match so
    // that the final table keeps exactly the order the first results gave, but with the points closer
    // together, and (in drama leagues) the title race still open late on. Nothing is shown twice: the
    // chosen simulation is the one that plays on screen.
    // It runs a slice at a time from tick(), so a 20-team league never stalls the server.
    *planSeason() {
      const L = this.league;
      const by = new Proxy({}, { get: (_, k) => this.playerById(Number(k)) });
      const fx = L.matchdays.flat();
      const ids = Object.values(L.table).map((r) => r.id);
      const K = Math.max(6, Math.min(12, Math.round(3000 / Math.max(1, fx.length)))); // results per match, base included; all but the first are worked out while matchday 1 plays
      for (const f of fx) { f.seed = Math.floor(this.rand() * 1e9); f.pick = 0; f.alts = []; }
      const score = (f, k) => { const s = this.simFor(f, by, k).score; return { h: s.h, a: s.a, k }; };
      // 1. The first result of every match: this sets the finishing order.
      for (const f of fx) { f.alts.push(score(f, 0)); yield; }
      L.planBase = true;
      // 2. Other ways each match could go.
      for (const f of fx) {
        for (let k = 1; k < K; k++) { if (!f.frozen) f.alts.push(score(f, k)); yield; }
      }
      // 3. Pick.
      const name = (id) => (this.get(id) || { name: '' }).name;
      const idx = new Map(fx.map((f, i) => [f, i]));
      const cur = fx.map((f) => f.alts[0]);
      const mds = L.matchdays.length;
      const sortT = (t) => Object.values(t).sort((x, y) => y.pts - x.pts || y.gd - x.gd || y.gf - x.gf || name(x.id).localeCompare(name(y.id)));
      // One pass through the season; race() sees the table after each matchday (fx is in matchday order).
      const table = (race) => {
        const t = {};
        for (const id of ids) t[id] = { id, pts: 0, gd: 0, gf: 0 };
        let i = 0;
        L.matchdays.forEach((md, m) => {
          for (let j = 0; j < md.length; j++, i++) {
            const f = fx[i], { h, a } = cur[i];
            t[f.h].gd += h - a; t[f.h].gf += h; t[f.a].gd += a - h; t[f.a].gf += a;
            if (h > a) t[f.h].pts += 3; else if (h < a) t[f.a].pts += 3; else { t[f.h].pts++; t[f.a].pts++; }
          }
          if (race && m < mds - 2) {
            let p1 = -1, p2 = -1;
            for (const id of ids) { const p = t[id].pts; if (p > p1) { p2 = p1; p1 = p; } else if (p > p2) p2 = p; }
            race(p1 - p2, mds - m - 1);
          }
        });
        return sortT(t);
      };
      const base = table();
      const order = base.map((x) => x.id);
      // Target gaps between neighbours: a share of the natural gaps, never under 1 point.
      const want = base.slice(1).map((x, i) => Math.max(1, Math.round((base[i].pts - x.pts) * PLAN_SQUEEZE)));
      const cost = () => {
        let c = 0;
        // Title race: a leader no more than a few points clear until late on.
        const t = table(L.drama ? (lead, left) => { c += 2 * Math.max(0, lead - (3 + 2 * (left - 1))); } : null);
        // Any team out of place costs a lot, more the further it is from where it should be, so the
        // search can close a big gap a match at a time.
        const at = {};
        t.forEach((x, i) => { at[x.id] = x; if (x.id !== order[i]) c += 1000; });
        for (let i = 1; i < order.length; i++) {
          const hi = at[order[i - 1]], lo = at[order[i]];
          if (lo.pts >= hi.pts) c += 100 * (lo.pts - hi.pts + 1);
        }
        for (let i = 1; i < t.length; i++) {
          const g = t[i - 1].pts - t[i].pts, w = want[i - 1];
          c += (g - w) * (g - w) + (g === 0 ? 2 : 0);
        }
        return c;
      };
      let best = cost();
      for (let pass = 0; pass < 6; pass++) {
        let improved = false;
        for (const f of fx) {
          if (f.frozen) continue;
          const i = idx.get(f), keep = cur[i];
          let pick = keep;
          for (const alt of f.alts) {
            if (alt === keep) continue;
            cur[i] = alt;
            const c = cost();
            if (c < best) { best = c; pick = alt; improved = true; }
          }
          cur[i] = pick;
          if (!f.frozen) f.pick = pick.k; // takes effect at once, in case its matchday kicks off before the plan ends
          yield;
        }
        if (!improved) break;
      }
      for (const f of fx) delete f.alts;
    }
    // The simulation chosen for a match.
    simFor(f, by, pick = f.pick || 0) {
      return S.simulateMatch(this.get(f.h), this.get(f.a), by, (f.seed + pick * 15485863) % 1e9);
    }
    // Run the plan for up to `ms` of real time.
    stepPlan(ms) {
      const L = this.league;
      if (!L || !L.plan) return;
      const t0 = Date.now();
      while (Date.now() - t0 < ms) if (L.plan.next().done) { L.plan = null; return; }
    }
    liveTick(now) {
      const L = this.league;
      if (L.paused) return L.anchorTick;
      if (now < L.anchorAt) return L.anchorTick; // holding after a goal
      const msPerTick = R.PACE[L.speed].minute;
      const t = L.anchorTick + (now - L.anchorAt) / msPerTick;
      // Never run past a minute the clock has to stop on: at x25 several minutes pass between two
      // server ticks, which used to skip over a goal or fold two goals into one stop.
      return L.stops && L.stops.length ? Math.min(t, L.stops[0].i) : t;
    }
    // Games are shown one at a time. Tactics are locked during the league, so the whole matchday is
    // simulated when its first game kicks off (the title race needs to see every result together).
    kickOff(now) {
      const L = this.league;
      const fixtures = L.matchdays[L.md];
      // The season plan needs every match's first result before anything kicks off (about a second).
      if (L.plan && !L.planBase) return;
      if (!L.fi) {
        const by = new Proxy({}, { get: (_, k) => this.playerById(Number(k)) });
        for (const f of fixtures) { f.frozen = true; f.sim = this.simFor(f, by); }
      }
      const cur = fixtures[L.fi];
      L.maxTicks = cur.sim.ticks.length;
      L.stage = 'live';
      L.anchorTick = 0;
      L.anchorAt = now;
      L.paused = false;
      // Minutes the clock stops on: each goal, so it can sink in, and half time, so the teams can
      // change ends.
      L.htAt = cur.sim.ticks.findIndex((t) => t.ht);
      L.holdLeft = 0;
      L.stops = [...new Set(cur.sim.events.filter((e) => e.type === 'goal').map((e) => e.i))].map((i) => ({ i, goal: true }));
      if (L.htAt >= 0) L.stops.push({ i: L.htAt });
      L.stops.sort((a, b) => a.i - b.i);
    }
    // Stop the clock on the next goal or half time once it gets there.
    holdForGoals(now) {
      const L = this.league;
      if (L.paused || !L.stops || !L.stops.length || now < L.anchorAt) return false;
      if (this.liveTick(now) < L.stops[0].i) return false;
      const stop = L.stops.shift();
      L.anchorTick = stop.i;
      L.anchorAt = now + R.PACE[L.speed][stop.goal ? 'goal' : 'half'];
      return true;
    }
    // The game on show has finished: it goes into the table straight away.
    finishMatchday(now) {
      const L = this.league;
      for (const f of [L.matchdays[L.md][L.fi]]) {
        const { score, events } = f.sim;
        f.result = { h: score.h, a: score.a, stats: liveStats(f.sim, 1e9), events: events.filter((e) => e.type !== 'save' && e.type !== 'miss' && e.type !== 'block' && e.type !== 'post') };
        const th = L.table[f.h], ta = L.table[f.a];
        th.p++; ta.p++;
        th.gf += score.h; th.ga += score.a; ta.gf += score.a; ta.ga += score.h;
        for (const [me, them, gf, ga] of [[f.h, f.a, score.h, score.a], [f.a, f.h, score.a, score.h]]) {
          const b = L.best[me];
          if (gf > ga && (!b || gf - ga > b.gf - b.ga || (gf - ga === b.gf - b.ga && gf > b.gf))) L.best[me] = { gf, ga, vs: this.get(them).name };
        }
        if (score.h > score.a) { th.w++; ta.l++; th.pts += 3; th.form.push('W'); ta.form.push('L'); }
        else if (score.h < score.a) { ta.w++; th.l++; ta.pts += 3; th.form.push('L'); ta.form.push('W'); }
        else { th.d++; ta.d++; th.pts++; ta.pts++; th.form.push('D'); ta.form.push('D'); }
        for (const e of events) {
          if (e.type !== 'goal') continue;
          const owner = e.team === 'h' ? f.h : f.a;
          L.scorers[e.pid] = L.scorers[e.pid] || { pid: e.pid, owner, n: 0 };
          L.scorers[e.pid].n++;
          if (e.aid) {
            L.assists[e.aid] = L.assists[e.aid] || { pid: e.aid, owner, n: 0 };
            L.assists[e.aid].n++;
          }
        }
        delete f.sim;
      }
      L.stage = 'post';
      const lastOfDay = L.fi + 1 >= L.matchdays[L.md].length;
      L.postUntil = now + R.PACE[L.speed][lastOfDay ? 'day' : 'post'];
    }
    // Next game of the matchday, or the first game of the next one.
    advanceMatchday(now) {
      const L = this.league;
      if (L.fi + 1 < L.matchdays[L.md].length) L.fi++;
      else {
        L.md++;
        L.fi = 0;
        if (L.md >= L.matchdays.length) { this.phase = 'finished'; return; }
      }
      L.stage = 'pre';
      L.preUntil = now; // the next game kicks off straight away
    }
    sortedTable() {
      const L = this.league;
      return Object.values(L.table).sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || this.get(x.id).name.localeCompare(this.get(y.id).name));
    }

    // ---------- clock ----------
    // Returns true if state changed.
    tick(now) {
      this.clock = now;
      let changed = false;
      if (this.phase === 'league') this.stepPlan(40);
      if (this.phase === 'auction' && this.auction && this.auction.lot) {
        const lot = this.auction.lot;
        if (lot.state === 'open' && now >= lot.endsAt) { this.resolveLot(now); changed = true; }
        else if ((lot.state === 'sold' || lot.state === 'unsold' || lot.state === 'wait') && now >= lot.until) { this.nextLot(now); changed = true; }
      }
      if (this.phase === 'formation' && this.formationEndsAt && now >= this.formationEndsAt) { this.endFormation(now); changed = true; }
      if (this.phase === 'setup' && this.setupEndsAt && now >= this.setupEndsAt) { this.startLeague(now); changed = true; }
      if (this.phase === 'league') {
        const L = this.league;
        if (L.stage === 'pre' && now >= L.preUntil) { this.kickOff(now); changed = true; }
        else if (L.stage === 'live') {
          if (this.holdForGoals(now)) changed = true;
          const t = Math.floor(this.liveTick(now));
          if (t !== L.lastTick) { L.lastTick = t; changed = true; }
          if (t >= L.maxTicks + 1) { this.finishMatchday(now); changed = true; }
        } else if (L.stage === 'post' && now >= L.postUntil) { this.advanceMatchday(now); changed = true; }
      }
      if (changed) this.touch();
      return changed;
    }

    // ---------- view ----------
    publicState(now = Date.now()) {
      const s = {
        code: this.code, phase: this.phase, settings: this.settings, version: this.version, now,
        setupEndsAt: this.phase === 'setup' ? this.setupEndsAt : null,
        formationEndsAt: this.phase === 'formation' ? this.formationEndsAt : null,
        managers: this.managers.map((m) => ({
          id: m.id, name: m.name, color: m.color, host: m.host, connected: m.connected, left: !!m.left, budget: m.budget,
          profile: m.profileName,
          formation: m.formation, squad: m.squad, lineup: m.lineup, tactic: m.tactic, ready: m.ready, lobbyReady: m.lobbyReady,
          maxBid: this.maxBid(m),
          needs: m.formation ? { DEF: this.need(m, 'DEF'), MID: this.need(m, 'MID'), FWD: this.need(m, 'FWD'), GK: this.need(m, 'GK') } : null,
        })),
        extraPlayers: this.extraPlayers,
      };
      if (this.auction) {
        const a = this.auction;
        s.auction = {
          group: a.group, roundIdx: a.roundIdx, poolLeft: a.pool.length,
          lot: a.lot ? { ...a.lot, bids: (a.lot.bids || []).slice(-6) } : null,
          sales: a.sales.slice(-12),
          top: a.sales.filter((x) => x.type === 'sold').sort((x, y) => y.price - x.price).slice(0, 5),
        };
        if (a.lot && a.lot.state === 'open') {
          s.auction.active = this.activeBidders().map((m) => m.id);
          s.auction.canPass = !!a.lot.leader && this.canPass(this.get(a.lot.leader), a.lot);
        }
      }
      if (this.league) {
        const L = this.league;
        const md = L.matchdays[L.md] || [];
        s.league = {
          md: L.md, fi: L.fi, games: md.length, total: L.matchdays.length, stage: L.stage, speed: L.speed, paused: L.paused,
          preUntil: L.preUntil, postUntil: L.postUntil,
          table: this.sortedTable(),
          scorers: Object.values(L.scorers).sort((a, b) => b.n - a.n).slice(0, 10),
          assists: Object.values(L.assists).sort((a, b) => b.n - a.n).slice(0, 10),
          // This matchday's games in order (played ones with scores), and the next game after the one on show.
          today: md.map((f) => ({ h: f.h, a: f.a, r: f.result ? { h: f.result.h, a: f.result.a } : null })),
          upcoming: (() => { const n = L.fi + 1 < md.length ? md[L.fi + 1] : (L.matchdays[L.md + 1] || [])[0]; return n ? [{ h: n.h, a: n.a }] : []; })(),
          results: L.matchdays.slice(0, L.md + 1).map((d) => d.filter((f) => f.result).map((f) => ({ h: f.h, a: f.a, r: { h: f.result.h, a: f.result.a } }))),
        };
        if (L.stage === 'live') {
          const t = Math.min(Math.floor(this.liveTick(now)), L.maxTicks);
          s.league.tick = t;
          s.league.msPerTick = R.PACE[L.speed].minute;
          s.league.holdUntil = !L.paused && now < L.anchorAt ? L.anchorAt : 0;
          s.league.matches = [md[L.fi]].map((f) => {
            const sim = f.sim;
            const ti = Math.min(t, sim.ticks.length - 1);
            const ev = sim.events.filter((e) => e.i <= t);
            const score = { h: 0, a: 0 };
            for (const e of ev) if (e.type === 'goal') score[e.team]++;
            const done = t >= sim.ticks.length;
            return {
              h: f.h, a: f.a, score, events: ev,
              clock: done ? { ft: true } : sim.ticks[ti],
              flow: sim.flow[ti] || null,
              htAt: L.htAt,
              // Shots in the next few minutes, so the live pitch can start the move early and
              // put the ball in the net as the score changes (and never miss one between updates).
              ahead: done ? [] : sim.flow.slice(ti + 1, ti + 60).filter((x) => x.shot || x.goal),
              stats: liveStats(sim, t),
            };
          });
        } else {
          s.league.matches = [md[L.fi]].filter(Boolean).map((f) => ({ h: f.h, a: f.a, score: f.result ? { h: f.result.h, a: f.result.a } : null, events: f.result ? f.result.events : [], stats: f.result ? f.result.stats : null, clock: f.result ? { ft: true } : null }));
        }
      }
      if (this.phase === 'finished') s.awards = this.awards();
      return s;
    }
    // Final standings for the community leaderboard. Managers the host removed get no credit.
    leagueSummary() {
      return {
        room: this.code,
        size: this.managers.length,
        rows: this.sortedTable().map((t, i) => {
          const m = this.get(t.id);
          return {
            pid: m.left ? null : m.profileId, nick: m.name, pos: i + 1,
            p: t.p, w: t.w, d: t.d, l: t.l, gf: t.gf, ga: t.ga, pts: t.pts,
            best: this.league.best[t.id] || null,
          };
        }),
      };
    }
    awards() {
      const all = [];
      for (const m of this.managers) for (const s of m.squad) all.push({ ...s, owner: m.id, p: this.playerById(s.pid) });
      const bargain = all.filter((x) => x.p).sort((a, b) => (b.p.ovr - b.price * 1.2) - (a.p.ovr - a.price * 1.2))[0];
      const priciest = all.slice().sort((a, b) => b.price - a.price)[0];
      // Player of the season for each team: an average match rating (out of 10), so keepers and
      // defenders can win it through clean sheets, saves and tackles, not only strikers through goals.
      const PW = (typeof process !== 'undefined' && process.env && process.env.PW) ? JSON.parse(process.env.PW) : {};
      const tally = {};
      const T = (pid) => (tally[pid] = tally[pid] || { apps: 0, pts: 0, g: 0, a: 0, cs: 0, sv: 0, st: 0 });
      for (const day of (this.league && this.league.matchdays) || []) {
        for (const f of day) {
          if (!f.result) continue;
          const sides = { h: this.get(f.h), a: this.get(f.a) };
          const slot = {}; // pid -> { side, pos }
          for (const side of ['h', 'a']) {
            const m = sides[side];
            if (!m || !m.lineup || !FORMATIONS[m.formation]) continue;
            const mine = side === 'h' ? f.result.h : f.result.a, theirs = side === 'h' ? f.result.a : f.result.h;
            FORMATIONS[m.formation].forEach(([pos], i) => {
              const pid = m.lineup[i];
              if (!pid) return;
              const g = POS_GROUP[pos], t = T(pid);
              slot[pid] = { side, pos, g };
              t.apps++;
              t.pts += 6.3 + (mine > theirs ? 0.4 : mine < theirs ? -0.3 : 0);
              // Class shows over a season: a better player in that position plays better on average,
              // so a 94 centre-back on a leaky side can still beat a 77 striker who scored a few.
              const pl = this.playerById(pid);
              if (pl) t.pts += (R.slotRating(pl, pos) - 80) * +(PW.q || 0.05);
              // Midfielders run the game: credit for winning it and for keeping it tight.
              if (g === 'MID') t.pts += (mine > theirs ? +(PW.mw || 0.2) : 0) + (theirs <= 1 ? +(PW.mt || 0.15) : 0);
              if (g === 'GK' || g === 'DEF') {
                if (!theirs) { t.cs++; t.pts += g === 'GK' ? +(PW.gcs || 1.25) : +(PW.cs || 0.8); }
                t.pts -= 0.25 * theirs;
              }
            });
          }
          const keeper = (side) => { const m = sides[side]; if (!m || !FORMATIONS[m.formation]) return null; const i = FORMATIONS[m.formation].findIndex(([pos]) => pos === 'GK'); return i >= 0 ? m.lineup[i] : null; };
          for (const e of f.result.events || []) {
            const other = e.team === 'h' ? 'a' : 'h';
            if (e.type === 'goal') {
              // A striker is expected to score; a goal from deeper is worth more.
              const gw = { FWD: +(PW.g || 0.55), MID: 0.8, DEF: 1, GK: 1 };
              if (e.pid) { T(e.pid).g++; T(e.pid).pts += gw[(slot[e.pid] || {}).g] || 0.8; }
              if (e.aid) { T(e.aid).a++; T(e.aid).pts += 0.45; }
            }
            else if (e.type === 'save') { const gk = keeper(other); if (gk) { T(gk).sv++; T(gk).pts += +(PW.sv || 0.4); } }
            else if (e.type === 'stop' && e.pid) { T(e.pid).st++; T(e.pid).pts += +(PW.st || 0.5); }
            else if (e.type === 'yellow' && e.pid) T(e.pid).pts -= 0.3;
            else if (e.type === 'red' && e.pid) T(e.pid).pts -= 1.5;
          }
        }
      }
      const best = {};
      for (const m of this.managers) {
        let top = null, topS = -1;
        for (const pid of m.lineup || []) {
          const p = this.playerById(pid), t = tally[pid];
          if (!p || !t || !t.apps) continue;
          const avg = Math.max(3, Math.min(10, t.pts / t.apps));
          const s = avg + p.ovr / 10000;
          if (s > topS) { topS = s; top = { pid, rating: Math.round(avg * 10) / 10, g: t.g, a: t.a, cs: t.cs, sv: t.sv, st: t.st }; }
        }
        if (top) best[m.id] = top;
      }
      return { bargain, priciest, best };
    }
  }

  const api = { Game, BUDGET, SQUAD };
  if (isNode) module.exports = api;
  else root.BIDXI_GAME = api;
})(typeof window !== 'undefined' ? window : globalThis);
