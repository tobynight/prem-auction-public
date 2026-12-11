// How many goals do defences let in? Plays thousands of seeded games between squads built like the ones
// people buy (stars up front, cheap fillers at the back) and prints goals conceded, the effect of every
// style and mentality, and whole-league totals. Same numbers every run.
// Usage: node test/defence.js [scale=1] [parts=1234]   (scale multiplies the number of games; about four
// minutes in all. Parts: 1 the Devz XI, 2 styles, 3 strong and weak defences, 4 whole leagues)
const fs = require('fs');
const path = require('path');
const { parsePlayers, FORMATIONS, POS_GROUP, STYLES, MENTALITIES, SHAPES, positionFit } = require('../shared/rules');
const { simulateMatch, teamRatings, rng } = require('../shared/sim');

const SCALE = +(process.argv[2] || 1), PARTS = process.argv[3] || '1234';
const DATA = path.join(__dirname, '..', 'shared', 'data');
const PLAYERS = parsePlayers(['gk', 'cb', 'fb', 'cm', 'wide', 'st'].map((f) => fs.readFileSync(path.join(DATA, f + '.txt'), 'utf8')));
const BY = {}; for (const p of PLAYERS) BY[p.id] = p;
const STY = Object.keys(STYLES), MEN = Object.keys(MENTALITIES), SHAPE_KEYS = SHAPES.flatMap((s) => s.variants.map(([k]) => k));
let rand, seed; // set afresh for each part, so a part gives the same numbers run alone
const part = (n) => { rand = rng(2024 + n); seed = n * 1e6 + 1; return PARTS.includes(n); };
const pick = (a) => a[Math.floor(rand() * a.length)];
const around = (mid, spread) => mid + (rand() + rand() - 1) * spread;
const avg = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const pct = (x) => Math.round(x * 100) + '%';
const line = (p) => (p === 'GK' ? 'GK' : POS_GROUP[p] === 'FWD' || p === 'AM' ? 'FWD' : POS_GROUP[p]);

// A squad whose player in each slot is rated close to want(position, slot number).
function squad(formation, want, tactic, used = new Set()) {
  const lineup = FORMATIONS[formation].map(([pos], i) => {
    const w = want(pos, i);
    let best = [];
    for (let off = 0; off < 40 && best.length < 3; off++) best = PLAYERS.filter((p) => !used.has(p.id) && positionFit(p, pos) === 1 && Math.abs(p.ovr - w) <= off + 0.5);
    const p = pick(best);
    used.add(p.id);
    return p.id;
  });
  return { formation, lineup, tactic };
}
const anyTactic = () => ({ style: pick(STY), mentality: pick(MEN) });
const overall = (t) => teamRatings(t, BY).ovr;
// Bought by a person: big names in attack, a decent keeper, one or two places filled for $1, and now
// and then somebody playing out of position.
function human(target, tactic, used) {
  const f = pick(SHAPE_KEYS), gap = { GK: 1, DEF: 0, MID: 1, FWD: 1.5 };
  const cheap = new Set([1 + Math.floor(rand() * 10), rand() < 0.5 ? 1 + Math.floor(rand() * 10) : 0]);
  const t = squad(f, (pos, i) => Math.min(96, around(target + 1.5 + gap[line(pos)], 6) - (i && cheap.has(i) ? 8 : 0)), tactic, used);
  if (rand() < 0.2) {
    const i = 1 + Math.floor(rand() * 10), want = BY[t.lineup[i]].ovr;
    const c = PLAYERS.filter((p) => p.pos !== 'GK' && !(used && used.has(p.id)) && positionFit(p, FORMATIONS[f][i][0]) < 0.95 && Math.abs(p.ovr - want) < 2);
    if (c.length) { t.lineup[i] = pick(c).id; if (used) used.add(t.lineup[i]); }
  }
  return t;
}
const ordinary = (ovr, tactic) => squad(pick(SHAPE_KEYS), () => around(ovr, 5), tactic);
const lines = (f, gk, def, mid, fwd, tactic) => squad(f, (pos) => around({ GK: gk, DEF: def, MID: mid, FWD: fwd }[pos === 'DM' ? 'DEF' : line(pos)], 2), tactic);

