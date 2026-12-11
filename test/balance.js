// Plays whole games with bots that bid like people (each with a personality and a rough sense of
// value), then reports how close the leagues were. Usage: node test/balance.js [leagues=60] [managers=6]
const fs = require('fs');
const path = require('path');
const { parsePlayers, FORMATIONS, POS_GROUP, STYLES, SHAPES } = require('../shared/rules');
const { Game } = require('../shared/game');
const { teamRatings } = require('../shared/sim');

const LEAGUES = +(process.argv[2] || 60), N = +(process.argv[3] || 6);
const DATA = path.join(__dirname, '..', 'shared', 'data');
const PLAYERS = parsePlayers(['gk', 'cb', 'fb', 'cm', 'wide', 'st'].map((f) => fs.readFileSync(path.join(DATA, f + '.txt'), 'utf8')));

const PERSONAS = {
  star: (ovr) => (ovr >= 88 ? 1.9 : 0.75), // saves up for big names
  balanced: () => 1, // pays fair value for everyone
  bargain: (ovr) => (ovr >= 86 ? 0.8 : 0.9), // waits for cheap players
  mixed: (ovr) => (ovr >= 86 ? 1.3 : 0.95),
};
const PNAMES = Object.keys(PERSONAS);

const ICONBUY = [];
const PRICES = {}, ROWS = [];
let seed = +(process.env.SEED || 12345);
const rnd = () => { // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function playLeague() {
  const g = new Game('BAL', PLAYERS, { seed: Math.floor(rnd() * 1e9) });
  let now = 1e6;
  const bots = [];
  for (let i = 0; i < N; i++) {
    const id = g.addManager('Bot' + i, 'token-bot-' + i + '-xxxx').manager.id;
    bots.push({ id, persona: PNAMES[i % PNAMES.length], greed: 0.85 + rnd() * 0.3 });
  }
  g.action(bots[0].id, 'start', {}, now);
  for (const b of bots) {
    const sh = SHAPES[Math.floor(rnd() * SHAPES.length)];
    g.action(b.id, 'formation', { formation: sh.variants[Math.floor(rnd() * sh.variants.length)][0] }, now);
  }
  g.action(bots[0].id, 'startauction', {}, now);
  // Each bot decides a price ceiling once per lot.
  const ceiling = {};
  let guard = 0;
  while (g.phase === 'auction' && guard++ < 400000) {
    now += 250;
    const lot = g.auction.lot;
    if (lot && lot.state === 'open' && now >= lot.opensAt) {
      const p = g.playerById(lot.pid);
      const order = bots.slice().sort(() => rnd() - 0.5);
      for (const b of order) {
        const m = g.get(b.id);
        const need = g.need(m, g.auction.group);
        if (need <= 0 || lot.leader === b.id || lot.skipped.includes(b.id)) continue;
        const key = lot.lotNo + ':' + b.id;
        if (ceiling[key] === undefined) {
          const slots = 11 - m.squad.length;
          const per = m.budget / slots; // average money per empty place
          const fit = FORMATIONS[m.formation].some(([pos]) => pos === p.pos || (p.alts || []).includes(pos)) ? 1 : 0.8;
          const value = per * Math.pow(1.38, (p.ovr - 82) / 2) * PERSONAS[b.persona](p.ovr) * b.greed * fit * (0.8 + rnd() * 0.4);
          // ICON_PAY=n: bots treat an icon as worth about $n (to test what happens when people splash out).
          const v2 = p.icon && process.env.ICON_PAY ? Math.max(value, +process.env.ICON_PAY * (0.8 + rnd() * 0.4)) : value;
          ceiling[key] = Math.max(1, Math.min(g.maxBid(m), Math.round(v2)));
        }
        const c = ceiling[key];
        if (lot.bid < c && rnd() < 0.6) {
          const gap = c - lot.bid;
          g.action(b.id, 'bid', gap > 12 ? { inc: 5 } : { inc: 1 }, now);
          break; // one bid per step, like people taking turns
        } else if (lot.bid >= c) g.action(b.id, 'skip', {}, now);
      }
    }
    g.tick(now);
  }
  if (g.phase !== 'setup') throw new Error('auction did not finish');
  // Pick the style the squad suits best, and a mentality.
  const by = (id) => g.playerById(id);
  const byId = new Proxy({}, { get: (_, k) => by(isNaN(k) ? k : +k) || by(k) });
  for (const b of bots) {
    const m = g.get(b.id);
    let best = 'tiki', bestSuit = -9;
    for (const st of Object.keys(STYLES)) {
      const s = teamRatings({ formation: m.formation, lineup: m.lineup, tactic: { mentality: 'balanced', style: st } }, byId).suit;
      if (s > bestSuit) { bestSuit = s; best = st; }
    }
    g.action(b.id, 'tactic', { style: best, mentality: ['balanced', 'aggressive', 'cautious'][Math.floor(rnd() * 3)] }, now);
  }
  const host = g.managers.find((m) => m.host).id;
  g.action(host, 'forcestart', {}, now);
  g.action(host, 'speed', { speed: 25 }, now);
  // Track the table after each matchday to see when the title was decided.
  let decidedAt = null;
  const mdTotal = g.league.matchdays.length;
  let lastMd = -1;
  guard = 0;
  while (g.phase === 'league' && guard++ < 400000) {
    now += 200;
    if (g.league.stage === 'live') g.action(host, 'skipft', {}, now);
    g.tick(now);
    // At the start of each matchday (all earlier games in the table), is the title already won?
    if (g.phase === 'league' && g.league.stage === 'pre' && !g.league.fi && g.league.md !== lastMd) {
      lastMd = g.league.md;
      const t = g.sortedTable();
      const left = mdTotal - g.league.md;
      if (decidedAt === null && g.league.md > 0 && t[0].pts - t[1].pts > left * 3) decidedAt = g.league.md;
    }
  }
  const table = g.sortedTable();
  for (const m of g.managers) for (const s of m.squad) { const o = by(s.pid).ovr; const band = o >= 90 ? '90+' : o >= 85 ? '85-89' : o >= 80 ? '80-84' : o >= 75 ? '75-79' : 'under 75'; (PRICES[band] = PRICES[band] || []).push(s.price); }
  const ovr = {}, spent = {}, star = {}, icon = {}, iconPaid = {};
  for (const m of g.managers) { const ic = m.squad.map((x) => by(x.pid)).filter((p) => p.icon); icon[m.id] = ic.length; for (const p of ic) ICONBUY.push(m.squad.find((x) => x.pid === p.id).price); iconPaid[m.id] = Math.max(0, ...ic.map((p) => m.squad.find((x) => x.pid === p.id).price)); }
  for (const m of g.managers) {
    const tr = teamRatings(m, byId);
    ovr[m.id] = tr.ovr;
    const row = table.find((x) => x.id === m.id);
    ROWS.push({ ovr: tr.ovr, att: tr.att, mid: tr.mid, def: tr.def, gk: tr.gk, suit: tr.suit, aggressive: m.tactic.mentality === 'aggressive' ? 1 : 0, cautious: m.tactic.mentality === 'cautious' ? 1 : 0, sumOvr: m.lineup.reduce((s, id) => s + by(id).ovr, 0) / 11, ppg: row.pts / row.p });
    star[m.id] = m.squad.filter((s) => by(s.pid).ovr >= 90).length;
    spent[m.id] = Math.max(...m.squad.map((s) => s.price));
  }
  const SC = []; for (const day of g.league.matchdays) for (const f of day) if (f.result) SC.push([f.result.h, f.result.a]);
  const potsPos = Object.values(g.awards().best).map((b) => POS_GROUP[by(b.pid).pos]);
  return { SC, potsPos, table, ovr, star, icon, iconPaid, spent, bots, decidedAt, mdTotal, fav: g.league.favourite };
}

