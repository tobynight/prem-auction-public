// Live match view. A small visual football engine on a canvas. The server decides what happens each
// minute (who has the ball, how far they get, every shot with its route and outcome, who scores);
// this file decides how it looks. Each side keeps its formation's lines and moves as a block with the
// ball, presses, supports, marks and makes runs the way its style and mentality ask; the ball is
// passed, crossed, dribbled, tackled loose, intercepted, headed clear and put out of play with simple
// physics. Inside this file home always attacks left to right; after half time the whole picture is
// drawn turned round (this.flip), so on screen the teams change ends.
// Goals are tied to the match clock: the clock stops on a goal minute, and if the move on screen is
// not there yet the picture goes straight to the finish (finishNow), so what is shown never lags.
(function () {
  'use strict';
  const W = 105, H = 68, M = 3.2;            // pitch metres, margin for the nets
  const GOAL_HALF = 3.66;
  const R = window.BIDXI_RULES;
  const FORM = R.FORMATIONS;
  const rnd = Math.random;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const lerp = (a, b, t) => a + (b - a) * t;
  const sig = (x) => 1 / (1 + Math.exp(-x));
  const other = (s) => (s === 'h' ? 'a' : 'h');
  const STEP = 0.04;                          // longest physics substep, in game seconds
  const LEAD_GOAL = 11, LEAD_SHOT = 7;       // game seconds of build-up before a chance lands
  const SLOWMO_VF = 2.6, SLOWMO_QUICK = 4, SLOWMO_FAST = 7;   // top play speed while a goal-bound shot is in the air
  const paceOf = (msPerTick) => Object.values(R.PACE).find((p) => p.minute === msPerTick) || R.PACE[1];

  // How each style plays. Depths are metres from the team's own goal line.
  //  def/poss: range of the back line's height without / with the ball; sD/sP: how far the lines spread
  //  behind/ahead of it; wD/wP: width; press: players who close the ball down (cp of them right after
  //  losing it, for cpT s) once it is within pressD of their goal; tempo: seconds on the ball; pref:
  //  favourite pass length; long/drib/cross/through: appetite for each; fb: how far full-backs push on.
  const STYLE = {
    tiki: { def: [32, 46], poss: [38, 60], sP: 1.0, sD: 0.62, wP: 1.02, wD: 0.66, press: 2, cp: 3, cpT: 2.5, pressD: 105, tempo: 0.38, pref: 11, maxShort: 24, long: 0.05, drib: 0.15, cross: 0.1, through: 0.4, fb: 20, support: 3, supDist: 9.5, risk: 0.25, gkShort: 0.95, breakT: 0 },
    gegen: { def: [38, 52], poss: [40, 62], sP: 0.95, sD: 0.55, wP: 1.0, wD: 0.62, press: 3, cp: 4, cpT: 3.5, pressD: 105, tempo: 0.3, pref: 15, maxShort: 28, long: 0.2, drib: 0.3, cross: 0.3, through: 0.7, fb: 12, support: 2, supDist: 12, risk: 0.6, gkShort: 0.5, breakT: 2 },
    counter: { def: [18, 30], poss: [26, 48], sP: 1.2, sD: 0.5, wP: 0.95, wD: 0.58, press: 1, cp: 1, cpT: 0, pressD: 50, tempo: 0.3, pref: 22, maxShort: 30, long: 0.5, drib: 0.45, cross: 0.2, through: 1.0, fb: 4, support: 1, supDist: 15, risk: 0.8, gkShort: 0.3, breakT: 4.5 },
    wing: { def: [26, 40], poss: [32, 56], sP: 1.05, sD: 0.6, wP: 1.15, wD: 0.66, press: 2, cp: 2, cpT: 2, pressD: 70, tempo: 0.36, pref: 17, maxShort: 30, long: 0.25, drib: 0.35, cross: 0.85, through: 0.3, fb: 16, support: 2, supDist: 13, risk: 0.5, gkShort: 0.5, breakT: 0, wide: true },
    long: { def: [24, 38], poss: [28, 46], sP: 1.15, sD: 0.58, wP: 1.0, wD: 0.64, press: 2, cp: 2, cpT: 1.5, pressD: 70, tempo: 0.25, pref: 30, maxShort: 22, long: 1.0, drib: 0.15, cross: 0.45, through: 0.25, fb: 6, support: 1, supDist: 16, risk: 0.6, gkShort: 0.1, breakT: 0 },
    bus: { def: [11, 19], poss: [18, 34], sP: 1.0, sD: 0.36, wP: 0.9, wD: 0.5, press: 1, cp: 1, cpT: 0, pressD: 34, tempo: 0.42, pref: 18, maxShort: 24, long: 0.6, drib: 0.15, cross: 0.2, through: 0.4, fb: 0, support: 1, supDist: 14, risk: 0.3, gkShort: 0.3, breakT: 2, fwdStay: true },
  };
  const MENT = {
    aggressive: { line: 5, press: 1, push: 5, risk: 0.12, width: 0.05 },
    balanced: { line: 0, press: 0, push: 0, risk: 0, width: 0 },
    cautious: { line: -6, press: -1, push: -6, risk: -0.12, width: -0.05 },
  };

  function hexToRgb(h) {
    const n = parseInt(String(h).replace('#', ''), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function colourGap(a, b) {
    const x = hexToRgb(a), y = hexToRgb(b);
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  }
  function luminance(h) {
    const [r, g, b] = hexToRgb(h);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  // Distance from p to the middle part of a pass's path (where it could be cut out).
  function laneDist(p, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy || 1;
    const t = ((p.x - x1) * dx + (p.y - y1) * dy) / L2;
    if (t < 0.12 || t > 0.95) return 99;
    return Math.hypot(p.x - (x1 + t * dx), p.y - (y1 + t * dy));
  }

  class PitchView {
    constructor(canvas) {
      this.c = canvas;
      this.ctx = canvas.getContext('2d');
      this.key = null;
      this.players = [];
      this.on = { h: [], a: [] };
      this.ball = { x: W / 2, y: H / 2, h: 0, vx: 0, vy: 0, owner: null, fl: null };
      this.queue = [];
      this.action = null;
      this.pendingGoals = [];
      this.pendingShots = [];
      this.done = new Set();
      this.lastTick = -1;
      this.vf = 1;
      this.T = 0;
      this.paused = false;
      this.poss = 'h';
      this.netBulge = null;
      this.cards = [];
      this.fx = [];
      this.seenEvents = 0;
      this.stats = this.freshStats();
      this.prev = performance.now();
      this.now = this.prev;
      this.resize = this.resize.bind(this);
      window.addEventListener('resize', this.resize);
      this.resize();
      this.loop = this.loop.bind(this);
      this.raf = requestAnimationFrame(this.loop);
    }
    destroy() {
      // A destroyed view must never draw again: if it is destroyed from inside its own frame,
      // that frame would otherwise schedule another and keep painting over the new match.
      this.dead = true;
      cancelAnimationFrame(this.raf);
      window.removeEventListener('resize', this.resize);
    }
    resize() {
      const r = this.c.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.c.width = Math.max(300, Math.round(r.width * dpr));
      this.c.height = Math.round(this.c.width * (H + 2 * M) / (W + 2 * M));
    }
    freshStats() {
      return { passes: { h: 0, a: 0 }, lofted: { h: 0, a: 0 }, passLen: { h: 0, a: 0 }, tackles: 0, intercepts: 0, clearances: 0, aerials: 0, throws: 0, corners: 0, goalkicks: 0, frees: 0, turnovers: 0, dribbles: 0, crosses: 0 };
    }

    // ---------- setup ----------
    setTeams(key, home, away, byId) {
      if (this.key === key || !home || !away) return;
      // Set the key last: if building the teams fails, the next update tries again instead of
      // leaving an empty pitch for the rest of the match.
      this.key = null;
      this.lastTick = -1; this.lastHt = false;
      this.queue = []; this.action = null; this.pendingGoals = []; this.pendingShots = [];
      this.seenEvents = 0; this.cards = []; this.fx = []; this.netBulge = null; this.done = new Set();
      this.T = 0; this.want = null; this.zone = 50; this.how = null; this.mis = 0;
      this.claimOnly = null; this.protect = null; this.forceInt = null; this.forcePresser = null; this.deadBall = false;
      this.poss = 'h'; this.lastTouch = 'h'; this.lastKicker = null; this.kickT = -9; this.nextRuns = 0;
      this.tickAt = performance.now(); this.tickI = 0; this.msPerTick = this.msPerTick || 1000;
      this.offside = { h: W / 2, a: W / 2 };
      this.stats = this.freshStats();
      this.cap = null;
      this.flip = false; this.resetAnim = null; this.goalDue = null; this.netted = new Set(); this.holds = [];
      this.snapKick = false; this.slowUntil = 0; this.popupUntil = 0; this.tickHold = 0;
      this.players = []; this.tm = {};
      const awayRing = colourGap(home.color, away.color) < 120;
      const add = (team, side) => {
        const tac = team.tactic || { mentality: team.mentality, style: team.style };
        const st = STYLE[tac.style] ? tac.style : 'tiki';
        const mt = MENT[tac.mentality] || MENT.balanced;
        const S = STYLE[st];
        const P = Object.assign({}, S, {
          style: st,
          def: [Math.max(8, S.def[0] + mt.line), S.def[1] + mt.line], poss: [S.poss[0] + mt.line, S.poss[1] + mt.line],
          press: Math.max(1, S.press + mt.press), cp: Math.max(1, S.cp + mt.press), risk: clamp(S.risk + mt.risk, 0.05, 0.95),
          wP: S.wP + mt.width, wD: S.wD + mt.width, fb: Math.max(0, S.fb + mt.push),
        });
        const slots = FORM[team.formation] || FORM['4-4-2'];
        let num = 2;
        const list = slots.map(([pos, fx, fy], i) => this.mkPlayer(team, side, i, pos, fx, fy, byId, side === 'a' && awayRing, pos === 'GK' ? 1 : num++));
        const backs = list.filter((p) => p.group === 'DEF');
        const fwds = list.filter((p) => p.group === 'FWD').sort((p, q) => q.d0 - p.d0);
        this.tm[side] = { side, P, backD0: backs.length ? Math.min(...backs.map((p) => p.d0)) : 11, wonAt: -99, lostAt: -99, outlet: fwds[0] || null, short: 0 };
        this.players.push(...list);
      };
      add(home, 'h');
      add(away, 'a');
      this.key = key;
      this.refreshRoster();
      this.kickoffPositions(true);
      this.ball = { x: W / 2, y: H / 2, h: 0, vx: 0, vy: 0, owner: null, fl: null };
    }
    mkPlayer(team, side, i, pos, fx, fy, byId, hollow, num) {
      const p = byId((team.lineup || [])[i]);
      const d = p && R.detailed ? R.detailed(p) : null;
      const g = (k, def) => (d && typeof d[k] === 'number' ? d[k] : def);
      const gk = pos === 'GK';
      const base = (p && (p.PAC || p.SPD)) || 65;
      const pace = gk ? (p && p.SPD) || 55 : (g('sprint', base) + g('acceleration', base)) / 2;
      const gkd = g('distribution', 60);
      return {
        side, pos, d0: 1.5 + fy * 0.48, y0: side === 'h' ? (fx / 100) * H : H - (fx / 100) * H,
        id: p ? p.id : null, name: p ? p.name : '', num, color: team.color, hollow,
        group: gk ? 'GK' : R.POS_GROUP[pos], fb: pos === 'LB' || pos === 'RB', wide: ['LM', 'RM', 'LW', 'RW'].includes(pos),
        pace, top: 6.3 + pace * 0.034, accel: 4.6 + g('acceleration', pace) * 0.042,
        pas: gk ? gkd : g('shortPass', 65), lp: gk ? gkd : g('longPass', 62), vis: g('vision', 62), dri: g('dribbling', 62), ctl: g('ballControl', 62),
        tck: g('tackling', 55), itc: g('interceptions', 55), cro: g('crossing', 55), hea: g('heading', 55), str: g('strength', 60),
        x: 0, y: 0, vx: 0, vy: 0, fx: side === 'h' ? 1 : -1, fy: 0, face: null,
        phase: rnd() * 6.28, run: null, carry: null, stun: 0, out: false, leaving: false, decideAt: null, hold: false, nextTackle: 0,
      };
    }
    refreshRoster() {
      this.on = { h: this.players.filter((p) => p.side === 'h' && !p.out), a: this.players.filter((p) => p.side === 'a' && !p.out) };
      for (const s of ['h', 'a']) if (this.tm[s]) this.tm[s].short = Math.max(0, 11 - this.on[s].length);
    }
    X(side, d) { return side === 'h' ? d : W - d; }
    D(side, x) { return side === 'h' ? x : W - x; }
    dir(side) { return side === 'h' ? 1 : -1; }
    team(side) { return this.on[side]; }
    byId(id) { return id == null ? null : this.players.find((p) => p.id === id && !p.out); }
    keeper(side) { return this.on[side].find((p) => p.pos === 'GK'); }
    inBox(side, pt) { return this.D(side, pt.x) < 16.5 && Math.abs(pt.y - H / 2) < 20.16; }
    nearest(list, pt, skip) {
      let best = null, bd = 1e9;
      for (const p of list) { if (p === skip || p.out) continue; const d = dist(p, pt); if (d < bd) { bd = d; best = p; } }
      return best;
    }
    // Time to get somewhere from a standing start (or less if already moving).
    timeTo(p, pt) { const sp = Math.hypot(p.vx, p.vy); return dist(p, pt) / p.top + Math.max(0, p.top - sp) / (2 * p.accel) + 0.15; }
    rem(item) { return ((item.dl - this.now) / 1000) * this.vf; }
    // When minute i starts in real time, counting the stops (goals, half time) on the way there.
    tickStart(i) {
      let t = this.tickAt + (i - this.tickI) * this.msPerTick;
      if (i > this.tickI) { t += this.tickHold || 0; for (const h of this.holds) if (h.i > this.tickI && h.i < i) t += h.ms; }
      return t;
    }
    ballSide() {
      const b = this.ball;
      if (b.owner) return b.owner.side;
      if (b.fl && b.fl.side) return b.fl.side;
      return this.poss;
    }
    say(text, x, y) { this.cap = { text, x, y, until: performance.now() + 1100 }; }
    kickoffSpot(p) { return { x: this.X(p.side, Math.min(p.d0, 47)), y: p.y0 }; }
    kickoffPositions(snap) {
      for (const p of this.players) {
        const s = this.kickoffSpot(p);
        if (snap) { p.x = s.x; p.y = s.y; p.vx = p.vy = 0; p.run = null; }
        else p.run = { x: s.x, y: s.y, urg: 0.4, keep: true };
      }
    }

    // ---------- feed from the server ----------
    update(m, msPerTick, sentOffIds, paused) {
      msPerTick = msPerTick > 0 ? msPerTick : 1000;
      if (!m) return;
      this.paused = !!paused;
      // Game seconds per real second: a touch quicker than life at x1, much quicker at x25.
      this.vfBase = clamp(1.35 * Math.pow(1000 / Math.max(25, msPerTick), 0.55), 1.35, 7.5);
      if (!this.boost) this.boost = 1;
      this.vf = Math.min(this.vfBase * this.boost, Math.max(9, this.vfBase * 1.6));
      this.msPerTick = msPerTick;
      const pace = this.pace = paceOf(msPerTick);
      // At the quick speeds there is no time for build-up: each goal cuts to its shot (checkGoalDue).
      if (pace.quick && (this.pendingGoals.length || this.pendingShots.length)) { this.pendingGoals = []; this.pendingShots = []; }
      let changed = false;
      for (const p of this.players) {
        if (!p.out && sentOffIds && sentOffIds.has(p.id)) {
          // Sent off: he walks to the nearest touchline and leaves; his side drops a little deeper.
          p.out = true; p.leaving = true; changed = true;
          p.run = { x: p.x, y: p.y < H / 2 ? -2.5 : H + 2.5, urg: 0.4, keep: true };
          const b = this.ball;
          if (b.owner === p) { b.owner = null; b.vx = b.vy = 0; }
          if (b.fl && b.fl.to === p) b.fl.to = null;
        }
      }
      if (changed) this.refreshRoster();
      const evs = m.events || [];
      for (let i = this.seenEvents; i < evs.length; i++) {
        const e = evs[i];
        if (e.type === 'yellow' || e.type === 'red') {
          const p = this.players.find((q) => q.id === e.pid);
          if (p) this.cards.push({ p, red: e.type === 'red', until: performance.now() + 1800 });
        }
      }
      this.seenEvents = evs.length;
      if (m.clock && m.clock.ft) {
        if (this.lastTick !== 'ft') { this.lastTick = 'ft'; this.pendingShots = []; this.dropGoalsBefore(1e9); }
        return;
      }
      const f = m.flow;
      if (!f) return;
      const ht = m.htAt >= 0 ? m.htAt : 1e9, goalMs = pace.goal;
      // Chances still to come. Nothing from the second half starts before the teams have changed ends.
      const ahead = (m.ahead || []).filter((g) => !(f.i < ht && g.i > ht));
      this.holds = (m.ahead || []).filter((g) => g.goal).map((g) => ({ i: g.i, ms: goalMs }));
      if (ht < 1e9) this.holds.push({ i: ht, ms: pace.half });
      if (f.i !== this.lastTick) {
        const first = this.lastTick === -1;
        this.lastTick = f.i;
        this.tickAt = performance.now(); this.tickI = f.i;
        // The server holds the clock on a goal minute and at half time.
        this.tickHold = f.goal ? goalMs : f.ht ? pace.half : 0;
        this.lastHt = !!f.ht;
        // Deadlines follow the real clock (it stops for goal holds and pauses).
        const fix = (it) => { if (it && it.i != null) it.dl = this.tickStart(it.i); };
        this.pendingGoals.forEach(fix); this.pendingShots.forEach(fix); this.queue.forEach(fix);
        if (this.action && this.action.type === 'attack') fix(this.action);
        // The clock has moved on: whatever is left of an earlier goal goes too.
        this.dropGoalsBefore(f.i);
        if (first) {
          this.flip = f.i >= ht;
          if (f.i > 0 && f.goal) { this.done.add(f.i); this.netted.add(f.i); } // joined just after this goal
          this.queue.unshift({ type: 'kickoff', team: 'h', first });
        } else if (f.i >= ht && !this.flip) this.changeEnds();
        if (f.ht) return;
        this.want = f.p; this.zone = f.z || 50; this.how = f.how || null;
        const bt = this.ballSide();
        this.mis = bt !== f.p ? this.mis + 1 : 0;
        if (!pace.quick && !this.done.has(f.i) && (f.shot || f.goal)) this.schedule(f);
        this.goalDue = f.goal && !this.netted.has(f.i) ? { g: f, i: f.i, at: performance.now() } : null;
      }
      const now = performance.now();
      // The next goal still to come, so nothing else gets in its way.
      this.nextGoalI = null;
      if (pace.quick) return;
      for (const g of ahead) if (g.goal && !this.done.has(g.i)) { this.nextGoalI = g.i; break; }
      for (const g of ahead) {
        if (this.done.has(g.i)) continue;
        const lead = ((g.goal ? LEAD_GOAL : LEAD_SHOT) * 1000) / this.vf + 120;
        if (this.tickStart(g.i) - now <= lead) this.schedule(g);
      }
    }
    // A shot or goal: plan it now, or line it up behind what is already showing.
    schedule(g) {
      this.done.add(g.i);
      const item = { g, i: g.i, dl: this.tickStart(g.i) };
      // A lesser chance that would crowd a goal (or one already waiting) is not shown.
      if (!g.goal) {
        const gap = (i) => ((this.tickStart(i) - item.dl) / 1000) * this.vf;
        if (this.pendingGoals.length || (this.nextGoalI != null && this.nextGoalI > g.i && gap(this.nextGoalI) < LEAD_GOAL + 4)) return;
      }
      if (g.goal) {
        // A goal takes over from a lesser chance that has not been struck yet.
        const cur = this.action;
        if (cur && cur.type === 'attack' && !cur.goal && !cur.shotTaken) cur.abort = true;
        this.queue = this.queue.filter((a) => !(a.type === 'attack' && !a.goal));
      }
      if (this.busy()) {
        if (g.goal) { this.pendingGoals.push(item); this.pendingGoals.sort((x, y) => x.i - y.i); }
        else this.pendingShots.push(item);
        return;
      }
      this.planAttack(item);
    }
    // Is the next goal due within LEAD_GOAL + extra game seconds?
    goalSoon(extra) {
      return this.nextGoalI != null && ((this.tickStart(this.nextGoalI) - this.now) / 1000) * this.vf < LEAD_GOAL + extra;
    }
    // How many game seconds short the next goal is of a comfortable build-up.
    catchUp() {
      let need = 0;
      const a = this.action;
      if (a && a.type === 'attack' && a.goal && !a.shotTaken) need = Math.max(need, 3 - this.rem(a));
      else if (a && a.type !== 'attack' && this.goalSoon(-LEAD_GOAL + 6)) need = Math.max(need, 2);
      for (const q of this.queue) if (q.type === 'attack' && q.goal) need = Math.max(need, 8 - this.rem(q));
      if (this.pendingGoals.length) need = Math.max(need, 10 - this.rem(this.pendingGoals[0]));
      return need;
    }
    // The goal pop-up has gone (or the clock has moved on): everyone walks back to their kick-off spots,
    // shown over `ms` of real time whatever the match speed, then play restarts.
    skipCelebration(ms = 750) {
      const a = this.action;
      if (!a || a.type !== 'celebrate') return;
      this.walkToKickoff(other(a.team), ms);
    }
    // Everything belonging to a goal from before minute i is over.
    dropGoalsBefore(i) {
      const old = (a) => a && (a.type === 'celebrate' || (a.type === 'attack' && a.goal)) && a.i < i;
      this.pendingGoals = this.pendingGoals.filter((x) => x.i >= i);
      const a = this.action;
      if (old(a)) { this.walkToKickoff(other(a.team), this.pace.quick ? 100 : 400); return; }
      const q = this.queue.find(old);
      if (!q) return;
      this.queue = this.queue.filter((x) => !old(x) && x.type !== 'kickoff');
      this.queue.unshift({ type: 'kickoff', team: other(q.team) });
    }
    // Half time: the picture turns round under the players, and they cross to their new ends.
    changeEnds() {
      this.flip = !this.flip;
      const turn = (o) => { o.x = W - o.x; o.y = H - o.y; };
      for (const p of this.players) { turn(p); p.fx = -p.fx; p.fy = -p.fy; p.leaving = false; }
      turn(this.ball);
      this.queue = []; this.pendingGoals = []; this.pendingShots = []; this.cards = []; this.fx = []; this.cap = null;
      this.walkToKickoff('a', Math.min(800, this.pace.half));
    }
    // Stop whatever is going on and glide players and ball to where `spots` (player -> point) says.
    glide(spots, ball, ms, then) {
      const b = this.ball;
      this.action = null;
      for (const p of this.players) {
        if (p.top0) { p.top = p.top0; p.top0 = null; }
        if (p.out) continue; // sent off: let him finish walking away
        p.run = null; p.carry = null; p.face = null; p.stun = 0; p.vx = p.vy = 0;
      }
      this.protect = null; this.claimOnly = null; this.forceInt = null; this.forcePresser = null;
      this.netBulge = null; this.slowUntil = 0;
      this.resetAnim = { t0: performance.now(), ms, then, ball: { x: b.x, y: b.y, x1: ball.x, y1: ball.y }, moves: [...spots].map(([p, s]) => ({ p, x0: p.x, y0: p.y, x1: s.x, y1: s.y })) };
      this.ball = { x: b.x, y: b.y, h: 0, vx: 0, vy: 0, owner: null, fl: null };
    }
    walkToKickoff(team, ms) {
      this.queue = this.queue.filter((q) => q.type !== 'celebrate' && q.type !== 'kickoff' && q.type !== 'restart');
      this.queue.unshift({ type: 'kickoff', team });
      this.snapKick = true; // the kick-off that follows starts with everyone already in place
      // Where everyone ends up: their kick-off spots, with the two kick-off takers on the centre spot.
      const dir = this.dir(team);
      const outs = this.on[team].filter((p) => p.pos !== 'GK').sort((p, q) => q.d0 - p.d0);
      const to = new Map(this.players.filter((p) => !p.out).map((p) => [p, this.kickoffSpot(p)]));
      if (outs[0]) to.set(outs[0], { x: W / 2 - dir * 0.7, y: H / 2 });
      if (outs[1]) to.set(outs[1], { x: W / 2 - dir * 1.2, y: H / 2 + 5 });
      this.glide(to, { x: W / 2, y: H / 2 }, ms);
    }
    // The clock is on a goal minute and the goal is not in the net yet. A move under way gets
    // time to finish; otherwise cut to the finish, so the right team scores it while the clock waits.
    checkGoalDue(now) {
      const due = this.goalDue;
      if (!due) return;
      const a = this.action, mine = a && a.type === 'attack' && a.goal && a.i === due.i;
      if (mine && a.shotTaken) return;
      // Attacking already: let the move play out. Still winning the ball: a little less time.
      if (mine && !this.pace.quick && now - due.at < Math.min(a.phase === 'gain' ? 900 : 2500, this.pace.goal - 1900)) return;
      this.goalDue = null;
      this.finishNow(due, mine);
    }
    finishNow({ g, i }, mine) {
      const team = g.p, opp = other(team), b = this.ball;
      const s = (() => { const p = this.byId(g.s); return p && p.side === team ? p : this.on[team].filter((q) => q.pos !== 'GK').sort((p1, q) => q.d0 - p1.d0)[0]; })();
      if (!s) return;
      // Already attacking near goal: the others stay where they are and only the ball and scorer move.
      const near = mine && this.D(team, b.x) > 62;
      const spot = near && this.D(team, s.x) > 78 && this.D(team, s.x) < 100 && Math.abs(s.y - H / 2) < 18
        ? { x: s.x, y: s.y } : { x: this.X(team, 86 + rnd() * 6), y: H / 2 + (rnd() - 0.5) * 16 };
      const to = new Map();
      for (const p of this.players) {
        if (p.out) continue;
        if (p === s) to.set(p, spot);
        else if (p.pos === 'GK') to.set(p, { x: this.X(p.side, p.side === team ? 12 : 2), y: H / 2 + (p.side === team ? 0 : (spot.y - H / 2) * 0.2) });
        else if (near) to.set(p, { x: p.x, y: p.y });
        else {
          const d = p.side === team ? clamp(p.d0 + 34, 40, 90) : clamp(p.d0 * 0.62, 7, 38);
          const t = { x: this.X(p.side, d), y: lerp(p.y0, H / 2, 0.25) };
          const gap = dist(t, spot);
          if (gap < 3) t.y = clamp(spot.y + (t.y < spot.y ? -3.2 : 3.2), 2, H - 2);
          to.set(p, t);
        }
      }
      this.pendingGoals = this.pendingGoals.filter((x) => x.i !== i);
      this.pendingShots = [];
      this.queue = [{ type: 'celebrate', team, sid: g.s, i }, { type: 'kickoff', team: opp }];
      const act = { type: 'attack', team, sid: g.s, aid: g.a, route: g.t, outcome: 'goal', goal: true, i, dl: performance.now(), t0: this.T, phase: 'shoot', f: 'carry', kind: 'through', shooter: s, spot };
      this.glide(to, { x: spot.x + this.dir(team) * 0.75, y: spot.y }, this.pace.quick ? Math.min(130, this.pace.goal / 11) : near ? 250 : 500, () => {
        this.deadBall = false;
        this.action = act;
        this.gain(s);
        this.shoot(act);
      });
    }
    // One frame of the walk back after a goal; true while it is still running.
    stepReset(now) {
      const r = this.resetAnim;
      if (!r) return false;
      const k = clamp((now - r.t0) / r.ms, 0, 1), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      for (const m of r.moves) {
        const nx = lerp(m.x0, m.x1, e), ny = lerp(m.y0, m.y1, e);
        const dx = nx - m.p.x, dy = ny - m.p.y;
        if (Math.hypot(dx, dy) > 0.01) { const l = Math.hypot(dx, dy); m.p.fx = dx / l; m.p.fy = dy / l; }
        m.p.x = nx; m.p.y = ny;
      }
      this.ball.x = lerp(r.ball.x, r.ball.x1, e); this.ball.y = lerp(r.ball.y, r.ball.y1, e);
      if (k >= 1) {
        this.resetAnim = null;
        for (const m of r.moves) { m.p.fx = this.dir(m.p.side); m.p.fy = 0; }
        if (r.then) r.then();
        return false;
      }
      return true;
    }
    busy() {
      const crit = (a) => a && !a.abort && (a.type === 'celebrate' || a.type === 'kickoff' || a.type === 'attack');
      return crit(this.action) || this.queue.some(crit);
    }
    planAttack(item) {
      const g = item.g;
      this.queue.push({ type: 'attack', team: g.p, sid: g.s, aid: g.a, route: g.t, outcome: g.goal ? 'goal' : g.shot, goal: !!g.goal, i: g.i, dl: item.dl });
      if (g.goal) {
        this.queue.push({ type: 'celebrate', team: g.p, sid: g.s, i: g.i });
        this.queue.push({ type: 'kickoff', team: other(g.p) });
      }
    }

    // ---------- actions ----------
    nextAction() {
      if (this.queue.length) return this.queue.shift();
      if (this.pendingGoals.length) { this.planAttack(this.pendingGoals.shift()); return this.queue.shift(); }
      while (this.pendingShots.length) {
        const it = this.pendingShots.shift();
        if (this.rem(it) > 2.6) { this.planAttack(it); return this.queue.shift(); }
      }
      if (this.lastTick === 'ft' || this.lastHt) return { type: 'hold' };
      return { type: 'play' };
    }
    start(a) {
      a.t0 = this.T;
      const b = this.ball;
      switch (a.type) {
        case 'hold':
          this.deadBall = true;
          if (b.owner) b.owner.carry = { x: b.owner.x, y: b.owner.y, urg: 0 };
          for (const p of this.players) if (!p.out && p !== b.owner) { const s = this.kickoffSpot(p); p.run = { x: s.x, y: s.y, urg: 0.35, keep: true }; }
          break;
        case 'win':
          a.how = this.pickHow(a.team, a.how);
          this.claimOnly = a.team;
          break;
        case 'attack': this.startAttack(a); break;
        case 'restart': this.startRestart(a); break;
        case 'celebrate': {
          const scorer = this.byId(a.sid) || this.nearest(this.on[a.team], b);
          a.scorer = scorer;
          this.deadBall = true;
          const cx = this.X(a.team, W - 2), cy = scorer && scorer.y < H / 2 ? 2 : H - 2;
          if (scorer) scorer.run = { x: cx, y: cy, urg: 1, keep: true };
          for (const p of this.on[a.team]) if (p !== scorer && p.pos !== 'GK' && rnd() < 0.85) p.run = { follow: scorer, urg: 0.95, keep: true };
          for (const p of this.on[other(a.team)]) if (p.pos !== 'GK') { const s = this.kickoffSpot(p); p.run = { x: s.x, y: s.y, urg: 0.3, keep: true }; }
          // Celebrate until the GOAL pop-up ends; that ends the celebration with the walk back to kick-off
          // (skipCelebration). The long duration is only a fallback if no pop-up ever comes.
          a.dur = 1e9;
          a.fallback = performance.now() + this.pace.goal + 500;
          break;
        }
        case 'kickoff': {
          this.deadBall = true;
          if (b.owner) { b.owner.carry = null; b.owner = null; b.vx = b.vy = 0; }
          const team = a.team;
          const outs = this.on[team].filter((p) => p.pos !== 'GK').sort((p, q) => q.d0 - p.d0);
          a.k1 = outs[0]; a.k2 = outs[1];
          const dir = this.dir(team);
          for (const p of this.players) {
            if (p.out) continue;
            let s = this.kickoffSpot(p);
            if (p === a.k1) s = { x: W / 2 - dir * 0.7, y: H / 2 };
            if (p === a.k2) s = { x: W / 2 - dir * 1.2, y: H / 2 + 5 };
            p.run = { x: s.x, y: s.y, urg: dist(p, s) > 15 ? 0.85 : 0.55, keep: true };
            if (p === a.k1) a.spot = s;
            if (this.snapKick) { p.x = s.x; p.y = s.y; p.vx = p.vy = 0; }
          }
          a.minDur = a.first ? 0.3 : 0.9;
          if (this.snapKick) { this.snapKick = false; a.minDur = 0.15; }
          if (this.goalSoon(4) || this.pendingGoals.length) { a.minDur = 0.3; for (const p of this.players) if (p.run && p.run.keep) p.run.urg = 1; }
          break;
        }
      }
    }
    // Runs every substep while an action is live; returns true when finished.
    step(a, dt) {
      const b = this.ball;
      const el = this.T - a.t0;
      switch (a.type) {
        case 'play': return this.stepPlay(a);
        case 'win': return this.stepWin(a);
        case 'attack': return this.stepAttack(a);
        case 'restart': return this.stepRestart(a);
        case 'hold':
          if (!b.fl && !b.owner && el > 1 && dist(b, { x: W / 2, y: H / 2 }) > 1) this.kickTo(null, W / 2, H / 2, { v: 14, peak: 1.5, c: 0.1, kind: 'reset', stop: true });
          return this.queue.length > 0 || this.pendingGoals.length > 0;
        case 'celebrate': {
          // The beaten keeper fishes the ball out and boots it back to the centre.
          const kp = this.keeper(other(a.team));
          if (!a.ret && el > 0.5 && !b.fl) {
            if (kp && dist(kp, b) > 1.6 && el < 1.8) { kp.run = { x: clamp(b.x, 0.5, W - 0.5), y: b.y, urg: 0.7, until: this.T + 0.3 }; }
            else { a.ret = true; this.kickTo(kp && dist(kp, b) < 2 ? kp : null, W / 2, H / 2, { v: 17, peak: 4, c: 0.1, kind: 'reset', stop: true }); }
          }
          if (performance.now() > a.fallback) { this.skipCelebration(); return false; }
          return el > a.dur;
        }
        case 'kickoff': {
          const centre = { x: W / 2, y: H / 2 };
          if (b.owner) { b.owner.carry = null; b.owner = null; b.vx = b.vy = 0; }
          if (b.fl && b.fl.kind !== 'reset') { b.fl.to = null; b.fl.onEnd = null; b.fl.stop = true; }
          if (!b.fl && !b.owner && dist(b, centre) > 0.6) this.kickTo(null, W / 2, H / 2, { v: 15, peak: 2, c: 0.1, kind: 'reset', stop: true });
          if (el > 1) for (const p of this.players) if (p.run && p.run.keep) p.run.urg = 1;
          if (this.lastHt) return false; // wait for the second half to start
          const k1 = a.k1 && !a.k1.out ? a.k1 : this.nearest(this.on[a.team], centre);
          if (!k1) return true;
          let onside = true;
          for (const p of this.players) if (!p.out && p !== k1 && this.D(p.side, p.x) > W / 2 + 0.3) { onside = false; break; }
          const hurry = this.pendingGoals.length > 0 || this.goalSoon(3);
          const ready = !b.fl && dist(b, centre) < 0.7 && dist(k1, a.spot) < (hurry ? 2.5 : 1.3) && el > a.minDur && (onside || el > (hurry ? 0.4 : 2));
          if (!ready) return false;
          for (const p of this.players) p.run = p.leaving ? p.run : null;
          this.deadBall = false;
          this.gain(k1);
          const back = this.on[a.team].filter((p) => p !== k1 && p.pos !== 'GK' && p.group !== 'FWD' && this.D(p.side, p.x) < W / 2 - 4);
          const m = back.length ? back[Math.floor(rnd() * back.length)] : a.k2;
          if (m) this.pass(k1, m, {});
          return true;
        }
        default: return el > (a.dur || 0);
      }
    }

    // ----- free play -----
    stepPlay(a) {
      if (a.end) return true;
      if (this.queue.length || this.pendingGoals.length) return true;
      if (this.pendingShots.some((it) => this.rem(it) > 2.6)) return true;
      if (this.lastHt || this.lastTick === 'ft') return true;
      const b = this.ball;
      if (this.deadBall && !b.fl) {
        this.deadBall = false;
        if (b.x < 0 || b.x > W || b.y < 0 || b.y > H) { this.ballOut(); return true; }
      }
      if (this.want && this.mis >= 2 && this.ballSide() !== this.want && !b.fl) {
        this.queue.push({ type: 'win', team: this.want, how: this.how });
        return true;
      }
      this.runsTick();
      const o = b.owner;
      if (o) {
        this.tackleCheck(o);
        if (b.owner === o && !o.hold && this.T >= (o.decideAt || 0)) {
          const opt = this.options(o);
          if (opt) this.act(o, opt);
        }
      }
      return false;
    }
    // Forwards run in behind, full-backs overlap.
    runsTick() {
      if (this.T < this.nextRuns) return;
      this.nextRuns = this.T + 0.3;
      const o = this.ball.owner;
      if (!o) return;
      const T = this.tm[o.side], P = T.P, od = this.D(o.side, o.x), off = this.offside[o.side];
      for (const p of this.on[o.side]) {
        if (p === o || p.run || p.pos === 'GK') continue;
        if ((p.group === 'FWD' || p.pos === 'AM') && od > 30 && off < W - 12 && rnd() < P.through * 0.2) {
          p.run = { x: this.X(p.side, Math.min(W - 9, off + 6 + rnd() * 9)), y: clamp(p.y + (H / 2 - p.y) * 0.3 + (rnd() - 0.5) * 8, 4, H - 4), urg: 1, until: this.T + 1.6 + rnd(), behind: true };
        } else if (p.fb && o.wide && Math.sign(o.y - H / 2) === Math.sign(p.y - H / 2) && od > 45 && P.fb > 3 && rnd() < (P.wide ? 0.45 : 0.15)) {
          p.run = { x: this.X(p.side, Math.min(W - 6, od + 10)), y: o.y < H / 2 ? 3.5 : H - 3.5, urg: 1, until: this.T + 2.2, behind: true };
        }
      }
    }
    tackleCheck(o) {
      const pr = this.pressers[0];
      if (!pr || pr.stun > this.T || pr.side === o.side) return;
      if (dist(pr, o) > 1.6 || this.T < pr.nextTackle) return;
      pr.nextTackle = this.T + 0.8 + rnd() * 0.6;
      if (this.protect === o.side || this.deadBall) return;
      const p = (this.want === pr.side ? 0.6 : 0.12) * 2 * sig((pr.tck - o.dri) / 12);
      if (rnd() < p) this.tackle(pr, o, false);
      else {
        // Beaten: the tackler goes to ground, the dribbler skips away.
        pr.stun = this.T + 0.45;
        o.carry = { x: clamp(o.x + this.dir(o.side) * 6, 2, W - 2), y: clamp(o.y + (o.y < pr.y ? -3 : 3), 2, H - 2), urg: 1, until: this.T + 0.7 };
        o.decideAt = this.T + 0.5;
        this.stats.dribbles++;
      }
    }
    tackle(tk, o, foul, clean) {
      const b = this.ball;
      this.fx.push({ x: (tk.x + o.x) / 2, y: (tk.y + o.y) / 2, until: performance.now() + 350 });
      this.stats.tackles++;
      if (foul) {
        tk.stun = this.T + 0.7; o.stun = this.T + 0.3;
        b.owner = null; b.vx = b.vy = 0;
        this.queue.unshift({ type: 'restart', kind: 'free', side: tk.side, spot: { x: b.x, y: b.y } });
        if (this.action && (this.action.type === 'play' || this.action.type === 'win')) this.action.end = true;
        this.deadBall = true;
        this.say('Foul', b.x, b.y);
        return;
      }
      o.stun = this.T + 0.45;
      o.hold = false;
      if (clean || rnd() < 0.55) { this.gain(tk); this.say('Tackle', b.x, b.y); return; }
      // Poked loose.
      const dir = this.dir(tk.side);
      let ax = dir * (0.4 + rnd() * 0.6), ay = (rnd() - 0.5) * 1.6;
      if (b.y < 6) ay = Math.abs(ay); if (b.y > H - 6) ay = -Math.abs(ay);
      const n = Math.hypot(ax, ay) || 1, sp = 5 + rnd() * 3;
      b.owner = null; b.vx = (ax / n) * sp; b.vy = (ay / n) * sp;
      this.lastTouch = tk.side; this.lastKicker = tk; this.kickT = this.T;
      tk.stun = this.T + 0.2;
      this.say('Tackle', b.x, b.y);
    }

    // ----- turnovers the engine asks for -----
    pickHow(team, given) {
      if (['tackle', 'intercept', 'clearance', 'out', 'foul', 'keeper'].includes(given)) return given;
      const P = this.tm[team].P, bd = this.D(team, this.ball.x);
      const w = { tackle: 3 + (P.style === 'gegen' ? 3 : 0), intercept: 3.5 + (P.style === 'tiki' || P.style === 'bus' ? 1 : 0), out: 0.8, foul: 0.4, clearance: bd < 30 ? 3.5 : 0, keeper: bd < 24 ? 1.5 : 0 };
      let tot = 0; for (const k in w) tot += w[k];
      let r = rnd() * tot;
      for (const k in w) { r -= w[k]; if (r <= 0) return k; }
      return 'tackle';
    }
    stepWin(a) {
      const b = this.ball, Wt = a.team, Lt = other(Wt);
      const fin = () => { this.claimOnly = null; this.forceInt = null; this.forcePresser = null; return true; };
      if (a.end || this.queue.some((q) => q.type === 'attack') || this.pendingGoals.length) return fin();
      if (b.owner && b.owner.side === Wt) return fin();
      if (this.T - a.t0 > 8) return fin();
      this.claimOnly = Wt;
      if (b.fl || this.deadBall || !b.owner) return false;
      const o = b.owner;
      o.hold = true;
      const bdW = this.D(Wt, b.x);
      let how = a.how;
      if (how === 'clearance' && bdW > 34) how = 'intercept';
      if (how === 'keeper' && (bdW > 38 || !this.keeper(Wt))) how = 'intercept';
      if (a.tried) how = 'tackle';
      const dir = this.dir(Lt);
      switch (how) {
        case 'intercept': {
          a.tried = true;
          this.riskyPass(o, Wt);
          break;
        }
        case 'out': {
          a.tried = true;
          const ty = o.y < H / 2 ? -1.5 : H + 1.5, tx = clamp(o.x + dir * (8 + rnd() * 10), 3, W - 3);
          this.kickTo(o, tx, ty, { v: 16, peak: 0.4, c: 0.3, kind: 'pass' });
          break;
        }
        case 'clearance': {
          a.tried = true;
          const tx = this.X(Wt, 8 + rnd() * 6), ty = H / 2 + (rnd() - 0.5) * 16;
          const dfd = this.nearest(this.on[Wt].filter((p) => p.pos !== 'GK'), { x: tx, y: ty });
          const fl = this.kickTo(o, tx, ty, { v: 18, peak: 2.5, c: 0.12, kind: 'cross' });
          if (dfd) {
            dfd.run = { x: tx, y: ty, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4 };
            fl.onEnd = (f) => { if (dist(dfd, b) < 3) this.headClear(dfd, true); else this.looseFrom(f); };
          }
          break;
        }
        case 'keeper': {
          a.tried = true;
          const gk = this.keeper(Wt);
          const tx = this.X(Wt, 8 + rnd() * 5), ty = H / 2 + (rnd() - 0.5) * 8;
          const fl = this.kickTo(o, tx, ty, { v: 17, peak: 0.6, c: 0.4, kind: 'pass' });
          gk.run = { x: tx, y: ty, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4 };
          fl.onEnd = (f) => {
            if (dist(gk, b) < 3) { this.gain(gk); this.say('Keeper gathers', b.x, b.y); this.queue.unshift({ type: 'restart', kind: 'keeper', side: Wt }); }
            else this.looseFrom(f);
          };
          break;
        }
        default: {
          if (!a.tk || a.tk.out) a.tk = this.nearest(this.on[Wt].filter((p) => p.pos !== 'GK'), o);
          this.forcePresser = a.tk;
          if (a.tk && dist(a.tk, o) < 1.5 && a.tk.stun <= this.T) this.tackle(a.tk, o, how === 'foul');
        }
      }
      return false;
    }

    // ----- shots and goals -----
    startAttack(a) {
      const team = a.team;
      a.phase = 'gain'; a.f = 'start';
      let s = this.byId(a.sid);
      if (!s || s.side !== team) s = this.on[team].filter((p) => p.pos !== 'GK').sort((p, q) => q.d0 - p.d0)[0];
      a.shooter = s;
      let c = this.byId(a.aid);
      if (c && (c.side !== team || c === s)) c = null;
      a.creator = c;
      a.kind = { through: 'through', counter: 'through', dribble: 'dribble', cross: 'cross', setpiece: 'corner', direct: 'long', longshot: 'lay' }[a.route] || 'through';
      if (a.kind === 'corner' && this.rem(a) < 9.5) a.kind = 'cross';
      let d, y;
      switch (a.kind) {
        case 'dribble': d = 82 + rnd() * 6; y = H / 2 + (rnd() - 0.5) * 18; break;
        case 'cross': case 'corner': d = 94 + rnd() * 4; y = H / 2 + (rnd() - 0.5) * 10; break;
        case 'long': d = 83 + rnd() * 6; y = H / 2 + (rnd() - 0.5) * 12; break;
        case 'lay': d = 72 + rnd() * 6; y = H / 2 + (rnd() - 0.5) * 20; break;
        default: d = 84 + rnd() * 6; y = H / 2 + (rnd() - 0.5) * 16;
      }
      a.spot = { x: this.X(team, d), y };
      a.launchD = { through: 58, dribble: 62, cross: 70, corner: 72, long: 30, lay: 62 }[a.kind];
      this.protect = team; this.claimOnly = team;
    }
    // Seconds needed from the last pass of the build-up to the ball reaching the goal.
    finalNeed(a) {
      const b = this.ball, sp = a.spot;
      const shot = this.shotDur(a);
      const db = Math.hypot(b.x - sp.x, b.y - sp.y);
      switch (a.kind) {
        case 'through': return db / 19 + 0.3 + shot;
        case 'dribble': return db / 16 + 0.8 + shot;
        case 'lay': return db / 16 + 0.6 + shot;
        case 'long': return db / 20 + 0.7 + shot;
        case 'cross': {
          const w = this.winger(a);
          const toWing = w && b.owner !== w ? Math.max(dist(b, w), Math.abs(this.D(a.team, w.x) - 88)) / 18 + 0.5 : 0.3;
          return toWing + 1.6 + shot;
        }
        default: return 8.5 + shot;
      }
    }
    shotDur(a) {
      const gx = this.X(a.team, W);
      return Math.hypot(a.spot.x - gx, a.spot.y - H / 2) / (a.kind === 'cross' || a.kind === 'corner' ? 17 : 27) + 0.05;
    }
    endAttack(a) {
      if (a.shooter && a.shooter.top0) { a.shooter.top = a.shooter.top0; a.shooter.top0 = null; }
      this.protect = null; this.claimOnly = null; this.forceInt = null; this.forcePresser = null;
      if (a.shooter) a.shooter.face = null;
      return true;
    }
    stepAttack(a) {
      const b = this.ball, team = a.team;
      if (a.sub) { if (this.step(a.sub)) a.sub = null; else return false; }
      if (a.abort && !a.shotTaken) return this.endAttack(a);
      if (a.result) return this.endAttack(a);
      if (a.shotTaken) return false;
      this.protect = team; this.claimOnly = team;
      if (!a.shooter || a.shooter.out) a.shooter = this.on[team].filter((p) => p.pos !== 'GK').sort((p, q) => q.d0 - p.d0)[0];
      const s = a.shooter;
      const rem = this.rem(a);
      const late = rem < -1.5;
      // A chance that can no longer come on time is let go; goals always play out.
      if (!a.goal && rem < -1.2) return this.endAttack(a);
      if (a.phase === 'gain') {
        if (b.owner && b.owner.side === team) { a.phase = 'build'; return false; }
        if (b.fl || this.deadBall || !b.owner) {
          if (!b.fl && !b.owner && this.deadBall) {
            this.deadBall = false;
            if (b.x < 0 || b.x > W || b.y < 0 || b.y > H) this.ballOut();
          }
          return false;
        }
        const o = b.owner;
        o.hold = true;
        if (o.pos === 'GK' && !a.forced) {
          // The keeper has it: his long kick is won back by the side that will score.
          a.forced = true;
          const m = this.on[team].filter((p) => p.pos !== 'GK' && p.group !== 'DEF').sort((p, q) => dist(p, o) - dist(q, o))[0];
          if (m) { const L = this.lead(m, m, 18, 25); const fl = this.kickTo(o, L.x, L.y, { v: L.v, peak: 3 + dist(b, L) * 0.06, c: 0.1, to: m, kind: 'long' }); this.stats.aerials++; void fl; }
          return false;
        }
        if (!a.tk || a.tk.out || a.tk.side !== team) a.tk = this.nearest(this.on[team].filter((p) => p.pos !== 'GK'), o);
        this.forcePresser = a.tk;
        if (a.tk && dist(a.tk, o) < 1.6) this.tackle(a.tk, o, false, true);
        else if (!a.forced && this.T - a.t0 > 0.5 && a.tk && dist(a.tk, o) > 8) {
          // Too far to tackle in time: the pass gets read and cut out instead.
          a.forced = true;
          this.riskyPass(o, team);
        }
        return false;
      }
      this.forcePresser = null;
      if (a.phase === 'build') {
        const o = b.owner;
        if (!o) return false;
        if (o.side !== team) { a.phase = 'gain'; return false; }
        if (rem <= this.finalNeed(a) + 0.15 || this.T - a.t0 > 7 || late) { a.phase = 'final'; a.f = 'start'; return false; }
        if (this.T >= (o.decideAt || 0)) {
          const prefer = a.kind === 'cross' ? this.winger(a) : a.creator;
          const opt = this.options(o, { zoneD: a.launchD, prefer: prefer && prefer !== o ? prefer : null, preferW: rem < this.finalNeed(a) + 2 ? 14 : 5, avoid: a.kind === 'dribble' || a.kind === 'lay' ? null : s, noCross: true });
          if (opt) this.act(o, opt);
        }
        return false;
      }
      if (a.phase === 'final') { this.stepFinal(a, rem); return false; }
      if (a.phase === 'shoot') {
        if (b.owner !== s) { a.phase = 'final'; a.f = 'wait'; return false; }
        const dir = this.dir(team);
        const near = this.D(team, s.x) > W - 14;
        s.carry = { x: clamp(s.x + dir * (near ? 0.6 : 2), 2, W - 2), y: lerp(s.y, H / 2, 0.15), urg: rem > 2.5 ? 0.2 : 0.45 };
        if (rem <= this.shotDur(a) + 0.02 || (this.T - a.ts > 2.2 && rem < this.shotDur(a) + 1)) this.shoot(a);
      }
      return false;
    }
    winger(a) {
      if (a.w && !a.w.out) return a.w;
      const team = a.team, s = a.shooter;
      let w = a.creator && (a.creator.wide || a.creator.fb) ? a.creator : null;
      if (!w) {
        const flankY = this.ball.y < H / 2 ? 4 : H - 4;
        w = this.nearest(this.on[team].filter((p) => p !== s && p.pos !== 'GK' && (p.group !== 'DEF' || p.fb)), { x: this.X(team, 88), y: flankY }, s);
      }
      a.w = w;
      return w;
    }
    // Pull the chance's spot back towards the shooter so he can get there in time t.
    reach(a, s, t) {
      const d = dist(s, a.spot), can = Math.max(2, s.top * (t - 0.15 - Math.max(0, s.top - Math.hypot(s.vx, s.vy)) / (2 * s.accel)));
      if (d <= can) return;
      const k = can / d;
      a.spot.x = lerp(s.x, a.spot.x, k); a.spot.y = lerp(s.y, a.spot.y, k);
      // Never from further out than 30 m: a scorer who starts deep (a centre-back) sprints harder instead.
      const dd = this.D(a.team, a.spot.x);
      if (dd < W - 30) {
        a.spot.x = this.X(a.team, W - 30);
        const need = dist(s, a.spot) / can;
        if (need > 1) { if (!s.top0) s.top0 = s.top; s.top = Math.min(s.top0 * 1.6, s.top0 * need); }
      }
    }
    // A ball played for a runner: fast enough to look like a real pass, aimed where he can get to.
    lead(r, pt, vMin, vMax) {
      const b = this.ball;
      let x = pt.x, y = pt.y, v = vMin;
      for (let i = 0; i < 3; i++) {
        const dB = Math.hypot(x - b.x, y - b.y), tR = this.timeTo(r, { x, y });
        v = clamp(dB / Math.max(0.3, tR), vMin, vMax);
        const tb = dB / v;
        if (tR <= tb + 0.1) break;
        const can = Math.max(0.5, r.top * (tb - 0.15) * 0.9), d = Math.hypot(x - r.x, y - r.y);
        if (d > can) { x = lerp(r.x, x, can / d); y = lerp(r.y, y, can / d); }
      }
      return { x: clamp(x, 1, W - 1), y: clamp(y, 1, H - 1), v };
    }
    // Running late: the shooter hits it first time instead of taking a touch.
    firstTime(a, fl) {
      if (!fl || fl.to !== a.shooter || this.rem(a) > this.shotDur(a) + fl.dur + 0.6) return;
      const s = a.shooter, b = this.ball, prev = fl.onEnd;
      fl.onEnd = (f) => {
        if (dist(s, b) < 3.2) { this.gain(s); this.shoot(a); }
        else if (prev) prev(f); else this.looseFrom(f);
      };
    }
    goShoot(a) { a.phase = 'shoot'; a.ts = this.T; }
    // The shooter must end up with the ball: lay it to him, or chase it down.
    ensureShooter(a) {
      const b = this.ball, s = a.shooter, o = b.owner;
      if (b.fl || this.deadBall) return;
      if (o === s) { a.f = 'carry'; return; }
      if (!o) { if (this.chasers && !this.chasers.has(s) && dist(s, b) < 12) s.run = { target: 'ball', urg: 1, until: this.T + 0.4 }; return; }
      if (o.side !== a.team) { a.phase = 'gain'; return; }
      if (this.T >= (o.decideAt || 0) - 0.2 || this.rem(a) < 1) this.firstTime(a, this.pass(o, s, { vmul: this.rem(a) < 1 ? 1.25 : 1 }));
    }
    stepFinal(a, rem) {
      const b = this.ball, s = a.shooter, team = a.team, o = b.owner, dir = this.dir(team);
      const sd = this.shotDur(a);
      const spot = a.spot;
      const late = rem < -1.5;
      if (a.f === 'air') return;
      if (a.kind === 'corner') { this.stepCorner(a, rem); return; }
      if (b.fl) return;
      if (a.f === 'carry') {
        if (o !== s) { a.f = 'wait'; return; }
        s.carry = { x: spot.x, y: spot.y, urg: 1 };
        if (dist(s, spot) < 3 || rem <= sd + 0.15) this.goShoot(a);
        return;
      }
      if (a.f === 'wait') { this.ensureShooter(a); return; }
      if (!o) return;
      if (o.side !== team) { a.phase = 'gain'; return; }
      switch (a.kind) {
        case 'through': {
          if (o === s) { a.f = 'carry'; return; }
          this.reach(a, s, Math.max(0.9, rem - sd));
          const air = dist(b, a.spot) > 30;
          const L = this.lead(s, a.spot, air ? 18 : 13, 27);
          a.spot.x = L.x; a.spot.y = L.y;
          const dB = dist(b, L);
          this.firstTime(a, this.kickTo(o, L.x, L.y, { v: L.v, peak: air ? 1.2 + dB * 0.05 : 0, c: air ? 0.15 : 0.4, to: s, kind: 'pass' }));
          this.stats.passes[team]++;
          a.f = 'wait';
          return;
        }
        case 'lay': {
          if (o === s) { a.f = 'carry'; return; }
          if (!a.ran) { a.ran = true; this.reach(a, s, Math.max(0.8, rem - sd - 0.6)); s.run = { x: spot.x, y: spot.y, urg: 0.9, keep: true }; }
          if (dist(s, spot) < 5 || rem <= dist(b, s) / 16 + sd + 0.2) { s.run = null; this.firstTime(a, this.pass(o, s, {})); a.f = 'wait'; }
          return;
        }
        case 'long': {
          if (o === s) { a.f = 'carry'; return; }
          if (dist(o, spot) < 22) { a.kind = 'lay'; return; }
          this.reach(a, s, Math.max(1.2, rem - sd));
          const L = this.lead(s, spot, 18, 26);
          spot.x = L.x; spot.y = L.y;
          const dB = dist(b, spot);
          const fl = this.kickTo(o, spot.x, spot.y, { v: L.v, peak: 2 + dB * 0.07, c: 0.1, to: s, kind: 'long' });
          this.stats.passes[team]++; this.stats.lofted[team]++;
          const dfd = this.nearest(this.on[other(team)].filter((p) => p.pos !== 'GK'), spot);
          if (dfd) dfd.run = { x: spot.x, y: spot.y, at: this.T + fl.dur + 0.1, urg: 1, until: this.T + fl.dur + 0.4 };
          fl.onEnd = (f) => {
            if (dist(s, b) < 3.2) { if (dfd) dfd.stun = this.T + 0.5; this.stats.aerials++; this.gain(s); this.say('Won in the air', b.x, b.y); }
            else this.looseFrom(f);
          };
          this.firstTime(a, fl);
          a.f = 'wait';
          return;
        }
        case 'dribble': {
          if (o !== s) { this.ensureShooter(a); return; }
          if (!a.dfd) {
            this.reach(a, s, Math.max(0.8, (rem - sd) * 0.8));
            a.dfd = this.nearest(this.on[other(team)].filter((p) => p.pos !== 'GK'), { x: (s.x + spot.x) / 2, y: (s.y + spot.y) / 2 });
            if (a.dfd) a.dfd.run = { chase: s, urg: 1, until: this.T + 2.5 };
          }
          if (!a.beaten && a.dfd && dist(a.dfd, s) < 2.3) {
            a.beaten = true;
            a.dfd.stun = this.T + 0.9; a.dfd.run = null;
            const side = s.y < a.dfd.y ? -1 : 1;
            s.carry = { x: clamp(s.x + dir * 3.5, 2, W - 2), y: clamp(s.y + side * 3, 3, H - 3), urg: 1, until: this.T + 0.45 };
            this.fx.push({ x: s.x, y: s.y, until: performance.now() + 300 });
            this.stats.dribbles++;
          }
          if (!s.carry || (s.carry.until && this.T > s.carry.until)) s.carry = { x: spot.x, y: spot.y, urg: 1 };
          if (dist(s, spot) < 2.5 || rem <= sd + 0.1) this.goShoot(a);
          return;
        }
        case 'cross': {
          const w = this.winger(a);
          if (!a.ws) {
            const bd = this.D(team, b.x);
            a.ws = { x: this.X(team, clamp(Math.min(bd + 30, Math.max(bd + 12, 86 + rnd() * 8)), 60, 96)), y: w && w.y < H / 2 ? 4.5 : H - 4.5 };
          }
          if (o === s && a.f === 'start' && !a.passedWide) {
            // The shooter has it: play it wide and attack the box.
            a.passedWide = true;
          }
          if (a.f === 'start') {
            if (o === w) { a.f = 'deliver'; a.td = this.T; return; }
            // Short of time and already wide in their half: whip it in early.
            if (o !== s && this.D(team, o.x) > 62 && Math.abs(o.y - H / 2) > 9 && (dist(b, a.ws) > 30 || rem < 3)) { a.w = o; a.f = 'deliver'; a.td = this.T - 3; return; }
            const lofted = dist(b, a.ws) > 28;
            const L = this.lead(w, a.ws, lofted ? 18 : 13, 25);
            const dB = dist(b, L);
            this.kickTo(o, L.x, L.y, { v: L.v, peak: lofted ? 1.5 + dB * 0.06 : 0, c: lofted ? 0.12 : 0.45, to: w, kind: 'pass' });
            this.stats.passes[team]++;
            a.f = 'toWing';
            return;
          }
          if (a.f === 'toWing') {
            if (o === s) { a.f = 'carry'; return; }
            a.w = o; a.f = 'deliver'; a.td = this.T; return;
          }
          if (a.f === 'deliver') {
            const wq = a.w;
            if (o !== wq) { a.f = 'wait'; return; }
            if (!a.lurk) { a.lurk = true; this.reach(a, s, Math.max(1, rem - sd)); s.run = { x: spot.x - dir * 6, y: spot.y + (rnd() - 0.5) * 4, urg: 0.75, keep: true }; }
            const atLine = this.D(team, wq.x) > 96.5;
            wq.carry = atLine ? { x: wq.x, y: wq.y, urg: 0 } : { x: this.X(team, 97.5), y: clamp(wq.y, 3, H - 3), urg: 0.9 };
            const cd = dist(b, spot) / 19;
            if (rem <= cd + sd + 0.05 || this.T - a.td > 3.5 || late) this.deliverCross(a, wq, 19, 2.6 + rnd() * 0.8);
          }
          return;
        }
      }
    }
    deliverCross(a, from, v, peak) {
      const b = this.ball, s = a.shooter, spot = a.spot;
      s.run = null;
      this.reach(a, s, dist(b, spot) / v);
      this.reach(a, s, dist(b, spot) / v);
      const fl = this.kickTo(from, spot.x, spot.y, { v, peak, c: 0.08, to: s, kind: 'cross' });
      this.stats.crosses++;
      const dfd = this.nearest(this.on[other(a.team)].filter((p) => p.pos !== 'GK'), spot);
      if (dfd) dfd.run = { x: spot.x + (rnd() - 0.5) * 2, y: spot.y + (rnd() - 0.5) * 2, at: this.T + fl.dur + 0.15, urg: 1, until: this.T + fl.dur + 0.5 };
      fl.onEnd = (f) => {
        if (dist(s, b) < 4) { a.header = true; this.shoot(a); }
        else { this.looseFrom(f); a.f = 'wait'; }
      };
      a.f = 'air';
    }
    stepCorner(a, rem) {
      const b = this.ball, s = a.shooter, team = a.team, o = b.owner, dir = this.dir(team);
      switch (a.f) {
        case 'start': {
          if (b.fl) return;
          if (!o) return;
          if (o.side !== team) { a.phase = 'gain'; return; }
          // Driven towards the byline, off a defender and behind.
          const Q = { x: this.X(team, 97), y: b.y < H / 2 ? 9 : H - 9 };
          const dfd = this.nearest(this.on[other(team)].filter((p) => p.pos !== 'GK'), Q);
          const P = dfd ? { x: lerp(dfd.x, Q.x, 0.25), y: lerp(dfd.y, Q.y, 0.25) } : Q;
          const fl = this.kickTo(o, P.x, P.y, { v: 18, c: 0.4, kind: 'pass' });
          if (dfd) dfd.run = { x: P.x, y: P.y, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.3 };
          a.handlesOut = true;
          fl.onEnd = () => {
            this.lastTouch = other(team);
            const oy = clamp(b.y + (b.y < H / 2 ? -1 : 1) * (2 + rnd() * 5), 2, H - 2);
            this.kickTo(null, this.X(team, W + 1.6), oy, { v: 13, peak: 0.9, c: 0.3, kind: 'deflect', side: other(team) });
          };
          a.f = 'defl';
          return;
        }
        case 'defl': {
          if (!a.outAt) {
            // It stayed in play after all: carry on as a cross.
            if (!b.fl && b.owner) { a.kind = 'cross'; a.f = 'start'; a.handlesOut = false; this.deadBall = false; }
            return;
          }
          a.handlesOut = false;
          this.stats.corners++;
          this.say('Corner', b.x, b.y);
          const top = b.y < H / 2;
          a.flag = { x: this.X(team, W - 0.5), y: top ? 0.5 : H - 0.5 };
          const cands = this.on[team].filter((p) => p !== s && p.pos !== 'GK').sort((p, q) => dist(p, a.flag) - dist(q, a.flag)).slice(0, 5);
          a.taker = a.creator && cands.includes(a.creator) ? a.creator : cands.sort((p, q) => q.cro - p.cro)[0];
          a.taker.run = { x: a.flag.x + dir * 0.7, y: a.flag.y + (top ? -0.5 : 0.5), urg: 1, keep: true };
          this.kickTo(null, a.flag.x, a.flag.y, { v: 15, peak: 0.6, c: 0.2, kind: 'reset', stop: true });
          s.run = { x: this.X(team, 88), y: a.spot.y + (rnd() - 0.5) * 6, urg: 0.8, keep: true };
          const tall = this.on[team].filter((p) => p !== s && p !== a.taker && (p.pos === 'CB' || p.pos === 'ST')).slice(0, 3);
          tall.forEach((p, i) => { p.run = { x: this.X(team, 92 + rnd() * 4), y: H / 2 + (i - 1) * 5 + (rnd() - 0.5) * 2, urg: 0.85, until: this.T + 8 }; });
          a.f = 'setup'; a.tSetup = this.T;
          return;
        }
        case 'setup':
          if (!b.fl && (dist(a.taker, b) < 1.4 || (this.T - a.tSetup > 2.5 && dist(a.taker, b) < 3.5))) {
            this.gain(a.taker);
            this.deadBall = true;
            a.taker.run = null;
            a.taker.carry = { x: a.taker.x, y: a.taker.y, urg: 0 };
            a.taker.face = { x: -dir * 0.6, y: a.flag.y < H / 2 ? 0.8 : -0.8 };
            a.f = 'ready'; a.tset = this.T;
          }
          return;
        case 'ready': {
          const cd = dist(b, a.spot) / 18;
          if ((this.T - a.tset > 0.6 && rem <= cd + this.shotDur(a) + 0.05) || this.T - a.tset > 2.5) {
            this.deadBall = false;
            this.deliverCross(a, a.taker, 18, 3.2);
          }
          return;
        }
        case 'wait': if (!b.fl) this.ensureShooter(a); return;
        case 'carry':
          if (o !== s) { a.f = 'wait'; return; }
          s.carry = { x: a.spot.x, y: a.spot.y, urg: 1 };
          if (dist(s, a.spot) < 3 || rem <= this.shotDur(a) + 0.15) this.goShoot(a);
          return;
      }
    }
    shoot(a) {
      const b = this.ball, s = a.shooter, team = a.team, dir = this.dir(team);
      if (s && s.top0) { s.top = s.top0; s.top0 = null; }
      const gx = this.X(team, W);
      const kp = this.keeper(other(team));
      const v = a.header ? 17 : a.kind === 'lay' ? 30 : 27;
      let tx, ty, peak = a.header ? 0.5 : 0.3 + rnd() * 0.8, onEnd;
      a.shotTaken = true; a.phase = 'after';
      this.protect = null; this.claimOnly = null;
      if (a.header) b.h = 1.7;
      const o = a.outcome;
      const flightT = (x, y) => Math.hypot(x - b.x, y - b.y) / v;
      if (o === 'goal') {
        ty = H / 2 + (rnd() < 0.5 ? -1 : 1) * (1.2 + rnd() * 2.1); tx = gx + dir * 1.6;
        if (kp) kp.run = { x: gx - dir * 0.8, y: lerp(kp.y, ty, 0.55), urg: 1, until: this.T + flightT(tx, ty) + 0.6 };
        // Slow motion from the strike until just after it hits the net, so a goal can be seen at any speed.
        this.slowUntil = this.T + flightT(tx, ty) + 0.2;
        onEnd = () => {
          b.vx = b.vy = 0; this.deadBall = true;
          this.netBulge = { side: team, y: b.y, until: performance.now() + 900 };
          this.netted.add(a.i);
          if (this.goalDue && this.goalDue.i === a.i) this.goalDue = null;
          if (this.onGoal) this.onGoal(s, this.now, a.i);
          a.result = 'goal';
        };
      } else if (o === 'save') {
        ty = H / 2 + (rnd() - 0.5) * 5.5; tx = gx - dir * 0.9;
        const ft = flightT(tx, ty);
        if (kp) kp.run = { x: tx, y: ty, at: this.T + ft, urg: 1, until: this.T + ft + 0.4 };
        onEnd = () => {
          a.result = 'save';
          if (kp && rnd() < 0.6) { this.gain(kp); this.say('Saved', b.x, b.y); this.queue.unshift({ type: 'restart', kind: 'keeper', side: kp.side }); return; }
          this.say('Parried', b.x, b.y);
          const sy = b.y < H / 2 ? -1 : 1;
          this.lastTouch = other(team);
          this.kickTo(kp || null, gx - dir * (4 + rnd() * 7), clamp(b.y + sy * (6 + rnd() * 9), 1, H - 1), { v: 14, peak: 0.8, c: 0.4, kind: 'deflect', side: other(team) });
        };
      } else if (o === 'post') {
        ty = H / 2 + (rnd() < 0.5 ? -1 : 1) * GOAL_HALF; tx = gx;
        onEnd = () => {
          a.result = 'post';
          this.say('Off the post!', b.x, b.y);
          this.kickTo(null, gx - dir * (7 + rnd() * 8), clamp(b.y + (rnd() - 0.5) * 16, 3, H - 3), { v: 14, peak: 0.6, c: 0.4, kind: 'rebound', side: team });
        };
      } else if (o === 'block') {
        const ux = gx - b.x, uy = H / 2 - b.y, un = Math.hypot(ux, uy) || 1;
        const k = 3 + rnd() * 2.5;
        tx = b.x + (ux / un) * k; ty = b.y + (uy / un) * k;
        const blocker = this.nearest(this.on[other(team)].filter((p) => p.pos !== 'GK'), { x: tx, y: ty });
        if (blocker) blocker.run = { x: tx, y: ty, at: this.T + flightT(tx, ty), urg: 1, until: this.T + 1 };
        onEnd = () => {
          a.result = 'block';
          this.say('Blocked', b.x, b.y);
          this.lastTouch = other(team);
          const ang = Math.atan2(-uy, -ux) + (rnd() - 0.5) * 2.2, len = 6 + rnd() * 8;
          this.kickTo(blocker || null, clamp(b.x + Math.cos(ang) * len, -1, W + 1), clamp(b.y + Math.sin(ang) * len, 1, H - 1), { v: 13, peak: 0.8, c: 0.4, kind: 'deflect', side: other(team) });
        };
      } else {
        ty = H / 2 + (rnd() < 0.5 ? -1 : 1) * (GOAL_HALF + 0.8 + rnd() * 4.5); tx = gx + dir * 2.2; peak = 1 + rnd() * 2;
        onEnd = () => {
          a.result = 'miss';
          b.vx = dir * 2; b.vy = 0;
          this.deadBall = true;
          this.queue.unshift({ type: 'restart', kind: 'goalkick', side: other(team) });
        };
      }
      this.kickTo(s, tx, ty, { v, peak, c: 0.06, kind: 'shot', onEnd });
    }

    // ----- restarts -----
    startRestart(a) {
      const b = this.ball, side = a.side, dir = this.dir(side);
      const P = this.tm[side].P;
      this.deadBall = true;
      a.phase = 'fetch';
      const outs = this.on[side].filter((p) => p.pos !== 'GK');
      if (a.kind === 'keeper') {
        a.taker = b.owner && b.owner.side === side ? b.owner : this.keeper(side);
        a.spot = { x: b.x, y: b.y };
      } else if (a.kind === 'goalkick') {
        a.spot = { x: this.X(side, 5.5), y: H / 2 + (rnd() - 0.5) * 8 };
        a.taker = this.keeper(side) || this.nearest(outs, a.spot);
        this.stats.goalkicks++; this.say('Goal kick', a.spot.x, a.spot.y);
      } else if (a.kind === 'corner') {
        const top = b.y < H / 2;
        a.spot = { x: b.x < W / 2 ? 0.5 : W - 0.5, y: top ? 0.5 : H - 0.5 };
        a.taker = outs.sort((p, q) => dist(p, a.spot) - dist(q, a.spot)).slice(0, 4).sort((p, q) => q.cro - p.cro)[0];
        this.stats.corners++; this.say('Corner', a.spot.x, a.spot.y);
      } else if (a.kind === 'throw') {
        a.spot = { x: clamp(a.spot ? a.spot.x : b.x, 2, W - 2), y: b.y < H / 2 ? -0.4 : H + 0.4 };
        a.taker = this.nearest(outs, a.spot);
        this.stats.throws++; this.say('Throw-in', a.spot.x, a.spot.y);
      } else {
        a.spot = { x: clamp(a.spot ? a.spot.x : b.x, 2, W - 2), y: clamp(a.spot ? a.spot.y : b.y, 2, H - 2) };
        a.taker = this.nearest(outs, a.spot);
        this.stats.frees++;
      }
      if (!a.taker) { a.dur = 0; return; }
      const urgent = this.queue.some((q) => q.type === 'attack') || this.pendingGoals.length > 0 || (this.action && this.action.type === 'attack');
      a.setup = ({ goalkick: 1.2, throw: 0.7, corner: 1.4, free: 1.0, keeper: 0.9 }[a.kind] || 0.8) * (urgent ? 0.35 : 1) * (0.7 + P.tempo * 0.6);
      if (a.kind === 'keeper') { a.phase = 'set'; a.tset = this.T; a.taker.carry = { x: a.taker.x, y: a.taker.y, urg: 0 }; return; }
      if (b.owner && b.owner !== a.taker) { b.owner.carry = null; b.owner = null; }
      if (!b.owner && dist(b, a.spot) > 0.4) this.kickTo(null, a.spot.x, a.spot.y, { v: 12, peak: 0.4 + dist(b, a.spot) * 0.04, c: 0.2, kind: 'reset', stop: true });
      const behind = a.kind === 'throw' ? { x: a.spot.x, y: a.spot.y < 0 ? -0.9 : H + 0.9 } : { x: a.spot.x - dir * 0.8, y: a.spot.y };
      a.taker.run = { x: behind.x, y: behind.y, urg: 0.95, keep: true };
    }
    stepRestart(a) {
      const b = this.ball, side = a.side;
      if (!a.taker || a.taker.out) { this.deadBall = false; return true; }
      const t = a.taker;
      if (a.phase === 'fetch') {
        if (!b.fl && (dist(t, b) < 1.4 || (this.T - a.t0 > 6 && dist(t, b) < 3))) {
          t.run = null;
          this.gain(t);
          this.deadBall = true;
          t.carry = { x: t.x, y: t.y, urg: 0 };
          t.face = { x: (W / 2 - t.x) / W, y: (H / 2 - t.y) / H };
          a.phase = 'set'; a.tset = this.T;
        }
        return false;
      }
      if (this.T - a.tset < a.setup) return false;
      if (b.owner !== t) { this.deadBall = false; return true; }
      this.deadBall = false;
      t.face = null;
      const P = this.tm[side].P;
      const mates = this.on[side].filter((p) => p !== t);
      switch (a.kind) {
        case 'goalkick': case 'keeper': {
          if (rnd() < P.gkShort) {
            const m = this.bestOpen(t, mates.filter((p) => p.group === 'DEF' || p.pos === 'DM'), 40);
            if (m) { this.pass(t, m, { vmul: a.kind === 'keeper' ? 0.8 : 1 }); break; }
          }
          const fw = mates.filter((p) => p.group === 'FWD' || p.group === 'MID').sort((p, q) => (q.hea + q.str) - (p.hea + p.str));
          const m = fw[0];
          if (m) this.pass(t, m, { lofted: true });
          break;
        }
        case 'throw': {
          const m = this.bestOpen(t, mates.filter((p) => p.pos !== 'GK'), 22);
          if (m) { const fl = this.kickTo(t, m.x + m.vx * 0.3, m.y + m.vy * 0.3, { v: 11, peak: 0.9, c: 0.2, to: m, kind: 'pass' }); this.interceptCheck(fl); }
          break;
        }
        case 'corner': {
          const tx = this.X(other(side), 4 + rnd() * 8), ty = H / 2 + (rnd() - 0.5) * 12;
          const m = this.nearest(mates.filter((p) => p.pos !== 'GK'), { x: tx, y: ty });
          const fl = this.kickTo(t, tx, ty, { v: 18, peak: 3, c: 0.08, to: m, kind: 'cross' });
          this.stats.crosses++;
          this.contest(fl, true);
          break;
        }
        default: {
          const opt = this.options(t, { noDribble: true, noHold: true });
          if (opt) this.act(t, opt);
        }
      }
      return true;
    }
    bestOpen(from, list, maxD) {
      const foes = this.on[other(from.side)];
      let best = null, bs = -1e9;
      for (const m of list) {
        const d = dist(from, m);
        if (d < 5 || d > maxD) continue;
        let open = 12; for (const f of foes) open = Math.min(open, dist(f, m));
        const s = open + rnd() * 4 - d * 0.05;
        if (s > bs) { bs = s; best = m; }
      }
      return best;
    }

    // ---------- decisions on the ball ----------
    options(p, o = {}) {
      const T = this.tm[p.side], P = T.P, dir = this.dir(p.side);
      const foes = this.on[other(p.side)];
      const pd = this.D(p.side, p.x);
      let press = 99; for (const f of foes) press = Math.min(press, dist(f, p));
      const zoneD = o.zoneD != null ? o.zoneD : (this.want === p.side ? (this.zone / 100) * W : 55);
      const progW = (pd < zoneD ? 0.3 : 0.04) * (0.5 + P.risk);
      const noiseK = 4 + (95 - p.vis) * 0.12;
      const breaking = P.breakT && this.T - T.wonAt < P.breakT;
      let best = null;
      const consider = (x) => { if (!best || x.s > best.s) best = x; };
      for (const m of this.on[p.side]) {
        if (m === p) continue;
        let tx = m.x + m.vx * 0.4, ty = m.y + m.vy * 0.4, through = false;
        if (m.run && m.run.behind) { tx = m.run.x; ty = m.run.y; through = true; }
        tx = clamp(tx, 2, W - 2); ty = clamp(ty, 2, H - 2);
        const d = Math.hypot(tx - p.x, ty - p.y);
        if (d < 5) continue;
        const gain = this.D(p.side, tx) - pd;
        if (m.pos === 'GK' && !(press < 3 && gain < -10 && P.gkShort > 0.4)) continue;
        let open = 10; for (const f of foes) open = Math.min(open, Math.hypot(f.x - tx, f.y - ty));
        let lane = 8; for (const f of foes) lane = Math.min(lane, laneDist(f, p.x, p.y, tx, ty));
        const lofted = d > P.maxShort + 4 || (lane < 2 && d > 16);
        if (lofted && o.noLong) continue;
        if (lofted && d > 22 + p.lp * 0.45) continue;
        if (!lofted && d > P.maxShort + 8) continue;
        // Under the cosh (the other side is on top) passes get forced into riskier lanes.
        const care = this.want && this.want !== p.side ? 0.25 : 1;
        let s = gain * progW + open * 0.55 * care + (lofted ? -2.5 + P.long * 3 : Math.min(lane, 5) * 0.7 * (1.2 - P.risk) * care) - Math.abs(d - P.pref) * 0.12;
        if (through) s += 3 + P.through * 5;
        if (P.wide && Math.abs(ty - H / 2) > 22 && gain > -6) s += 3;
        if (P.long > 0.5 && lofted && m.group === 'FWD') s += 6 * P.long;
        if (P.style === 'tiki' && d < 16) s += 2;
        if (breaking) s += gain * 0.25;
        if (o.prefer === m) s += o.preferW || 8;
        if (o.avoid === m) s -= 20;
        s += (rnd() - 0.5) * noiseK;
        consider({ type: 'pass', m, tx, ty, d, lofted, through, s });
      }
      if (!o.noDribble) {
        let space = 12;
        for (const f of foes) if ((f.x - p.x) * dir > -1) space = Math.min(space, dist(f, p));
        consider({ type: 'dribble', s: P.drib * 7 + (p.dri - 70) * 0.15 + space * 0.45 - (press < 2.2 ? 3 : 0) - 2 + (pd < zoneD ? 1 : -2) + (breaking ? 3 : 0) + (rnd() - 0.5) * noiseK });
      }
      if (!o.noCross && pd > 74 && Math.abs(p.y - H / 2) > 12) {
        const inBox = this.on[p.side].filter((m) => m !== p && this.D(m.side, m.x) > 86 && Math.abs(m.y - H / 2) < 12);
        if (inBox.length) consider({ type: 'cross', m: inBox[Math.floor(rnd() * inBox.length)], s: P.cross * 12 + inBox.length - 3 + (p.cro - 65) * 0.1 + (rnd() - 0.5) * noiseK });
      }
      if (!o.noHold && press > 5) consider({ type: 'hold', s: (P.style === 'tiki' ? 2 : 0.5) + (rnd() - 0.5) * noiseK });
      return best;
    }
    act(p, opt) {
      const dir = this.dir(p.side);
      switch (opt.type) {
        case 'pass': this.pass(p, opt.m, opt); break;
        case 'cross': this.cross(p, opt.m); break;
        case 'dribble': {
          let ang = (rnd() - 0.5) * 0.9;
          const f = this.nearest(this.on[other(p.side)], p);
          if (f && dist(f, p) < 6) ang += p.y > f.y ? 0.5 : -0.5;
          const len = 5 + rnd() * 6;
          p.carry = { x: clamp(p.x + Math.cos(ang) * dir * len, 2, W - 2), y: clamp(p.y + Math.sin(ang) * len, 2, H - 2), urg: 0.9, until: this.T + len / 6 };
          p.decideAt = this.T + 0.4 + rnd() * 0.5;
          break;
        }
        default:
          p.carry = null;
          p.decideAt = this.T + 0.25 + rnd() * 0.35;
      }
    }
    pass(p, m, o = {}) {
      const b = this.ball;
      let tx = o.tx != null ? o.tx : m.x + m.vx * 0.4, ty = o.ty != null ? o.ty : m.y + m.vy * 0.4;
      const d0 = Math.hypot(tx - b.x, ty - b.y);
      const lofted = !!o.lofted || d0 > 34;
      const skill = lofted ? p.lp : p.pas;
      let press = 99; for (const f of this.on[other(p.side)]) press = Math.min(press, dist(f, p));
      // Good passers find feet; poor ones, rushed, miss.
      let err = d0 * (0.015 + (100 - skill) * 0.0016) * (press < 2.5 ? 1.6 : 1);
      if (rnd() < ((100 - skill) / 350) * (this.want === p.side ? 0.6 : 1.2)) err *= 3.5;
      if (this.protect === p.side || this.deadBall) err *= 0.3;
      const ea = rnd() * 6.283, e = err * Math.sqrt(rnd());
      tx = clamp(tx + Math.cos(ea) * e, -1, W + 1); ty = clamp(ty + Math.sin(ea) * e, -1, H + 1);
      const d = Math.hypot(tx - b.x, ty - b.y);
      const v = (lofted ? clamp(14 + d * 0.18, 16, 25) : clamp(11 + d * 0.45, 12, o.through ? 24 : 22)) * (o.vmul || 1);
      const fl = this.kickTo(p, tx, ty, { v, peak: lofted ? 1.4 + d * 0.085 : 0, c: lofted ? 0.12 : 0.5, to: m, kind: lofted ? 'long' : 'pass' });
      this.stats.passes[p.side]++; this.stats.passLen[p.side] += d;
      if (lofted) { this.stats.lofted[p.side]++; this.contest(fl, false); }
      else this.interceptCheck(fl);
      return fl;
    }
    cross(p, m) {
      const tx = clamp(m.x + this.dir(p.side) * 1.5 + (rnd() - 0.5) * 4, 1, W - 1), ty = clamp(m.y + (rnd() - 0.5) * 4, H / 2 - 10, H / 2 + 10);
      const fl = this.kickTo(p, tx, ty, { v: 19, peak: 2.4 + rnd() * 1.2, c: 0.1, to: m, kind: 'cross' });
      this.stats.crosses++;
      this.contest(fl, true);
    }
    kickTo(from, tx, ty, o) {
      const b = this.ball;
      if (!isFinite(tx) || !isFinite(ty) || !isFinite(b.x) || !isFinite(b.y)) {
        if (window.console) console.warn('pitch: bad kick', JSON.stringify({ tx, ty, bx: b.x, by: b.y, kind: o && o.kind, act: this.action && this.action.type, kindA: this.action && this.action.kind }), new Error().stack.split('\n').slice(1, 6).join(' <- '));
        if (!isFinite(b.x) || !isFinite(b.y)) { b.x = W / 2; b.y = H / 2; }
        if (!isFinite(tx) || !isFinite(ty)) { tx = W / 2; ty = H / 2; }
      }
      const d = Math.hypot(tx - b.x, ty - b.y);
      const dur = Math.max(0.12, d / o.v);
      if (b.owner) b.owner.carry = null;
      b.owner = null; b.vx = b.vy = 0;
      const fl = { x0: b.x, y0: b.y, h0: b.h, tx, ty, T0: this.T, dur, peak: o.peak || 0, c: o.c != null ? o.c : 0.4, to: o.to || null, kind: o.kind || 'pass', side: from ? from.side : o.side || null, from, onEnd: o.onEnd || null, stop: !!o.stop };
      b.fl = fl;
      if (from) { this.lastKicker = from; this.lastTouch = from.side; this.kickT = this.T; from.carry = null; from.decideAt = null; from.hold = false; from.face = null; }
      if (fl.to) fl.to.run = { x: tx, y: ty, at: this.T + dur, urg: 1, until: this.T + dur + 0.4, rcv: true };
      return fl;
    }
    // Pressed into a pass that a defender of side Ws reads and cuts out.
    riskyPass(o, Ws) {
      const foes = this.on[Ws].filter((f) => f.pos !== 'GK' && f.stun <= this.T);
      let best = null;
      for (const m of this.on[o.side]) {
        if (m === o || m.pos === 'GK') continue;
        const d = dist(o, m);
        if (d < 7 || d > 32) continue;
        for (const f of foes) {
          const dx = m.x - o.x, dy = m.y - o.y, t = ((f.x - o.x) * dx + (f.y - o.y) * dy) / (d * d);
          if (t < 0.25 || t > 0.85) continue;
          const px = o.x + t * dx, py = o.y + t * dy, e = Math.hypot(f.x - px, f.y - py);
          if (!best || e < best.e) best = { m, f, t, px, py, e };
        }
      }
      if (!best) { this.forceInt = Ws; const opt = this.options(o, { noDribble: true, noCross: true, noHold: true, noLong: true }); if (opt) this.act(o, opt); return; }
      const fl = this.kickTo(o, best.m.x, best.m.y, { v: clamp(11 + best.e, 12, 20), c: 0.45, to: best.m, kind: 'pass' });
      this.stats.passes[o.side]++;
      // He gets there: the ball is cut out where he meets its path.
      const tf = this.timeTo(best.f, { x: best.px, y: best.py }) - 0.15;
      fl.tx = best.px; fl.ty = best.py;
      fl.dur = Math.max(fl.dur * best.t, tf, 0.25);
      fl.to = best.f; fl.intercept = true;
      best.f.run = { x: best.px, y: best.py, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4, rcv: true };
    }
    // Can a defender read the pass and step into its path?
    interceptCheck(fl) {
      if (!fl.from || fl.kind === 'shot' || this.protect === fl.side) return;
      const Ws = other(fl.side);
      const force = this.forceInt === Ws;
      const base = force ? 1 : this.want === Ws ? 0.5 : 0.05;
      let best = null;
      for (const f of this.on[Ws]) {
        if (f.stun > this.T || f.pos === 'GK') continue;
        for (let k = 2; k <= 9; k++) {
          const u = k / 10;
          if (4 * fl.peak * u * (1 - u) > 1.8) continue;
          const s = u + fl.c * u * (1 - u);
          const px = lerp(fl.x0, fl.tx, s), py = lerp(fl.y0, fl.ty, s);
          const sp = Math.hypot(f.vx, f.vy);
          const tf = Math.max(0, Math.hypot(px - f.x, py - f.y) - 1.2) / f.top + Math.max(0, f.top - sp) / (2 * f.accel) + 0.12;
          if (tf < u * fl.dur) { if (!best || u < best.u) best = { f, u, px, py }; break; }
        }
      }
      if (!best || rnd() > base * (0.55 + best.f.itc / 200)) return;
      fl.tx = best.px; fl.ty = best.py; fl.dur *= best.u;
      fl.peak *= best.u; fl.to = best.f; fl.intercept = true;
      best.f.run = { x: best.px, y: best.py, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4, rcv: true };
    }
    // A high ball: who goes up for it, and the keeper for balls into his six-yard box.
    contest(fl, always) {
      const opp = this.on[other(fl.side)];
      let best = null, bt = 1e9;
      for (const f of opp) { if (f.pos === 'GK') continue; const t = Math.hypot(f.x - fl.tx, f.y - fl.ty) / f.top; if (t < bt) { bt = t; best = f; } }
      const kp = this.keeper(other(fl.side));
      if (fl.kind === 'cross' && kp && this.D(kp.side, fl.tx) < 8 && Math.abs(fl.ty - H / 2) < 9) {
        fl.kp = kp; kp.run = { x: fl.tx, y: fl.ty, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4 };
      }
      if (best && bt < fl.dur + 0.5 && best !== fl.to) {
        fl.dfd = best;
        best.run = { x: fl.tx, y: fl.ty, at: this.T + fl.dur, urg: 1, until: this.T + fl.dur + 0.4 };
      }
      if (fl.dfd || fl.kp || always) fl.onEnd = (f) => this.aerial(f);
    }
    aerial(fl) {
      const b = this.ball;
      const a = fl.to && !fl.to.out && dist(fl.to, b) < 2.6 ? fl.to : null;
      const d = fl.dfd && !fl.dfd.out && dist(fl.dfd, b) < 2.6 ? fl.dfd : null;
      if (fl.kp && !fl.kp.out && dist(fl.kp, b) < 2.8 && rnd() < 0.85) {
        this.gain(fl.kp); this.say('Claimed', b.x, b.y);
        this.queue.unshift({ type: 'restart', kind: 'keeper', side: fl.kp.side });
        if (this.action && this.action.type === 'play') this.action.end = true;
        return;
      }
      if (!a && !d) { this.looseFrom(fl); return; }
      this.stats.aerials++;
      let p = !d ? 1 : !a ? 0 : sig((a.hea + a.str - d.hea - d.str) / 14);
      if (this.want === fl.side) p = Math.min(1, p * 1.25 + 0.1); else p *= 0.55;
      if (this.claimOnly) p = this.claimOnly === fl.side ? 1 : 0;
      if (fl.kind === 'cross') p *= 0.5;   // nobody shoots from these: the defence usually wins them
      if (rnd() < p && a) {
        const ahead = this.on[a.side].filter((m) => m !== a && m.pos !== 'GK' && dist(m, a) < 16 && dist(m, a) > 4);
        const mate = ahead.sort((x, y) => this.D(y.side, y.x) - this.D(x.side, x.x))[0];
        if (mate && rnd() < (fl.kind === 'cross' ? 0.8 : 0.45)) {
          // Flick-on / knock-down.
          b.h = 1.7;
          this.kickTo(a, mate.x + mate.vx * 0.5, mate.y + mate.vy * 0.5, { v: 12, peak: 0.7, c: 0.3, to: mate, kind: 'pass' });
          this.say(fl.kind === 'cross' ? 'Knocked down' : 'Flick-on', b.x, b.y);
        } else this.gain(a);
        if (d) d.stun = this.T + 0.35;
      } else if (d) this.headClear(d, false);
      else this.looseFrom(fl);
    }
    headClear(d, toMate) {
      const b = this.ball, dir = this.dir(d.side);
      const len = toMate ? 28 + rnd() * 12 : 14 + rnd() * 14, ang = (rnd() - 0.5) * 1.4;
      const tx = clamp(d.x + Math.cos(ang) * dir * len, 2, W - 2), ty = clamp(d.y + Math.sin(ang) * len, 1, H - 1);
      const mate = this.nearest(this.on[d.side].filter((p) => p.pos !== 'GK'), { x: tx, y: ty }, d);
      const to = mate && (toMate || Math.hypot(mate.x - tx, mate.y - ty) < 7) ? mate : null;
      b.h = 1.7;
      this.kickTo(d, tx, ty, { v: 16, peak: 1.5 + len * 0.06, c: 0.15, to, kind: 'clear' });
      this.stats.clearances++;
      this.say('Cleared', d.x, d.y);
    }
    looseFrom(f) {
      const b = this.ball;
      const d = Math.hypot(f.tx - f.x0, f.ty - f.y0) || 1;
      const sp = (d / f.dur) * (f.peak > 1 ? 0.4 : 1 - f.c);
      b.vx = ((f.tx - f.x0) / d) * sp; b.vy = ((f.ty - f.y0) / d) * sp;
    }
    gain(p) {
      const b = this.ball, prev = this.poss;
      if (b.owner && b.owner !== p) b.owner.carry = null;
      b.owner = p; b.fl = null; b.vx = b.vy = 0;
      p.run = null; p.carry = null; p.hold = false;
      const P = this.tm[p.side].P;
      p.decideAt = this.T + 0.08 + (100 - p.ctl) / 400 + P.tempo * (0.5 + rnd()) * (p.pos === 'GK' ? 1.5 : 1);
      this.lastTouch = p.side;
      if (p.side !== prev) { this.tm[p.side].wonAt = this.T; this.tm[prev].lostAt = this.T; this.stats.turnovers++; }
      this.poss = p.side;
      this.claimOnly = null; this.forceInt = null;
      if (this.want) this.mis = p.side === this.want ? 0 : Math.max(this.mis, 1);
    }
    // Over a line: throw-in, goal kick or corner.
    ballOut() {
      const b = this.ball;
      this.deadBall = true;
      const a = this.action;
      if (a && a.handlesOut) { a.outAt = { x: b.x, y: b.y }; return; }
      const last = this.lastTouch || this.poss;
      let r;
      if (b.y < 0 || b.y > H) r = { type: 'restart', kind: 'throw', side: other(last), spot: { x: b.x, y: b.y } };
      else {
        const defSide = b.x < W / 2 ? 'h' : 'a';
        r = last === defSide ? { type: 'restart', kind: 'corner', side: other(defSide) } : { type: 'restart', kind: 'goalkick', side: defSide };
      }
      if (a && a.type === 'attack' && !a.shotTaken) { a.sub = r; r.t0 = this.T; this.start(r); return; }
      if (a && (a.type === 'play' || a.type === 'win')) a.end = true;
      this.queue.unshift(r);
    }

    // ---------- frame ----------
    loop(now) {
      if (this.dead) return;
      // Never leave an empty pitch: if a position ever goes bad, put everyone back on their spots.
      const b0 = this.ball;
      if (this.players.length && (!isFinite(b0.x) || !isFinite(b0.y) || this.players.some((p) => !isFinite(p.x) || !isFinite(p.y) || !isFinite(p.fx) || !isFinite(p.fy)))) {
        for (const p of this.players) { p.fx = this.dir(p.side); p.fy = 0; p.face = null; p.vx = p.vy = 0; }
        this.queue = []; this.action = null; this.deadBall = false;
        this.kickoffPositions(true);
        this.ball = { x: W / 2, y: H / 2, h: 0, vx: 0, vy: 0, owner: null, fl: null };
        if (window.console) console.warn('pitch: reset bad positions', JSON.stringify({ ball: [b0.x, b0.y, b0.h, b0.vx, b0.fl && b0.fl.kind], bad: this.players.filter((p) => !isFinite(p.x) || !isFinite(p.y)).map((p) => [p.pos, p.side, p.x, p.y, p.vx, p.run && [p.run.x, p.run.y, !!p.run.follow]]), act: this.lastActDbg }));
      }
      if (!this.players.length && this.key) this.key = null; // teams lost: rebuild on the next update
      const dtReal = Math.min(1, (now - this.prev) / 1000);
      const from = this.prev;
      this.prev = now;
      if (!this.paused && this.players.length) this.checkGoalDue(now);
      if (!this.paused && this.players.length && this.stepReset(now)) {
        // Walking back after a goal: nothing else moves until everyone is in place.
      } else if (!this.paused && this.players.length) {
        // Behind a goal on the scoreboard: play on a little faster until caught up.
        if (this.vfBase) {
          const target = 1 + clamp(this.catchUp() / 4, 0, 1.1);
          this.boost += (target - this.boost) * Math.min(1, dtReal * 2.5);
          this.vf = Math.min(this.vfBase * this.boost, Math.max(9, this.vfBase * 1.6));
          if (this.slowUntil && this.T < this.slowUntil) this.vf = Math.min(this.vf, this.pace.goal < 1000 ? SLOWMO_FAST : this.pace.quick ? SLOWMO_QUICK : SLOWMO_VF);
        }
        const gdt = dtReal * this.vf;
        const n = clamp(Math.ceil(gdt / STEP), 1, 60);
        for (let i = 1; i <= n; i++) {
          if (this.resetAnim) break; // a celebration just ended: the walk back takes over next frame
          this.now = from + (now - from) * (i / n);
          const dt = gdt / n;
          this.T += dt;
          this.prepare();
          for (let guard = 0; guard < 4; guard++) {
            if (!this.action) { this.action = this.nextAction(); this.start(this.action); }
            if (this.step(this.action, dt)) this.action = null; else break;
          }
          this.moveBall(dt);
          this.movePlayers(dt);
        }
      } else if (this.paused) {
        // Frozen: real-time deadlines slide along with the pause.
        const ms = dtReal * 1000;
        this.tickAt += ms;
        for (const it of [...this.pendingGoals, ...this.pendingShots, ...this.queue]) if (it.dl != null) it.dl += ms;
        if (this.action && this.action.dl != null) this.action.dl += ms;
        if (this.action && this.action.fallback) this.action.fallback += ms;
        if (this.resetAnim) this.resetAnim.t0 += ms;
        if (this.goalDue) this.goalDue.at += ms;
      }
      this.draw(now);
      if (!this.dead) this.raf = requestAnimationFrame(this.loop);
    }
    // Per-substep facts every player's decision uses.
    prepare() {
      const b = this.ball;
      this.bt = this.ballSide();
      for (const s of ['h', 'a']) {
        let d1 = 1e9, d2 = 1e9;
        for (const q of this.on[other(s)]) { const d = this.D(q.side, q.x); if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d; }
        this.offside[s] = Math.max(W / 2, W - (d2 === 1e9 ? 0 : d2), this.D(s, b.x));
      }
      const c = b.owner || (b.fl && b.fl.to && b.fl.kind !== 'shot' ? b.fl.to : null);
      this.carrier = c; this.pressers = []; this.support = []; this.mates = []; this.chasers = null;
      if (this.deadBall) return;
      if (c) {
        const D = other(c.side), T = this.tm[D], P = T.P;
        const cand = this.on[D].filter((p) => p.pos !== 'GK' && p.stun <= this.T);
        cand.sort((p, q) => dist(p, c) - dist(q, c));
        let n = this.T - T.lostAt < P.cpT ? P.cp : P.press;
        if (this.D(D, c.x) > P.pressD) n = 0;
        if (n === 0 && cand[0] && dist(cand[0], c) < 9) n = 1;
        if (T.short) n = Math.max(1, n - 1);
        const fp = this.forcePresser;
        if (fp && fp.side === D && !fp.out) { const i = cand.indexOf(fp); if (i > 0) { cand.splice(i, 1); cand.unshift(fp); } n = Math.max(n, 1); }
        this.pressers = cand.slice(0, n);
        const mates = this.on[c.side].filter((p) => p !== c && p.pos !== 'GK');
        mates.sort((p, q) => dist(p, c) - dist(q, c));
        this.mates = mates;
        this.support = mates.slice(0, this.tm[c.side].P.support);
      } else if (!b.fl || (!b.fl.to && b.fl.kind !== 'shot' && b.fl.kind !== 'reset')) {
        const k = 1.2;
        const sx = b.fl ? b.fl.tx : b.x + b.vx / k, sy = b.fl ? b.fl.ty : b.y + b.vy / k;
        this.chasePt = { x: clamp(sx, 0.5, W - 0.5), y: clamp(sy, 0.5, H - 0.5) };
        this.chasers = new Set();
        for (const s of ['h', 'a']) {
          const list = this.on[s].filter((p) => p.pos !== 'GK' || this.inBox(s, this.chasePt));
          list.sort((p, q) => dist(p, this.chasePt) - dist(q, this.chasePt));
          const n = !this.claimOnly || this.claimOnly === s ? 2 : 1;
          for (let i = 0; i < n && i < list.length; i++) this.chasers.add(list[i]);
        }
      }
    }
    moveBall(dt) {
      const b = this.ball;
      if (b.fl) {
        const f = b.fl;
        const u = (this.T - f.T0) / f.dur;
        if (u < 1) {
          const s = u + f.c * u * (1 - u);
          b.x = lerp(f.x0, f.tx, s); b.y = lerp(f.y0, f.ty, s);
          b.h = f.h0 * (1 - u) + 4 * f.peak * u * (1 - u);
          return;
        }
        b.x = f.tx; b.y = f.ty; b.h = 0; b.fl = null;
        if (f.onEnd) { f.onEnd(f); return; }
        if (f.stop) { b.vx = b.vy = 0; return; }
        const r = f.to;
        if (r && !r.out && dist(r, b) < 2.4) {
          this.gain(r);
          if (f.intercept) { this.stats.intercepts++; this.say('Intercepted', b.x, b.y); }
          return;
        }
        this.looseFrom(f);
        return;
      }
      if (b.owner) {
        const o = b.owner;
        if (o.out) { b.owner = null; return; }
        const sp = Math.hypot(o.vx, o.vy);
        const touch = sp > 2 ? 0.75 + Math.min(1.1, sp * 0.13) * (0.5 + 0.5 * Math.sin(this.T * 7 + o.phase)) : 0.75;
        const tx = o.x + o.fx * touch, ty = o.y + o.fy * touch;
        const dx = tx - b.x, dy = ty - b.y, dd = Math.hypot(dx, dy);
        const mx = (sp + 9) * dt;
        if (dd <= mx) { b.x = tx; b.y = ty; } else { b.x += (dx / dd) * mx; b.y += (dy / dd) * mx; }
        b.h = Math.max(0, b.h - 6 * dt);
        return;
      }
      // Loose: it rolls, slows, and goes to whoever gets there first.
      b.x += b.vx * dt; b.y += b.vy * dt;
      const outside = b.x < 0 || b.x > W || b.y < 0 || b.y > H;
      const k = Math.exp(-(outside ? 4 : 1.2) * dt);
      b.vx *= k; b.vy *= k;
      if (Math.hypot(b.vx, b.vy) < 0.15) b.vx = b.vy = 0;
      b.h = Math.max(0, b.h - 6 * dt);
      if (b.x < -3) { b.x = -3; b.vx = 0; } if (b.x > W + 3) { b.x = W + 3; b.vx = 0; }
      if (b.y < -2.5) { b.y = -2.5; b.vy = 0; } if (b.y > H + 2.5) { b.y = H + 2.5; b.vy = 0; }
      if (this.deadBall) return;
      if (outside) { this.ballOut(); return; }
      let best = null, bd = 1e9;
      // While one side must win it, the other only gets it when none of them is close.
      let block = false;
      if (this.claimOnly) for (const q of this.on[this.claimOnly]) if (dist(q, b) < 9) { block = true; break; }
      for (const p of this.players) {
        if (p.out || p.stun > this.T) continue;
        if (block && p.side !== this.claimOnly) continue;
        if (this.lastKicker === p && this.T - this.kickT < 0.35) continue;
        const r = p.pos === 'GK' && this.inBox(p.side, b) ? 1.8 : 1.15;
        const d = dist(p, b);
        if (d < r && d < bd) { bd = d; best = p; }
      }
      if (best) this.gain(best);
    }
    carrierTarget(p) {
      if (p.carry && (!p.carry.until || this.T < p.carry.until)) return p.carry;
      p.carry = null;
      const dir = this.dir(p.side);
      let x = p.x + dir * 1.5, y = p.y + (H / 2 - p.y) * 0.04;
      const f = this.nearest(this.on[other(p.side)], p);
      if (f) { const d = dist(f, p); if (d < 6 && d > 0) { x += ((p.x - f.x) / d) * 1.8; y += ((p.y - f.y) / d) * 1.8; } }
      return { x: clamp(x, 2, W - 2), y: clamp(y, 2, H - 2), urg: 0.35 };
    }
    keeperSpot(p) {
      const b = this.ball, inPoss = this.bt === p.side, bd = this.D(p.side, b.x), P = this.tm[p.side].P;
      if (inPoss) return { x: this.X(p.side, clamp(5 + bd * 0.14 + (P.def[1] - 40) * 0.15, 4, 22)), y: H / 2 + (b.y - H / 2) * 0.1, urg: 0.5 };
      // Narrow the angle; sweepers behind a high line come further out.
      const gx = this.X(p.side, 0);
      const r = clamp(1.2 + bd * 0.05 + (bd > 50 ? Math.max(0, P.def[1] - 38) * 0.3 : 0), 1.2, 11);
      const vx = b.x - gx, vy = b.y - H / 2, vd = Math.hypot(vx, vy) || 1;
      return { x: gx + (vx / vd) * r, y: clamp(H / 2 + (vy / vd) * r, H / 2 - 4.5, H / 2 + 4.5), urg: 0.8 };
    }
    // Where a player without a job of his own should be: his slot in the team shape.
    shape(p) {
      const b = this.ball, T = this.tm[p.side], P = T.P;
      const inPoss = this.bt === p.side;
      const bd = this.D(p.side, b.x);
      const rel = Math.max(0, p.d0 - T.backD0);
      const off = this.offside[p.side];
      const sideY = p.y0 - H / 2;
      const deeper = T.short * 5;              // down to ten: sit deeper
      let d, y, urg = 0;
      if (inPoss) {
        const L = clamp(bd - 30, P.poss[0] - deeper, P.poss[1] - deeper);
        d = L + rel * P.sP * 1.3;
        if (p.fb) d += P.fb * (Math.sign(b.y - H / 2) === Math.sign(sideY) ? 1 : 0.6);
        let wf = P.wP;
        if (P.wide && (p.wide || p.fb)) wf *= 1.15;
        y = H / 2 + sideY * wf + (b.y - H / 2) * 0.18;
        if (P.style === 'tiki' && p.group === 'MID') { d = lerp(d, bd, 0.18); y = lerp(y, b.y, 0.15); }
        if (P.style === 'long' && p.group === 'MID') d = lerp(d, off - 12, 0.35);
        if (p.group === 'FWD' || p.pos === 'AM') {
          const cap = off - 0.8;
          if (p.group === 'FWD') d = Math.max(d, cap - 6);
          d = Math.min(d, cap);
        }
        if (P.fwdStay && p.group === 'MID') d = Math.min(d, Math.max(bd - 4, 40));
        if (P.breakT && this.T - T.wonAt < P.breakT && (p.group === 'FWD' || p.wide)) { d = Math.min(off + 6, W - 8); urg = 1; }
      } else {
        let L = clamp(bd - 22, P.def[0] - deeper, P.def[1] - deeper);
        L = Math.min(L, Math.max(6, bd - 4));
        d = p.group === 'DEF' ? L + rel * 0.25 : L + rel * P.sD * 1.2;
        if (P.fwdStay && p.group === 'FWD' && p !== T.outlet) d = Math.min(d, L + 16);
        y = H / 2 + sideY * P.wD + (b.y - H / 2) * 0.42;
      }
      d = clamp(d, 3, W - 3);
      return { x: this.X(p.side, d) + Math.sin(this.T * 0.9 + p.phase) * 0.7, y: clamp(y + Math.cos(this.T * 0.7 + p.phase) * 0.7, 1.5, H - 1.5), urg };
    }
    role(p) {
      const b = this.ball;
      if (p.pos === 'GK') {
        if (this.chasers && this.chasers.has(p)) return { x: this.chasePt.x, y: this.chasePt.y, urg: 1 };
        return this.keeperSpot(p);
      }
      if (this.chasers && this.chasers.has(p)) return { x: this.chasePt.x, y: this.chasePt.y, urg: !this.claimOnly || this.claimOnly === p.side ? 1 : 0.85 };
      const c = this.carrier;
      const i = c ? this.pressers.indexOf(p) : -1;
      if (i >= 0) {
        if (i === 0) {
          // Close down: goal-side of the carrier, then step in.
          const gx = this.X(p.side, 0);
          const ax = c.x + c.vx * 0.25, ay = c.y + c.vy * 0.25;
          const ux = gx - ax, uy = H / 2 - ay, un = Math.hypot(ux, uy) || 1;
          const t = { x: ax + (ux / un) * 0.9, y: ay + (uy / un) * 0.9 };
          return { x: t.x, y: t.y, urg: dist(p, t) > 4 ? 1 : 0.8 };
        }
        // The rest cut off the nearest passing lanes.
        const m = this.mates[i - 1] || this.mates[0];
        if (m) return { x: lerp(c.x, m.x, 0.42), y: lerp(c.y, m.y, 0.42), urg: 0.95 };
      }
      const s = this.shape(p);
      const inPoss = this.bt === p.side;
      if (inPoss && c && c.side === p.side) {
        const k = this.support.indexOf(p);
        if (k >= 0) {
          // Offer an angle: triangles round the ball.
          const P = this.tm[p.side].P, dir = this.dir(p.side), sd = P.supDist;
          const slots = [[0.75, 0.66], [0.75, -0.66], [-0.45, 0.9], [-0.45, -0.9]];
          let bestS = null, bd = 1e9;
          for (const [fx, fy] of slots) {
            const pt = { x: clamp(c.x + dir * fx * sd, 2, W - 2), y: clamp(c.y + fy * sd, 2, H - 2) };
            const dd = dist(pt, s) + (k === 0 ? 0 : (fx < 0 ? 3 : 0));
            if (dd < bd) { bd = dd; bestS = pt; }
          }
          if (bestS) { s.x = lerp(s.x, bestS.x, 0.6); s.y = lerp(s.y, bestS.y, 0.6); }
        }
      } else if (!inPoss && (p.group === 'DEF' || p.pos === 'DM') && this.D(p.side, b.x) < 62) {
        // Mark the nearest runner in my zone, goal-side.
        let mk = null, md = 10;
        for (const q of this.on[other(p.side)]) { if (q.pos === 'GK') continue; const d = dist(q, s); if (d < md) { md = d; mk = q; } }
        if (mk) {
          const gx = this.X(p.side, 0), ux = gx - mk.x, uy = H / 2 - mk.y, un = Math.hypot(ux, uy) || 1;
          let mx = mk.x + (ux / un) * 1.8;
          const my = mk.y + (uy / un) * 1.8;
          if (p.group === 'DEF' && this.D(p.side, mx) > this.D(p.side, s.x)) mx = s.x;   // hold the line
          s.x = lerp(s.x, mx, 0.55); s.y = lerp(s.y, my, 0.55);
        }
      }
      if (!s.urg) { const dd = dist(p, s); s.urg = dd > 14 ? 0.85 : dd > 6 ? 0.65 : 0.45; }
      return s;
    }
    movePlayers(dt) {
      const b = this.ball, ps = this.players;
      for (const p of ps) {
        if (p.out && !p.leaving) continue;
        let tgt, urg, at = null;
        const r0 = p.run;
        if (r0 && ((r0.until && this.T > r0.until) || (r0.follow && r0.follow.out) || (r0.chase && r0.chase.out))) p.run = null;
        if (p.stun > this.T) { tgt = p; urg = 0; }
        else if (p.run) {
          const r = p.run;
          if (r.target === 'ball') tgt = { x: b.x + b.vx * 0.3, y: b.y + b.vy * 0.3 };
          else if (r.chase) tgt = { x: r.chase.x + r.chase.vx * 0.25, y: r.chase.y + r.chase.vy * 0.25 };
          else if (r.follow) tgt = { x: r.follow.x + Math.cos(p.phase) * 2.4, y: r.follow.y + Math.sin(p.phase) * 2.4 };
          else tgt = r;
          urg = r.urg || 0.9; at = r.at || null;
          if (!r.keep && !r.until && !r.follow && !r.target && !r.chase && Math.hypot(tgt.x - p.x, tgt.y - p.y) < 0.5) p.run = null;
        } else if (b.owner === p) { tgt = this.carrierTarget(p); urg = tgt.urg; }
        else { tgt = this.role(p); urg = tgt.urg; }
        const top = p.top * (b.owner === p ? 0.8 + p.dri / 700 : 1);
        const dx = tgt.x - p.x, dy = tgt.y - p.y, dd = Math.hypot(dx, dy);
        let want;
        if (at != null && at > this.T + 0.05) want = Math.min(top, dd / (at - this.T));
        else if (at != null) want = Math.min(top, dd * 4);
        else want = Math.min(top * urg, Math.sqrt(2 * p.accel * 0.8 * dd));
        const vx = dd > 1e-3 ? (dx / dd) * want : 0, vy = dd > 1e-3 ? (dy / dd) * want : 0;
        let ax = vx - p.vx, ay = vy - p.vy;
        const am = Math.hypot(ax, ay), lim = p.accel * dt;
        if (am > lim) { ax *= lim / am; ay *= lim / am; }
        p.vx += ax; p.vy += ay;
        p.x += p.vx * dt; p.y += p.vy * dt;
        const sp = Math.hypot(p.vx, p.vy);
        let fx, fy;
        if (p.face) { fx = p.face.x; fy = p.face.y; }
        else if (sp > 0.8) { fx = p.vx / sp; fy = p.vy / sp; }
        else if (b.owner === p) { fx = this.dir(p.side); fy = (H / 2 - p.y) * 0.02; }
        else { const bx = b.x - p.x, by = b.y - p.y, bn = Math.hypot(bx, by) || 1; fx = bx / bn; fy = by / bn; }
        const k = Math.min(1, dt * 8);
        p.fx = lerp(p.fx, fx, k); p.fy = lerp(p.fy, fy, k);
        const fn = Math.hypot(p.fx, p.fy) || 1; p.fx /= fn; p.fy /= fn;
        // A bad facing would carry the ball off with it: face up the pitch instead.
        if (!isFinite(p.fx) || !isFinite(p.fy)) { p.fx = this.dir(p.side); p.fy = 0; p.face = null; }
        if (p.leaving && (p.y < -2 || p.y > H + 2)) p.leaving = false;
      }
      // Personal space, nudged a little each substep so nothing jumps.
      for (let i = 0; i < ps.length; i++) {
        const a = ps[i];
        if (a.out) continue;
        for (let j = i + 1; j < ps.length; j++) {
          const c = ps[j];
          if (c.out) continue;
          const dx = c.x - a.x, dy = c.y - a.y;
          if (Math.abs(dx) > 1.7 || Math.abs(dy) > 1.7) continue;
          const d = Math.hypot(dx, dy), min = a.side === c.side ? 1.7 : 1.1;
          if (d > 0 && d < min) {
            const push = Math.min(0.05, (min - d) * 0.3), ux = dx / d, uy = dy / d;
            if (b.owner !== a) { a.x -= ux * push; a.y -= uy * push; }
            if (b.owner !== c) { c.x += ux * push; c.y += uy * push; }
          }
        }
      }
      for (const p of ps) { p.x = clamp(p.x, -2, W + 2); p.y = clamp(p.y, -3, H + 3); }
    }

    // ---------- drawing ----------
    draw(t) {
      const { ctx, c } = this;
      const s = c.width / (W + 2 * M);
      ctx.setTransform(s, 0, 0, s, M * s, M * s);
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#174D35';
      ctx.fillRect(-M, -M, W + 2 * M, H + 2 * M);
      for (let i = 0; i < 14; i++) {
        ctx.fillStyle = i % 2 ? '#1C5A3E' : '#206445';
        ctx.fillRect((i * W) / 14, 0, W / 14 + 0.05, H);
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.7)';
      ctx.lineWidth = 0.3;
      ctx.strokeRect(0, 0, W, H);
      ctx.beginPath(); ctx.moveTo(W / 2, 0); ctx.lineTo(W / 2, H); ctx.stroke();
      ctx.beginPath(); ctx.arc(W / 2, H / 2, 9.15, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.beginPath(); ctx.arc(W / 2, H / 2, 0.35, 0, Math.PI * 2); ctx.fill();
      for (const side of [0, 1]) {
        const x0 = side ? W : 0, dir = side ? -1 : 1;
        ctx.strokeRect(Math.min(x0, x0 + dir * 16.5), H / 2 - 20.16, 16.5, 40.32);
        ctx.strokeRect(Math.min(x0, x0 + dir * 5.5), H / 2 - 9.16, 5.5, 18.32);
        ctx.beginPath(); ctx.arc(x0 + dir * 11, H / 2, 0.3, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(x0 + dir * 11, H / 2, 9.15, side ? Math.PI - 0.93 : -0.93, side ? Math.PI + 0.93 : 0.93); ctx.stroke();
        for (const cy of [0, H]) { ctx.beginPath(); ctx.arc(x0, cy, 1, cy ? (side ? Math.PI : 1.5 * Math.PI) : (side ? 0.5 * Math.PI : 0), cy ? (side ? 1.5 * Math.PI : 2 * Math.PI) : (side ? Math.PI : 0.5 * Math.PI)); ctx.stroke(); }
        this.drawGoal(side ? 'right' : 'left', t);
      }
      // Where something is on screen: turned round in the second half.
      const at = (o) => (this.flip ? { x: W - o.x, y: H - o.y } : { x: o.x, y: o.y });
      // Shot trail.
      const b = { ...this.ball, ...at(this.ball) };
      if (b.fl && b.fl.kind === 'shot') {
        const from = at({ x: b.fl.x0, y: b.fl.y0 });
        ctx.strokeStyle = 'rgba(255,255,255,0.22)'; ctx.lineWidth = 0.35;
        ctx.beginPath(); ctx.moveTo(lerp(from.x, b.x, 0.4), lerp(from.y, b.y, 0.4)); ctx.lineTo(b.x, b.y - b.h * 0.55); ctx.stroke();
      }
      // Tackle puffs.
      this.fx = this.fx.filter((e) => e.until > t);
      for (const e of this.fx) {
        const k = 1 - (e.until - t) / 350;
        ctx.strokeStyle = `rgba(255,255,255,${(0.6 * (1 - k)).toFixed(2)})`; ctx.lineWidth = 0.2;
        const q = at(e);
        ctx.beginPath(); ctx.arc(q.x, q.y, 0.6 + k * 2, 0, Math.PI * 2); ctx.stroke();
      }
      // Players: shadow, body, number.
      const big = s > 5;
      for (const p of this.players) {
        if (p.out && !p.leaving) continue;
        const q = at(p);
        ctx.globalAlpha = p.leaving ? 0.55 : 1;
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        ctx.beginPath(); ctx.ellipse(q.x + 0.35, q.y + 0.45, 1.35, 1.05, 0, 0, Math.PI * 2); ctx.fill();
        const r = 1.3;
        ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
        const gk = p.pos === 'GK';
        if (p.hollow) { ctx.fillStyle = '#F2F6F0'; ctx.fill(); ctx.lineWidth = 0.6; ctx.strokeStyle = p.color; ctx.stroke(); }
        else { ctx.fillStyle = p.color; ctx.fill(); ctx.lineWidth = gk ? 0.55 : 0.3; ctx.strokeStyle = gk ? '#F5C518' : 'rgba(12,42,32,0.9)'; ctx.stroke(); }
        if (big) {
          const ink = p.hollow ? '#0C2A20' : (luminance(p.color) > 0.55 ? '#0C2A20' : '#F2F6F0');
          ctx.fillStyle = ink;
          ctx.font = '800 1.45px Archivo, sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(String(p.num), q.x, q.y + 0.08);
        }
      }
      ctx.globalAlpha = 1;
      const now = performance.now();
      this.cards = this.cards.filter((cd) => cd.until > now);
      for (const cd of this.cards) {
        ctx.fillStyle = cd.red ? '#E5483B' : '#F5C518';
        const q = at(cd.p);
        ctx.fillRect(q.x + 0.9, q.y - 3.6, 1.2, 1.7);
      }
      // Ball: shadow on the grass, ball lifted by its height.
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.ellipse(b.x + 0.25 + b.h * 0.25, b.y + 0.35 + b.h * 0.15, 0.6, 0.42, 0, 0, Math.PI * 2); ctx.fill();
      const br = 0.62 + b.h * 0.07;
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath(); ctx.arc(b.x, b.y - b.h * 0.55, br, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = 0.12; ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.stroke();
      // Name of whoever has it (or the scorer while celebrating).
      const who = (this.action && this.action.type === 'celebrate' && this.action.scorer) || b.owner || (b.fl && b.fl.from && this.lastKicker);
      if (who && who.name && !who.out) {
        const q = at(who);
        const label = who.name.split(' ').slice(-1)[0];
        ctx.font = '700 2.2px Archivo, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        const w = ctx.measureText(label).width + 1.4;
        ctx.fillStyle = 'rgba(12,42,32,0.8)';
        ctx.fillRect(q.x - w / 2, q.y - 5.3, w, 2.9);
        ctx.fillStyle = '#EEF3EC';
        ctx.fillText(label, q.x, q.y - 3.2);
      }
      // What just happened, briefly, under the action.
      const cap = this.cap;
      if (cap && cap.until > now) {
        const a = clamp((cap.until - now) / 300, 0, 1);
        ctx.globalAlpha = a;
        ctx.font = '700 1.9px Archivo, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        const q = at(cap);
        const cx = clamp(q.x, 6, W - 6), cy = clamp(q.y + 5.2, 3, H - 0.8);
        const w = ctx.measureText(cap.text).width + 1.2;
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.fillRect(cx - w / 2, cy - 1.9, w, 2.5);
        ctx.fillStyle = '#0C2A20';
        ctx.fillText(cap.text, cx, cy);
        ctx.globalAlpha = 1;
      }
    }
    drawGoal(where, t) {
      const ctx = this.ctx;
      const x0 = where === 'right' ? W : 0, dir = where === 'right' ? 1 : -1;
      const depth = 2.2;
      const n0 = this.netBulge && this.netBulge.until > t && (((this.netBulge.side === 'h') !== this.flip) === (where === 'right')) ? this.netBulge : null;
      const nb = n0 && { until: n0.until, y: this.flip ? H - n0.y : n0.y };
      const bulge = nb ? Math.sin(clamp((nb.until - t) / 900, 0, 1) * Math.PI) * 1.2 : 0;
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.fillRect(Math.min(x0, x0 + dir * depth), H / 2 - GOAL_HALF, depth, GOAL_HALF * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 0.08;
      for (let yy = -GOAL_HALF; yy <= GOAL_HALF + 0.01; yy += 0.9) {
        ctx.beginPath(); ctx.moveTo(x0, H / 2 + yy); ctx.lineTo(x0 + dir * (depth + (nb ? bulge * Math.exp(-Math.pow((H / 2 + yy - nb.y) / 2.2, 2)) : 0)), H / 2 + yy); ctx.stroke();
      }
      for (let xx = 0.55; xx < depth; xx += 0.55) {
        ctx.beginPath(); ctx.moveTo(x0 + dir * xx, H / 2 - GOAL_HALF); ctx.lineTo(x0 + dir * xx, H / 2 + GOAL_HALF); ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 0.18;
      ctx.beginPath();
      ctx.moveTo(x0, H / 2 - GOAL_HALF);
      ctx.lineTo(x0 + dir * depth, H / 2 - GOAL_HALF);
      if (nb) ctx.quadraticCurveTo(x0 + dir * (depth + bulge * 2), nb.y, x0 + dir * depth, H / 2 + GOAL_HALF);
      else ctx.lineTo(x0 + dir * depth, H / 2 + GOAL_HALF);
      ctx.lineTo(x0, H / 2 + GOAL_HALF);
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath(); ctx.arc(x0, H / 2 - GOAL_HALF, 0.28, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(x0, H / 2 + GOAL_HALF, 0.28, 0, Math.PI * 2); ctx.fill();
    }
  }
  window.PitchView = PitchView;
})();