// Average result of `t` against each opponent, half at home.
function record(t, opps, games) {
  const r = { n: 0, gf: 0, ga: 0, w: 0, d: 0, l: 0, clean: 0 };
  for (const o of opps) for (let g = 0; g < games; g++) {
    const home = g % 2 === 0, s = simulateMatch(home ? t : o, home ? o : t, BY, seed++ * 7919).score;
    const a = home ? s.h : s.a, b = home ? s.a : s.h;
    r.n++; r.gf += a; r.ga += b; if (a > b) r.w++; else if (a < b) r.l++; else r.d++; if (!b) r.clean++;
  }
  return r;
}
const add = (a, b) => { for (const k in b) a[k] = (a[k] || 0) + b[k]; return a; };
const ppg = (r) => (3 * r.w + r.d) / r.n;
const show = (name, r) => console.log(`${name.padEnd(34)} concedes ${(r.ga / r.n).toFixed(2)}, scores ${(r.gf / r.n).toFixed(2)}, W${pct(r.w / r.n)} D${pct(r.d / r.n)} L${pct(r.l / r.n)}, clean sheets ${pct(r.clean / r.n)}, ${ppg(r).toFixed(2)} ppg`);
function scorelines(name, list) {
  const tally = {}; for (const [h, a] of list) { const k = Math.max(h, a) + '-' + Math.min(h, a); tally[k] = (tally[k] || 0) + 1; }
  const n = list.length, share = (f) => pct(list.filter(f).length / n);
  console.log(`${name}: ${avg(list.map(([h, a]) => h + a)).toFixed(2)} goals/game, draws ${share(([h, a]) => h === a)}, won by 3+ ${share(([h, a]) => Math.abs(h - a) >= 3)}, 5+ goals ${share(([h, a]) => h + a >= 5)}, a side scoring 5+ ${share(([h, a]) => Math.max(h, a) >= 5)}`);
  console.log('  ' + Object.entries(tally).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([k, v]) => `${k} ${pct(v / n)}`).join(', '));
}

// 1. A real side that let in 54 goals in 16 games: good centre-backs either side of a winger.
const named = (n) => { const p = PLAYERS.find((x) => x.name === n); if (!p) throw new Error('no player ' + n); return p.id; };
if (part(1)) {
  const devz = {
    formation: '3-4-1-2', tactic: { mentality: 'balanced', style: 'tiki' },
    lineup: ['Petr Cech', 'Rio Ferdinand', 'Ronny Johnsen', 'Keith Gillespie', 'Samir Nasri', 'Trent Alexander-Arnold', 'David Platt', 'Daniel Munoz', 'Kevin De Bruyne', 'Simon Davies', 'Marco Boogers'].map(named),
  };
  const rivals = [86, 84, 84, 83, 83, 83, 82, 81].map((o, i) => human(o, { style: ['tiki', 'gegen', 'counter', 'tiki', 'wing', 'gegen', 'long', 'bus'][i], mentality: ['balanced', 'aggressive', 'balanced', 'cautious', 'balanced', 'balanced', 'aggressive', 'cautious'][i] }));
  console.log(`Devz XI (${overall(devz)}) v eight sides rated ${rivals.map(overall).join(' ')}`);
  show('  as played', record(devz, rivals, 120 * SCALE));
  const fixed = { ...devz, lineup: devz.lineup.map((id, i) => (i === 3 ? PLAYERS.find((p) => p.pos === 'CB' && p.ovr === 71).id : id)) };
  show('  with a real 71 centre-back', record(fixed, rivals, 120 * SCALE));
  show('  parking the bus, cautious', record({ ...devz, tactic: { mentality: 'cautious', style: 'bus' } }, rivals, 120 * SCALE));
}

// 2. The same ordinary squads with only the tactic changing, against the same mixed opponents.
if (part(2)) {
  const squads = [], opps = [];
  for (let i = 0; i < 24; i++) squads.push(i % 2 ? ordinary(83, null) : human(83, null));
  for (const style of STY) for (const mentality of MEN) opps.push((opps.length % 2 ? ordinary : human)(83, { style, mentality }));
  const grid = {};
  for (const style of STY) for (const mentality of MEN) {
    const r = {};
    for (const s of squads) add(r, record({ ...s, tactic: { style, mentality } }, opps, 6 * SCALE));
    grid[style + mentality] = r;
  }
  console.log('\nStyle and mentality, same squads (conceded / scored / points per game)');
  console.log(''.padEnd(10) + MEN.map((m) => m.padEnd(22)).join('') + 'all');
  const cell = (r) => `${(r.ga / r.n).toFixed(2)} / ${(r.gf / r.n).toFixed(2)} / ${ppg(r).toFixed(2)}`.padEnd(22);
  for (const s of STY) console.log(s.padEnd(10) + MEN.map((m) => cell(grid[s + m])).join('') + cell(MEN.reduce((a, m) => add(a, grid[s + m]), {})));
  console.log('all'.padEnd(10) + MEN.map((m) => cell(STY.reduce((a, s) => add(a, grid[s + m]), {}))).join('') + cell(Object.values(grid).reduce((a, r) => add(a, r), {})));
  // Style against style: points per game of the row against the column, both balanced.
  console.log('\nStyle v style, points per game (balanced; + beats, - weak)');
  console.log(''.padEnd(10) + STY.map((s) => s.padEnd(9)).join(''));
  for (const a of STY) console.log(a.padEnd(10) + STY.map((b) => {
    const r = {}; for (let i = 0; i < squads.length; i++) add(r, record({ ...squads[i], tactic: { style: a, mentality: 'balanced' } }, [{ ...squads[(i + 5) % squads.length], tactic: { style: b, mentality: 'balanced' } }, { ...squads[(i + 12) % squads.length], tactic: { style: b, mentality: 'balanced' } }], 16 * SCALE));
    return (ppg(r).toFixed(2) + (STYLES[a].beats.includes(b) ? '+' : STYLES[a].weak.includes(b) ? '-' : '')).padEnd(9);
  }).join(''));
}