const res = [];
const t0 = Date.now();
for (let i = 0; i < LEAGUES; i++) res.push(playLeague());
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const pct = (x) => Math.round(x * 100) + '%';

const ovrSpread = res.map((r) => Math.max(...Object.values(r.ovr)) - Math.min(...Object.values(r.ovr)));
const topOvrWins = res.filter((r) => { const top = Object.keys(r.ovr).sort((a, b) => r.ovr[b] - r.ovr[a])[0]; return r.table[0].id === top; }).length;
const champRank = res.map((r) => Object.keys(r.ovr).sort((a, b) => r.ovr[b] - r.ovr[a]).indexOf(r.table[0].id) + 1);
const gap12 = res.map((r) => r.table[0].pts - r.table[1].pts);
const gamesPlayed = res[0].table[0].p;
const champPts = res.map((r) => r.table[0].pts / r.table[0].p);
const lastPts = res.map((r) => r.table[r.table.length - 1].pts / r.table[0].p);
const decidedEarly = res.filter((r) => r.decidedAt !== null && r.decidedAt < r.mdTotal);
const persona = {};
for (const r of res) r.table.forEach((row, i) => { const b = r.bots.find((x) => x.id === row.id); (persona[b.persona] = persona[b.persona] || []).push({ pos: i + 1, ppg: row.pts / row.p, champ: i === 0 }); });
const starRows = [], noStarRows = [];
for (const r of res) r.table.forEach((row) => (r.star[row.id] ? starRows : noStarRows).push(row.pts / row.p));
const goals = avg(res.map((r) => r.table.reduce((s, x) => s + x.gf, 0) / (r.table.reduce((s, x) => s + x.p, 0) / 2)));

