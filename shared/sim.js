// Match engine. Deterministic for a given seed.
//
// A match is not decided by comparing two overall ratings. Every minute is a set of moments, and
// each moment uses the skills that matter for it:
//   possession  – short passing, ball control, vision and composure against the other side's pressing
//   build-up    – the side's attacking movement, dribbling and vision against positioning and tackling
//   the chance  – a route picked by the tactic and the players available (through ball, cross,
//                 dribble, counter, long ball, set piece, long shot), settled by a duel between the
//                 creator and a specific defender (vision v interceptions, crossing v aerial, …)
//   the shot    – the shooter's skill for that kind of chance (finishing, heading, long shots,
//                 composure, weak foot) against the keeper's (one on ones, aerial control, reflexes…)
// Position fit, fatigue (stamina), red cards, form on the day, formation and tactics all feed in,
// and randomness keeps the result uncertain.
(function (root) {
  const R = typeof module !== 'undefined' && module.exports ? require('./rules') : root.BIDXI_RULES;
  const { FORMATIONS, MENTALITIES, STYLES, positionFit, detailed } = R;

  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function pickWeighted(rand, items, weightFn) {
    let total = 0;
    const w = items.map((it) => { const v = Math.max(0, weightFn(it)); total += v; return v; });
    if (!items.length) return null;
    if (total <= 0) return items[Math.floor(rand() * items.length)];
    let r = rand() * total;
    for (let i = 0; i < items.length; i++) { r -= w[i]; if (r <= 0) return items[i]; }
    return items[items.length - 1];
  }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // Balance knobs.
  // Tuned so even sides average ~2.7 goals, an 87 v 71 mismatch wins ~84%, and a side playing
  // everyone out of position (outfielder in goal) concedes about six.
  const K = { ease: 0.05, easeBig: 0.16, push: 0.07, pushBig: 0.12, stretch: 2.45, pivot: 60, red: 0.0002, poss: 2, rmin: 0.62, rmax: 1.475, chance: 0.405, chanceExp: 1.5, card: 0.35, finExp: 0.7, gkExp: 0.9, form: 0.04, duel: 11.5, gkFloor: 40, beat: 0.035, weak: 0.03, counterBoost: 1.2, decided: 2, leadDamp: 0.4, trailBoost: 1.5, xgExp: 0.2 };
  if (typeof process !== 'undefined' && process.env) for (const k of Object.keys(K)) if (process.env['K_' + k]) K[k] = +process.env['K_' + k]; // for tuning runs

  const ATT_W = { ST: 3, LW: 2.2, RW: 2.2, AM: 2, LM: 1.3, RM: 1.3, CM: 1, DM: 0.35, LB: 0.4, RB: 0.4, CB: 0.15, GK: 0 };
  const MID_W = { CM: 3, DM: 2.5, AM: 2.5, LM: 1.5, RM: 1.5, LW: 1, RW: 1, ST: 0.6, LB: 0.8, RB: 0.8, CB: 0.6, GK: 0.2 };
  const DEF_W = { CB: 3, LB: 2, RB: 2, DM: 2, CM: 1, LM: 0.6, RM: 0.6, AM: 0.35, LW: 0.2, RW: 0.2, ST: 0.15, GK: 0 };
  const SCORE_W = { ST: 6, LW: 3.2, RW: 3.2, AM: 2.6, LM: 1.6, RM: 1.6, CM: 1.2, DM: 0.45, LB: 0.35, RB: 0.35, CB: 0.5, GK: 0.01 };
  const WIDE = ['LB', 'RB', 'LM', 'RM', 'LW', 'RW'];
  // How much each position counts as a body in each zone. Formations differ by where their bodies
  // are, so these decide midfield control, attack v defence numbers and the battle on the flanks.
  const ZONE = {
    mid: { DM: 1, CM: 1, AM: 0.8, LM: 0.7, RM: 0.7, LW: 0.3, RW: 0.3, ST: 0.15, LB: 0.25, RB: 0.25, CB: 0.05 },
    front: { ST: 1, LW: 0.85, RW: 0.85, AM: 0.6, LM: 0.6, RM: 0.6, CM: 0.15, LB: 0.1, RB: 0.1 },
    back: { CB: 1, LB: 0.85, RB: 0.85, DM: 0.6, CM: 0.15, LM: 0.2, RM: 0.2 },
    wideAtt: { LW: 1, RW: 1, LM: 0.9, RM: 0.9, LB: 0.55, RB: 0.55 },
    wideDef: { LB: 1, RB: 1, LM: 0.6, RM: 0.6, LW: 0.2, RW: 0.2, CB: 0.15 },
    cenAtt: { ST: 1, AM: 1, CM: 0.4, LW: 0.25, RW: 0.25 },
    cenDef: { CB: 1, DM: 0.9, CM: 0.35 },
  };
  // In a back five the full-backs are wing-backs: they cover the whole flank. Zone values for them.
  const WB = { mid: 0.5, front: 0.3, back: 0.6, wideAtt: 0.9, wideDef: 0.9, cenAtt: 0, cenDef: 0 };
  for (const k in ZONE) ZONE[k].WB = WB[k];
  const Z = { mid: 0.45, front: 0.6, wide: 0.6, centre: 0.45 }; // exponents on the zone ratios
  const FWD = ['ST', 'LW', 'RW', 'AM', 'LM', 'RM'];

  // Which routes to goal each style looks for, before the squad's abilities reweight them.
  const ROUTES = {
    tiki: { through: 0.42, dribble: 0.22, cross: 0.08, longshot: 0.12, setpiece: 0.08, counter: 0.03, direct: 0.05 },
    gegen: { through: 0.28, dribble: 0.16, cross: 0.12, longshot: 0.12, setpiece: 0.08, counter: 0.18, direct: 0.06 },
    counter: { through: 0.18, dribble: 0.14, cross: 0.08, longshot: 0.08, setpiece: 0.08, counter: 0.4, direct: 0.04 },
    wing: { through: 0.1, dribble: 0.2, cross: 0.46, longshot: 0.06, setpiece: 0.1, counter: 0.04, direct: 0.04 },
    long: { through: 0.06, dribble: 0.06, cross: 0.14, longshot: 0.14, setpiece: 0.18, counter: 0.06, direct: 0.36 },
    bus: { through: 0.08, dribble: 0.08, cross: 0.1, longshot: 0.16, setpiece: 0.24, counter: 0.28, direct: 0.06 },
  };

  // How each kind of chance is created, stopped, finished and saved. Values are 0-99 skills.
  const CHANCE = {
    through: {
      creator: { w: (m) => ({ AM: 3, CM: 2.4, DM: 1, LW: 1.4, RW: 1.4, LM: 1.2, RM: 1.2, ST: 0.9 }[m.pos] || 0.3), v: (a) => a.vision * 0.55 + a.shortPass * 0.3 + a.creativity * 0.15 },
      stopper: { w: (m) => DEF_W[m.pos] || 0, v: (a) => a.interceptions * 0.5 + a.positioning * 0.5 },
      shooter: (a, m) => SCORE_W[m.pos] * Math.pow(a.offBall / 70, 2) * Math.pow(a.finishing / 70, 1.5),
      finish: (a) => a.finishing * 0.6 + a.composure * 0.4, keeper: (g) => g.oneOnOne * 0.6 + g.reflexes * 0.4,
      xg: [0.1, 0.42], foot: true,
    },
    counter: {
      creator: { w: (m) => ({ CM: 2, AM: 2, DM: 1.2, LM: 1.5, RM: 1.5, LW: 1.5, RW: 1.5, ST: 1 }[m.pos] || 0.4), v: (a) => a.vision * 0.4 + a.longPass * 0.3 + a.acceleration * 0.3 },
      stopper: { w: (m) => ({ CB: 3, LB: 2, RB: 2, DM: 1.5 }[m.pos] || 0.3), v: (a) => a.sprint * 0.55 + a.positioning * 0.45 },
      shooter: (a, m) => (FWD.includes(m.pos) ? SCORE_W[m.pos] : 0.2) * Math.pow(a.sprint / 70, 2.2) * Math.pow(a.finishing / 70, 1.2),
      finish: (a) => a.finishing * 0.55 + a.composure * 0.45, keeper: (g) => g.oneOnOne * 0.55 + g.sweeping * 0.2 + g.reflexes * 0.25,
      xg: [0.12, 0.45], foot: true,
    },
    dribble: {
      creator: { w: (m) => ({ LW: 3, RW: 3, AM: 2.2, ST: 2, LM: 2, RM: 2, CM: 0.8, LB: 0.6, RB: 0.6 }[m.pos] || 0.2), v: (a) => a.dribbling * 0.55 + a.agility * 0.25 + a.acceleration * 0.2 },
      stopper: { w: (m) => DEF_W[m.pos] || 0, v: (a) => a.tackling * 0.55 + a.agility * 0.2 + a.positioning * 0.25 },
      shooter: null, // the dribbler shoots
      finish: (a) => a.finishing * 0.5 + a.composure * 0.3 + a.dribbling * 0.2, keeper: (g) => g.oneOnOne * 0.5 + g.reflexes * 0.5,
      xg: [0.07, 0.34], foot: true,
    },
    cross: {
      creator: { w: (m) => ({ LB: 2, RB: 2, LM: 2.6, RM: 2.6, LW: 2.4, RW: 2.4, AM: 0.6, CM: 0.4 }[m.pos] || 0.05), v: (a) => a.crossing * 0.75 + a.vision * 0.25 },
      stopper: { w: (m) => ({ CB: 3, LB: 1.2, RB: 1.2, DM: 1 }[m.pos] || 0.2), v: (a) => a.aerial * 0.55 + a.jumping * 0.2 + a.positioning * 0.25 },
      shooter: (a, m) => ({ ST: 5, LW: 1.5, RW: 1.5, AM: 1.4, CM: 1, LM: 1.1, RM: 1.1, CB: 0.8 }[m.pos] || 0.2) * Math.pow(a.heading / 70, 2.2) * Math.pow(a.jumping / 70, 1.2),
      finish: (a) => a.heading * 0.6 + a.jumping * 0.25 + a.strength * 0.15, keeper: (g) => g.gkAerial * 0.45 + g.reflexes * 0.55,
      xg: [0.06, 0.33], claim: true,
    },
    setpiece: {
      creator: { w: (m) => ({ CM: 2, AM: 2, LM: 1.5, RM: 1.5, LW: 1.5, RW: 1.5, LB: 1, RB: 1 }[m.pos] || 0.2), v: (a) => a.crossing * 0.7 + a.vision * 0.3 },
      stopper: { w: (m) => ({ CB: 3, DM: 1.2, ST: 0.8 }[m.pos] || 0.4), v: (a) => a.aerial * 0.6 + a.jumping * 0.25 + a.strength * 0.15 },
      shooter: (a, m) => ({ CB: 3.5, ST: 3.2, DM: 1, CM: 0.9 }[m.pos] || 0.4) * Math.pow(a.heading / 70, 2.4) * Math.pow(a.jumping / 70, 1.4),
      finish: (a) => a.heading * 0.55 + a.jumping * 0.3 + a.strength * 0.15, keeper: (g) => g.gkAerial * 0.5 + g.reflexes * 0.5,
      xg: [0.04, 0.24], claim: true,
    },
    direct: {
      creator: { w: (m) => ({ CB: 2, DM: 1.6, CM: 1.4, LB: 1, RB: 1, GK: 1 }[m.pos] || 0.3), v: (a) => a.longPass * 0.8 + a.vision * 0.2 },
      stopper: { w: (m) => ({ CB: 3, DM: 0.8 }[m.pos] || 0.2), v: (a) => a.aerial * 0.5 + a.strength * 0.3 + a.positioning * 0.2 },
      shooter: (a, m) => ({ ST: 6, LW: 1, RW: 1, AM: 1.2 }[m.pos] || 0.2) * Math.pow((a.strength + a.heading) / 140, 2.4),
      finish: (a) => a.finishing * 0.4 + a.heading * 0.3 + a.strength * 0.3, keeper: (g) => g.reflexes * 0.5 + g.sweeping * 0.2 + g.gkAerial * 0.3,
      xg: [0.08, 0.34], target: true,
    },
    longshot: {
      creator: null, // the shooter makes their own chance
      stopper: { w: (m) => ({ DM: 3, CM: 2, CB: 1 }[m.pos] || 0.4), v: (a) => a.pressing * 0.6 + a.acceleration * 0.4 },
      shooter: (a, m) => ({ CM: 2.5, AM: 2.5, DM: 1.2, LW: 1.6, RW: 1.6, LM: 1.4, RM: 1.4, ST: 1.4 }[m.pos] || 0.3) * Math.pow(a.longShots / 70, 3),
      finish: (a) => a.longShots, keeper: (g) => g.shotStopping * 0.5 + g.gkPositioning * 0.5,
      xg: [0.02, 0.1], foot: true,
    },
  };

  const T = {
    goal: {
      through: ['{a} slides it through and {p} slots it past {k}. {s}', '{a} picks the lock, {p} finishes coolly. {s}', 'Clever ball from {a}, {p} makes no mistake. {s}'],
      counter: ['Lightning break! {a} releases {p}, who finishes. {s}', '{p} races clear on the counter and scores. {s}'],
      dribble: ['{p} skips past {d} and finishes. {s}', 'Mazy run from {p}, past {d}, and in! {s}'],
      cross: ['{a} whips in a cross and {p} heads it home. {s}', 'Pinpoint delivery from {a}, {p} powers the header in. {s}'],
      setpiece: ['Corner from {a}, {p} rises highest and scores. {s}', '{p} attacks the set piece and nods it in. {s}'],
      direct: ['Long ball from {a}, {p} bullies {d} and fires in. {s}', '{p} wins the battle with {d} and finishes. {s}'],
      longshot: ['{p} lets fly from 25 yards. What a strike! {s}', 'Thunderbolt from distance by {p}! {s}'],
    },
    assist: ['Set up by {a}.', 'Good work from {a}.'],
    saved: {
      through: ['{k} stands tall to deny {p} one on one.'], counter: ['{k} races out and smothers at the feet of {p}.'],
      dribble: ['{p} beats {d} but {k} saves.'], cross: ["{k} claws away {p}'s header."], setpiece: ["{k} keeps out {p}'s header."],
      direct: ['{p} holds off {d}, but {k} saves.'], longshot: ["{k} tips {p}'s long-range effort over."],
    },
    miss: {
      through: ['{p} drags it wide one on one.', '{p} should have scored there.'], counter: ['{p} is clean through but fires wide.'],
      dribble: ['{p} beats {d} but shoots wide.'], cross: ['{p} heads over from the cross.'], setpiece: ['{p} glances the header wide.'],
      direct: ['{p} wins it but snatches at the chance.'], longshot: ['{p} skies it from distance.'],
    },
    post: ['{p} hits the post!', 'Off the woodwork from {p}!'],
    blocked: ["{d} throws a body in front of {p}'s shot.", 'Brave block from {d} to stop {p}.'],
    stopped: {
      through: ["{d} reads {a}'s pass and intercepts."], counter: ['{d} gets back to snuff out the break.'],
      dribble: ['{d} times the tackle on {a} perfectly.'], cross: ["{d} climbs to clear {a}'s cross."],
      setpiece: ['{k} comes and claims the corner.'], direct: ['{d} wins the header.'], longshot: ['{d} closes down {a} before the shot.'],
    },
    yellow: ['{p} goes into the book.', 'Yellow card for {p} after a cynical foul.', '{p} booked for a late one.'],
    red: ['RED CARD! {p} is sent off.', '{p} sees red and their side are down to ten.'],
    second: ['Second yellow for {p}, off they go!'],
  };
  const fmt = (rand, list, vars) => list[Math.floor(rand() * list.length)].replace(/\{(\w)\}/g, (_, k) => vars[k] ?? '').trim();
  const surname = (p) => (p && p.name ? p.name : '');

  const BLANK = (() => { const d = {}; for (const g of R.ATTR_GROUPS) for (const [k] of g.attrs) d[k] = 25; return d; })();

  function buildTeam(side, manager, playersById) {
    const slots = FORMATIONS[manager.formation];
    const members = slots.map(([pos, x, y], i) => {
      const p = playersById[manager.lineup[i]];
      const fit = p ? positionFit(p, pos) : 0.3;
      return { pos, x, y, p, fit, d: p ? detailed(p) : BLANK, ovr: p ? p.ovr * fit : 35 };
    });
    if (slots.filter(([pos]) => pos === 'CB').length >= 3) for (const m of members) if (m.pos === 'LB' || m.pos === 'RB') m.zpos = 'WB';
    const tactic = manager.tactic || { mentality: 'balanced', style: 'tiki' };
    const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
    const ment = has(MENTALITIES, tactic.mentality) ? MENTALITIES[tactic.mentality] : MENTALITIES.balanced;
    const style = has(STYLES, tactic.style) ? STYLES[tactic.style] : STYLES.tiki;
    const styleKey = has(STYLES, tactic.style) ? tactic.style : 'tiki';
    const out = members.filter((m) => m.pos !== 'GK');
    const mean = (arr, f) => (arr.length ? arr.reduce((a, m) => a + f(m), 0) / arr.length : 60);
    const top = (arr, f) => Math.max(40, ...arr.map(f));
    const v = (m, k) => m.d[k] * m.fit;
    // How well the squad suits its style: -0.08 .. +0.1
    const styleFit = {
      tiki: mean(out, (m) => (v(m, 'shortPass') + v(m, 'vision') + v(m, 'ballControl')) / 3),
      gegen: mean(out, (m) => (v(m, 'pressing') + v(m, 'stamina')) / 2),
      counter: mean(out.filter((m) => FWD.includes(m.pos)), (m) => (v(m, 'acceleration') + v(m, 'sprint')) / 2),
      wing: mean(out.filter((m) => WIDE.includes(m.pos)), (m) => (v(m, 'crossing') + v(m, 'dribbling')) / 2),
      long: (top(out.filter((m) => m.pos === 'ST'), (m) => (v(m, 'heading') + v(m, 'strength')) / 2) + mean(out.filter((m) => ['CB', 'DM', 'CM'].includes(m.pos)), (m) => v(m, 'longPass'))) / 2,
      bus: mean(out.filter((m) => ['CB', 'LB', 'RB', 'DM'].includes(m.pos)), (m) => (v(m, 'positioning') + v(m, 'tackling')) / 2),
    }[styleKey];
    // A squad built for its style plays it far better than one that is not.
    const suit = clamp((styleFit - 74) / 70, -0.14, 0.16);
    const t = { side, manager, members, ment, style, styleKey, suit, red: 0, form: 1, ovr: mean(members, (m) => m.ovr) };
    // Static ratings, for display: the plain numbers, not the engine's spread-out ones (the engine
    // recomputes its own every minute with fatigue).
    const agg = aggregates(t, () => 1, 1);
    Object.assign(t, { attack: agg.att, control: agg.ctl, defence: agg.def, keeper: agg.gk });
    return t;
  }

  // Defending is partly the player's own skills and partly the rating shown on their card: a winger filling
  // in at centre-back is a weak link, but holds a position and does not wreck the whole defence.
  const defending = (m, v) => (m.p ? v * (1 - K.card) + m.p.ovr * K.card : v);

  // Team-level numbers for one minute. eff(m) scales a member's skills (fit, form, fatigue, cards).
  function aggregates(t, eff, spread = K.stretch) {
    const on = t.members.filter((m) => !m.off);
    const wmean = (W, f) => { let tw = 0, tv = 0; for (const m of on) { const w = W[m.pos]; if (!w) continue; tw += w; tv += w * f(m.d, m) * m.fit * eff(m); } return tw ? tv / tw : 40; };
    const gkM = on.find((m) => m.pos === 'GK') || on[0];
    const g = gkM ? gkM.d : BLANK, gf = gkM ? gkM.fit * eff(gkM) : 0.3;
    // Team ratings are spread out around a pivot so that a better side as a whole is clearly better,
    // without making any one player decisive (individual duels and finishing use the raw numbers).
    const sp = (x) => K.pivot + (x - K.pivot) * spread;
    return {
      ctl: sp(wmean(MID_W, (a) => a.shortPass * 0.35 + a.ballControl * 0.25 + a.vision * 0.2 + a.composure * 0.2)),
      press: wmean({ ...MID_W, ...ATT_W, CB: 0.5, GK: 0 }, (a) => a.pressing * 0.5 + a.stamina * 0.25 + a.acceleration * 0.25),
      att: sp(wmean(ATT_W, (a) => a.offBall * 0.25 + a.dribbling * 0.2 + a.finishing * 0.2 + a.vision * 0.15 + a.acceleration * 0.1 + a.composure * 0.1)),
      def: sp(wmean(DEF_W, (a, m) => defending(m, a.positioning * 0.3 + a.tackling * 0.25 + a.interceptions * 0.25 + a.strength * 0.1 + a.sprint * 0.1))),
      gk: sp(g.reflexes * 0.3 + g.shotStopping * 0.25 + g.gkPositioning * 0.2 + g.oneOnOne * 0.15 + g.gkAerial * 0.1) * Math.max(0.3, gf),
      aggr: wmean(DEF_W, (a) => a.aggression),
      gkM, gf,
    };
  }

  function teamRatings(manager, playersById) {
    const t = buildTeam('h', manager, playersById);
    return { att: Math.round(t.attack), mid: Math.round(t.control), def: Math.round(t.defence), gk: Math.round(t.keeper), ovr: Math.round(t.ovr), suit: t.suit };
  }

  // Simulate a full match. Returns { events, flow, score, stats, ticks }.
  function simulateMatch(homeMgr, awayMgr, playersById, seed) {
    const rand = rng(seed);
    const H = buildTeam('h', homeMgr, playersById);
    const A = buildTeam('a', awayMgr, playersById);
    for (const t of [H, A]) t.form = 1 + (rand() + rand() + rand() - 1.5) * K.form;
    const teams = { h: H, a: A };
    const opp = { h: A, a: H };
    const matchup = (t) => (t.style.beats.includes(opp[t.side].styleKey) ? K.beat : 0) - (t.style.weak.includes(opp[t.side].styleKey) ? K.weak : 0);
    // Bodies in each zone, recounted each minute (a player can be off injured in future).
    const zones = (t) => { const z = {}; for (const k in ZONE) z[k] = 0.3; for (const m of t.members) if (!m.off) for (const k in ZONE) z[k] += ZONE[k][m.zpos || m.pos] || 0; return z; };

    const events = [];
    const flow = [];
    const score = { h: 0, a: 0 };
    const mkStats = () => ({ shots: 0, sot: 0, xg: 0, poss: 0, yel: 0, red: 0, cor: 0, routes: {} });
    const stats = { h: mkStats(), a: mkStats() };
    const bookings = {};
    const st1 = 1 + Math.floor(rand() * 3), st2 = 2 + Math.floor(rand() * 4);
    const ticks = [];
    for (let m = 1; m <= 45 + st1; m++) ticks.push({ m: Math.min(m, 45), plus: Math.max(0, m - 45), half: 1 });
    ticks.push({ ht: true, m: 45, plus: 0, half: 1 });
    for (let m = 46; m <= 90 + st2; m++) ticks.push({ m: Math.min(m, 90), plus: Math.max(0, m - 90), half: 2 });

    let poss = rand() < 0.5 ? 'h' : 'a';
    let zone = 50;
    let setPieceDue = null; // a corner won last minute
    const scoreline = () => `${score.h}-${score.a}`;

    ticks.forEach((tk, idx) => {
      if (tk.ht) { flow.push({ i: idx, p: poss, z: 50, ht: true }); return; }
      const minute = tk.m + tk.plus;
      // Per-player effectiveness this minute: form, red cards, and stamina-driven fatigue.
      const effFor = (t) => (m) => {
        let fat = 0;
        if (minute > 60) fat = ((minute - 60) / 30) * clamp(0.03 + (75 - m.d.stamina) / 260 + (t.style.fatigue || 0) + t.ment.fatigue, 0, 0.2);
        return t.form * (1 - 0.1 * t.red) * (1 - fat);
      };
      const home = (t) => (t.side === 'h' ? 0.025 : 0);
      const ag = { h: aggregates(H, effFor(H)), a: aggregates(A, effFor(A)) };
      const zn = { h: zones(H), a: zones(A) };
      // Chasing the game late on: the side behind throws men forward, the side ahead sits in.
      // The score changes how teams play: a side two up eases off and protects it, the side behind
      // throws men forward. Stronger later in the game. This is what keeps most games close.
      const chase = (t) => {
        if (t.red) return -0.08;
        const d = score[t.side] - score[t.side === 'h' ? 'a' : 'h'];
        if (!d) return 0;
        const late = minute >= 60 ? 1 : 0.6;
        const k = d > 0 ? -(d >= 2 ? K.easeBig : K.ease) : (d <= -2 ? K.pushBig : K.push);
        return k * late;
      };
      const val = (t, m, k) => m.d[k] * m.fit * effFor(t)(m);
      const on = (t) => t.members.filter((m) => !m.off && m.p);

      // 1. Possession: control and composure against the opponent's press.
      const ctlEff = (s) => ag[s].ctl * Math.pow(zn[s].mid / zn[s === 'h' ? 'a' : 'h'].mid, Z.mid) * (1 + teams[s].style.poss + teams[s].suit + home(teams[s])) * (1 - 0.006 * (ag[s === 'h' ? 'a' : 'h'].press * (teams[s === 'h' ? 'a' : 'h'].styleKey === 'gegen' ? 1.08 : 1) - 70));
      const cH = Math.pow(Math.max(10, ctlEff('h')), K.poss), cA = Math.pow(Math.max(10, ctlEff('a')), K.poss);
      const pH = clamp(cH / (cH + cA), 0.22, 0.78);
      const want = rand() < pH ? 'h' : 'a';
      poss = setPieceDue || (rand() < 0.35 ? poss : want);
      stats[poss].poss++;
      const at = teams[poss], df = opp[poss];
      const aA = ag[poss], aD = ag[df.side];

      // 2. Build-up: attacking movement and invention against the defensive block.
      const zA = zn[poss], zD = zn[df.side];
      const attEff = aA.att * Math.pow(zA.front / zD.back, Z.front) * (1 + at.ment.att + matchup(at) + at.suit + home(at) + chase(at));
      const defEff = aD.def * (1 + df.ment.def + df.style.def + df.suit * 0.5 + home(df) - chase(df) * 0.7 + Math.max(0, -matchup(at)) * 0.8);
      const ratio = clamp(attEff / defEff, K.rmin, K.rmax);
      zone = clamp(zone * 0.4 + (35 + 40 * rand() * Math.min(1.4, ratio)) * 0.6, 5, 95);
      const f = { i: idx, p: poss, z: Math.round(zone) };

      // 3. Does a chance come? Then which route, and does the creator win their duel?
      let chanceP = K.chance * Math.pow(ratio, K.chanceExp) * at.style.vol * df.style.leak * df.ment.leak * (1 + (at.ment.att + chase(at)) * 1.5) * (1 - (df.ment.def - chase(df)) * 0.8);
      if (at.styleKey === 'counter' && ((pH > 0.55 && poss === 'a') || (pH < 0.45 && poss === 'h'))) chanceP *= K.counterBoost;
      // Blowouts are dull: a side already K.decided goals up makes far fewer chances, and the side
      // behind a few more.
      const lead = score[poss] - score[df.side];
      if (lead >= K.decided) chanceP *= K.leadDamp;
      else if (lead <= -K.decided) chanceP *= K.trailBoost;
      let route = null;
      if (setPieceDue) { route = 'setpiece'; setPieceDue = null; }
      else if (rand() < chanceP) {
        const players = on(at);
        const best = (k, filter) => Math.max(35, ...players.filter(filter || (() => true)).map((m) => val(at, m, k)));
        const ability = {
          through: Math.pow(best('vision') / 72, 2),
          counter: Math.pow(best('sprint', (m) => FWD.includes(m.pos)) / 76, 4),
          dribble: Math.pow(best('dribbling') / 76, 2.5),
          cross: Math.pow(best('crossing', (m) => WIDE.includes(m.pos)) / 72, 2) * Math.pow(best('heading', (m) => ['ST', 'CB', 'AM'].includes(m.pos)) / 70, 1.5),
          setpiece: 1,
          direct: Math.pow(best('strength', (m) => m.pos === 'ST') / 74, 3.5) * Math.pow(best('heading', (m) => m.pos === 'ST') / 72, 2.5),
          longshot: Math.pow(best('longShots') / 72, 3),
        };
        // The shape decides which routes are on: width against width, bodies through the middle.
        const wide = Math.pow(zA.wideAtt / zD.wideDef, Z.wide), centre = Math.pow(zA.cenAtt / zD.cenDef, Z.centre);
        ability.cross *= wide; ability.dribble *= Math.sqrt(wide * centre); ability.through *= centre;
        ability.direct *= Math.pow(zA.cenAtt / zD.cenDef, Z.centre * 0.5);
        // Pace in behind against a high line (an aggressive or pressing side) is what counters live on.
        if (df.styleKey === 'gegen' || df.ment === MENTALITIES.aggressive) {
          const quick = best('sprint', (m) => FWD.includes(m.pos)), cover = Math.max(40, ...on(df).filter((m) => m.pos === 'CB').map((m) => val(df, m, 'sprint')));
          ability.counter *= clamp(1 + (quick - cover) / 30, 0.8, 1.8); ability.through *= clamp(1 + (quick - cover) / 60, 0.9, 1.3);
        }
        const mix = ROUTES[at.styleKey] || ROUTES.tiki;
        route = pickWeighted(rand, Object.keys(mix), (k) => mix[k] * ability[k]);
      }

      if (route) {
        const C = CHANCE[route];
        const players = on(at), defenders = on(df).filter((m) => m.pos !== 'GK');
        const creator = C.creator ? pickWeighted(rand, players, (m) => C.creator.w(m) * Math.pow(C.creator.v(m.d) / 70, 2)) : null;
        const stopper = pickWeighted(rand, defenders, (m) => C.stopper.w(m)) || defenders[0];
        const shooterPick = () => {
          if (!C.shooter) return creator;
          const pool = players.filter((m) => m.pos !== 'GK' && m !== creator);
          return pickWeighted(rand, pool, (m) => C.shooter(m.d, m) * m.fit) || creator;
        };
        let shooter = shooterPick();
        if (!shooter) shooter = pickWeighted(rand, players.filter((m) => m.pos !== 'GK'), (m) => SCORE_W[m.pos]);
        const gk = aD.gkM;
        const kVal = (C.keeper(gk ? gk.d : BLANK)) * Math.max(0.3, aD.gf);
        // The duel: creator (or the shooter, for long shots) against the defender who steps in.
        const cv = creator ? C.creator.v(creator.d) * creator.fit * effFor(at)(creator) : val(at, shooter, 'longShots') * 0.5 + val(at, shooter, 'composure') * 0.5;
        const dv = stopper ? defending(stopper, C.stopper.v(stopper.d)) * stopper.fit * effFor(df)(stopper) * (1 + df.style.def) : 40;
        let win = 1 / (1 + Math.exp(-(cv - dv) / K.duel));
        win = clamp(0.32 + win * 0.5, 0.25, 0.85);
        // Keepers who command their box claim crosses and corners before anyone shoots.
        if (C.claim) win *= clamp(1.12 - kVal / 420, 0.85, 1.05);
        const names = { p: surname(shooter && shooter.p), a: surname(creator && creator.p), d: surname(stopper && stopper.p), k: surname(gk && gk.p) || 'the keeper' };
        stats[poss].routes[route] = (stats[poss].routes[route] || 0) + 1;
        if (rand() >= win) {
          // Stopped before a shot. Mention the better interventions.
          if (rand() < 0.22 && stopper) events.push({ i: idx, min: tk.m, plus: tk.plus, type: 'stop', team: df.side, pid: stopper.p && stopper.p.id, route, text: fmt(rand, T.stopped[route], names) });
          if (route !== 'setpiece' && rand() < 0.18) { stats[poss].cor++; setPieceDue = poss; }
          f.z = Math.round(clamp(zone + 12, 5, 92));
          zone = 40;
        } else if (shooter && shooter.p) {
          // The shot: the right skill for the chance against the right keeping skill.
          let fin = C.finish(shooter.d) * shooter.fit * effFor(at)(shooter);
          if (C.foot && rand() < 0.3) fin *= 0.72 + 0.28 * (shooter.d.weakFoot / 100);
          const quality = ['through', 'counter', 'dribble'].includes(route) ? at.style.qual : 1 + (at.style.qual - 1) * 0.4;
          const base = C.xg[0] + (C.xg[1] - C.xg[0]) * Math.pow(rand(), 1.7);
          const xg = clamp(base * quality * Math.pow(fin / 74, K.finExp) / Math.pow(Math.max(K.gkFloor, kVal) / 74, K.gkExp) * Math.pow(ratio, K.xgExp), 0.01, 0.7);
          stats[poss].shots++;
          stats[poss].xg += xg;
          f.z = 88; f.s = shooter.p.id; f.t = route; f.xg = +xg.toFixed(2);
          zone = 88;
          if (rand() < xg) {
            score[poss]++;
            stats[poss].sot++;
            let assist = creator && creator !== shooter ? creator : null;
            if (!assist && rand() < 0.45) {
              const pool = players.filter((m) => m !== shooter && m.pos !== 'GK');
              assist = pickWeighted(rand, pool, (m) => Math.pow(m.d.vision / 70, 2) * (MID_W[m.pos] || 0.3));
            }
            names.a = surname(assist && assist.p);
            let text = fmt(rand, T.goal[route], { ...names, s: '' });
            if (assist && (route === 'dribble' || route === 'longshot')) text += ' ' + fmt(rand, T.assist, names);
            events.push({ i: idx, min: tk.m, plus: tk.plus, type: 'goal', team: poss, route, pid: shooter.p.id, aid: assist && assist.p ? assist.p.id : null, xg: +xg.toFixed(2), text, score: scoreline() });
            f.goal = true;
            if (assist && assist.p) f.a = assist.p.id;
            zone = 50;
          } else {
            const saveP = clamp(0.38 + (kVal - 70) / 120, 0.2, 0.6);
            const blockP = 0.16 * (df.styleKey === 'bus' ? 1.4 : 1);
            const r2 = rand();
            let type, text;
            if (r2 < saveP) { type = 'save'; stats[poss].sot++; text = fmt(rand, T.saved[route], names); }
            else if (r2 < saveP + 0.05) { type = 'post'; text = fmt(rand, T.post, names); }
            else if (r2 < saveP + 0.05 + blockP && route !== 'cross' && route !== 'setpiece') { type = 'block'; text = fmt(rand, T.blocked, names); }
            else { type = 'miss'; text = fmt(rand, T.miss[route], names); }
            if (xg > 0.12 || type === 'post' || rand() < 0.3) events.push({ i: idx, min: tk.m, plus: tk.plus, type, team: poss, route, pid: shooter.p.id, xg: +xg.toFixed(2), text });
            f.shot = type;
            if ((type === 'save' || type === 'block') && rand() < 0.4) { stats[poss].cor++; if (rand() < 0.5) setPieceDue = poss; }
          }
        }
      }

      // 4a. A straight red is rare: about one match in fifty. The side then drops deeper.
      if (!df.red && rand() < K.red * df.ment.cards * Math.pow(aD.aggr / 62, 2)) {
        const fouler = pickWeighted(rand, on(df).filter((m) => m.pos !== 'GK'), (m) => (m.d.aggression / 60) * (DEF_W[m.pos] ? 1.5 : 0.7));
        if (fouler && fouler.p) {
          fouler.off = true; df.red++; stats[df.side].red++;
          events.push({ i: idx, min: tk.m, plus: tk.plus, type: 'red', team: df.side, pid: fouler.p.id, text: fmt(rand, T.red, { p: fouler.p.name }) });
        }
      }
      // 4. Discipline: aggressive, tired defenders give away more fouls and cards.
      const cardP = 0.012 * df.ment.cards * Math.pow(aD.aggr / 62, 2) * (df.styleKey === 'gegen' ? 1.2 : 1) * (df.styleKey === 'bus' ? 1.1 : 1);
      if (rand() < cardP) {
        const fouler = pickWeighted(rand, on(df).filter((m) => m.pos !== 'GK'), (m) => (m.d.aggression / 60) * (110 - m.d.tackling) / 40 * (DEF_W[m.pos] ? 1.5 : 0.7));
        // A player is booked at most once and is then more careful, so there are no second yellows.
        if (fouler && fouler.p && !bookings[fouler.p.id]) {
          const id = fouler.p.id;
          bookings[id] = 1;
          stats[df.side].yel++;
          events.push({ i: idx, min: tk.m, plus: tk.plus, type: 'yellow', team: df.side, pid: id, text: fmt(rand, T.yellow, { p: fouler.p.name }) });
        }
      }
      flow.push(f);
    });
    // Members are per-match objects, but clear the flag anyway in case a team object is reused.
    for (const t of [H, A]) for (const m of t.members) delete m.off;

    const totalPoss = stats.h.poss + stats.a.poss || 1;
    stats.h.poss = Math.round((stats.h.poss / totalPoss) * 100);
    stats.a.poss = 100 - stats.h.poss;
    stats.h.xg = +stats.h.xg.toFixed(2);
    stats.a.xg = +stats.a.xg.toFixed(2);
    return { events, flow, score, stats, ticks };
  }

  const api = { simulateMatch, teamRatings, buildTeam, rng, K, Z, ZONE, ROUTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BIDXI_SIM = api;
})(typeof window !== 'undefined' ? window : globalThis);