// 3. Do good defenders matter? A strong back line and keeper with a modest attack, and the reverse.
if (part(3)) {
  const r = {}, n = 24, shapes = ['4-3-3', '4-4-2', '5-3-2', '4-2-3-1', '3-5-2', '4-1-4-1'];
  for (let i = 0; i < n; i++) {
    const f = shapes[i % shapes.length], t = { style: pick(STY), mentality: 'balanced' };
    const D = lines(f, 89, 89, 82, 78, t), A = lines(f, 78, 78, 82, 90, t), O = ordinary(82, { style: pick(STY), mentality: 'balanced' }), M = lines(f, 82, 82, 82, 82, t);
    const put = (k, a, b) => { r[k] = add(r[k] || {}, record(a, [b], 40 * SCALE)); };
    put('strong defence v strong attack', D, A); put('strong defence v average side', D, O); put('strong attack v average side', A, O); put('average v average', M, O);
    put('strong defence, bus + cautious', { ...D, tactic: { style: 'bus', mentality: 'cautious' } }, O);
    const weak = squad(f, () => around(74, 3), t), top = squad(f, () => around(88, 3), t);
    put('88 rated v 74 rated', top, weak);
    put('keeper and strikers swapped', { ...M, lineup: M.lineup.slice().reverse() }, O);
  }
  console.log('');
  for (const k in r) show(k, r[k]);
}

// 4. Whole leagues of people's squads, 9 sides rated 80-86, everyone plays everyone twice.
if (part(4)) {
  const all = [], worst = [], most = []; let top = 0, over = 0, sides = 0, bottom = 0; const L = 60 * SCALE;
  for (let l = 0; l < L; l++) {
    const used = new Set();
    const ts = [86, 85, 84, 84, 83, 83, 82, 81, 80].map((o) => human(o, { style: pick(['tiki', 'tiki', 'gegen', 'gegen', 'counter', 'counter', 'wing', 'long', 'bus']), mentality: pick(['balanced', 'balanced', 'aggressive', 'cautious']) }, used));
    const tab = ts.map((t) => ({ o: overall(t), ga: 0, gd: 0, pts: 0, p: 0 }));
    for (let i = 0; i < ts.length; i++) for (let j = 0; j < ts.length; j++) if (i !== j) {
      const { h, a } = simulateMatch(ts[i], ts[j], BY, seed++ * 7919).score;
      all.push([h, a]); tab[i].p++; tab[j].p++; tab[i].ga += a; tab[j].ga += h; tab[i].gd += h - a; tab[j].gd += a - h;
      if (h > a) tab[i].pts += 3; else if (a > h) tab[j].pts += 3; else { tab[i].pts++; tab[j].pts++; }
    }
    const ga = tab.map((x) => x.ga / x.p).sort((x, y) => x - y);
    worst.push(ga[8]); most.push(ga[0]); for (const x of ga) { sides++; if (x > 2.2) over++; }
    const t = tab.slice().sort((x, y) => y.pts - x.pts || y.gd - x.gd);
    if (t[0].o === Math.max(...tab.map((x) => x.o))) top++;
    bottom += t[8].pts / t[8].p;
  }
  console.log('');
  scorelines(`${L} leagues of 9 human-like squads`, all);
  console.log(`  leakiest side concedes ${avg(worst).toFixed(2)} a game on average (worst ${Math.max(...worst).toFixed(2)}), tightest ${avg(most).toFixed(2)}; sides over 2.2 a game ${pct(over / sides)}; (joint) highest overall wins ${pct(top / L)}; bottom side ${(bottom / L).toFixed(2)} ppg`);
}