console.log(`${LEAGUES} leagues of ${N} managers (${gamesPlayed} games each), ${((Date.now() - t0) / 1000).toFixed(0)}s`);
console.log(`team overall spread (best - worst): avg ${avg(ovrSpread).toFixed(1)}, max ${Math.max(...ovrSpread)}`);
console.log(`goals per game: ${goals.toFixed(2)}`);
console.log(`highest-overall team won the league: ${pct(topOvrWins / LEAGUES)} (pure chance would be ${pct(1 / N)})`);
console.log(`champion's overall rank: ${[1, 2, 3, 4, 5, 6, 7, 8].slice(0, N).map((k) => `#${k} ${pct(champRank.filter((x) => x === k).length / LEAGUES)}`).join('  ')}`);
console.log(`points gap 1st to 2nd: avg ${avg(gap12).toFixed(1)}; level or within 3 pts: ${pct(gap12.filter((x) => x <= 3).length / LEAGUES)}`);
console.log(`title settled before the last matchday: ${pct(decidedEarly.length / LEAGUES)}${decidedEarly.length ? `, on average with ${avg(decidedEarly.map((r) => r.mdTotal - r.decidedAt)).toFixed(1)} matchdays left` : ''}`);
const rigged = res.filter((r) => r.fav);
console.log(`director stepped in: ${pct(rigged.length / LEAGUES)} of leagues; the team it reined in still won: ${rigged.length ? pct(rigged.filter((r) => r.table[0].id === r.fav).length / rigged.length) : '-'}`);
console.log(`points per game: champion ${avg(champPts).toFixed(2)}, bottom ${avg(lastPts).toFixed(2)}`);
const byStars = {};
for (const r of res) r.table.forEach((row, i) => { const k = Math.min(3, r.star[row.id]); (byStars[k] = byStars[k] || []).push({ ppg: row.pts / row.p, champ: i === 0 }); });
console.log('by number of 90+ players: ' + Object.keys(byStars).sort().map((k) => `${k === '3' ? '3+' : k}: ${avg(byStars[k].map((x) => x.ppg)).toFixed(2)} ppg, title ${pct(byStars[k].filter((x) => x.champ).length / byStars[k].length)} (${byStars[k].length} teams)`).join(';  '));
console.log(`teams with a 90+ player: ${avg(starRows).toFixed(2)} ppg (${starRows.length} teams) vs without: ${avg(noStarRows).toFixed(2)} ppg (${noStarRows.length})`);
if (process.env.CORR) {
  const corr = (k) => { const xs = ROWS.map((r) => r[k]), ys = ROWS.map((r) => r.ppg), mx = avg(xs), my = avg(ys); let a = 0, b = 0, c = 0; for (let i = 0; i < xs.length; i++) { a += (xs[i] - mx) * (ys[i] - my); b += (xs[i] - mx) ** 2; c += (ys[i] - my) ** 2; } return (a / Math.sqrt(b * c)).toFixed(2); };
  console.log('correlation with points per game: ' + ['ovr', 'sumOvr', 'att', 'mid', 'def', 'gk', 'suit', 'aggressive', 'cautious'].map((k) => `${k} ${corr(k)}`).join(', '));
  const sd = (k) => { const xs = ROWS.map((r) => r[k]), m = avg(xs); return Math.sqrt(avg(xs.map((x) => (x - m) ** 2))).toFixed(2); };
  console.log('spread (sd) between teams: ' + ['ovr', 'att', 'mid', 'def', 'gk', 'suit'].map((k) => `${k} ${sd(k)}`).join(', '));
}
console.log('average price: ' + ['under 75', '75-79', '80-84', '85-89', '90+'].filter((k) => PRICES[k]).map((k) => `${k} $${avg(PRICES[k]).toFixed(0)}`).join(', '));
for (const [k, v] of Object.entries(persona)) console.log(`  ${k.padEnd(9)} avg finish ${avg(v.map((x) => x.pos)).toFixed(2)}, ${avg(v.map((x) => x.ppg)).toFixed(2)} ppg, titles ${pct(v.filter((x) => x.champ).length / v.length)}`);
const lastRow = res.map((r) => r.table[r.table.length - 1]);
const spread = res.map((r) => r.table[0].pts - r.table[r.table.length - 1].pts);
console.log(`bottom team: avg ${avg(lastRow.map((x) => x.pts)).toFixed(1)} pts; won nothing all season: ${pct(lastRow.filter((x) => x.w === 0).length / LEAGUES)}; 1st-to-last gap avg ${avg(spread).toFixed(1)} pts, 12+ pts apart ${pct(spread.filter((x) => x >= 12).length / LEAGUES)}`);
// Winless seasons by how weak the team is next to the league's best.
const wl = {};
for (const r of res) { const top = Math.max(...Object.values(r.ovr)); for (const row of r.table) { const k = Math.min(4, top - r.ovr[row.id]); (wl[k] = wl[k] || []).push(row.w === 0); } }
console.log('winless season, by overall points behind the best team: ' + Object.keys(wl).map((k) => `${k === '4' ? '4+' : k}: ${pct(wl[k].filter(Boolean).length / wl[k].length)} (${wl[k].length})`).join('  '));

const ic = { 0: [], 1: [], 2: [] };
for (const r of res) r.table.forEach((row, i) => ic[Math.min(2, r.icon[row.id] || 0)].push(i === 0));
console.log('title by icons owned (96-97 rated): ' + Object.entries(ic).filter(([, v]) => v.length).map(([k, v]) => `${k === '2' ? '2+' : k}: ${pct(v.filter(Boolean).length / v.length)} (${v.length} teams)`).join('  ') + (ICONBUY.length ? `; icons sold for avg $${avg(ICONBUY).toFixed(0)}` : ''));

const paid = {};
for (const r of res) r.table.forEach((row, i) => { const v = r.iconPaid[row.id]; if (!v) return; const k = v < 30 ? 'under $30' : v < 50 ? '$30-49' : v < 70 ? '$50-69' : '$70+'; (paid[k] = paid[k] || []).push({ champ: i === 0, pos: i + 1 }); });
console.log('icon owners by price paid: ' + ['under $30', '$30-49', '$50-69', '$70+'].filter((k) => paid[k]).map((k) => `${k}: title ${pct(paid[k].filter((x) => x.champ).length / paid[k].length)}, avg finish ${avg(paid[k].map((x) => x.pos)).toFixed(1)} (${paid[k].length})`).join('  '));

const pp = {}; let ppn = 0;
for (const r of res) for (const g of r.potsPos) { pp[g] = (pp[g] || 0) + 1; ppn++; }
console.log('player of the season by position: ' + ['GK', 'DEF', 'MID', 'FWD'].map((k) => `${k} ${pct((pp[k] || 0) / ppn)}`).join('  ') + ' (a 4-4-2 XI is GK 9%, DEF 36%, MID 36%, FWD 18%)');

{ const all = res.flatMap((r) => r.SC); const n = all.length; const tally = {}; let goals = 0, draws = 0, big = 0, five = 0;
  for (const [h, a] of all) { goals += h + a; if (h === a) draws++; if (Math.abs(h - a) >= 3) big++; if (h + a >= 5) five++; const k = Math.max(h, a) + '-' + Math.min(h, a); tally[k] = (tally[k] || 0) + 1; }
  console.log(`SCORES in real leagues: ${(goals / n).toFixed(2)} goals/game, draws ${pct(draws / n)}, won by 3+ ${pct(big / n)}, 5+ goals ${pct(five / n)}; ` + Object.entries(tally).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([k, v]) => `${k} ${pct(v / n)}`).join(', ')); }
