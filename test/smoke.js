// Headless end-to-end check of the game engine with random bot managers.
// Run: node test/smoke.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const R = require('../shared/rules');
const { parsePlayers, FORMATIONS, groupCounts, POS_GROUP, STYLES, MENTALITIES } = R;
const { Game } = require('../shared/game');
const { simulateMatch, teamRatings } = require('../shared/sim');
const { Community } = require('../community');

const DATA = path.join(__dirname, '..', 'shared', 'data');
const PLAYERS = parsePlayers(['gk', 'cb', 'fb', 'cm', 'wide', 'st'].map((f) => fs.readFileSync(path.join(DATA, f + '.txt'), 'utf8')));

function playGame(n, { kickAt } = {}) {
  let now = 1_000_000;
  const g = new Game('TEST', PLAYERS, { seed: n * 7919 });
  const ids = [];
  assert.strictEqual(g.addManager('Bot0', 'token-0-xxxxxxxx').manager.host, true);
  ids.push(g.managers[0].id);
  assert.strictEqual(g.action(ids[0], 'settings', { capacity: Math.max(2, n) }, now), null);
  for (let i = 1; i < n; i++) ids.push(g.addManager('Bot' + i, 'token-' + i + '-xxxxxxxx').manager.id);
  assert(g.addManager('Extra', 'token-extra-xxxxxxxx').error, 'capacity enforced');
  if (n > 2) assert(g.action(ids[0], 'settings', { capacity: n - 1 }, now), 'cannot shrink below current managers');
  if (n > 1) g.action(ids[1], 'lobbyready', { ready: true }, now);
  assert.strictEqual(g.action(ids[0], 'start', {}, now), null, 'host starts even if not everyone is ready');
  const forms = Object.keys(FORMATIONS);
  ids.slice(0, -1).forEach((id, i) => g.action(id, 'formation', { formation: forms[i % forms.length] }, now));
  assert.strictEqual(g.phase, 'formation', 'waits for the clock even when everyone else has picked');
  assert.strictEqual(g.action(ids[0], 'formation', { formation: forms[1] }, now), null, 'can change pick before the clock runs out');
  assert.strictEqual(g.action(ids[0], 'formation', { formation: forms[0] }, now), null);
  assert.strictEqual(g.action(ids[0], 'startauction', {}, now), null, 'host can start the auction');
  assert.strictEqual(g.phase, 'auction');
  assert.strictEqual(g.get(ids[ids.length - 1]).formation, '4-4-2', 'non-picker gets 4-4-2');
  let guard = 0, kicked = false;
  while (g.phase === 'auction' && guard++ < 200000) {
    now += 100;
    const lot = g.auction.lot;
    if (kickAt && !kicked && g.auction.roundIdx >= kickAt.round && lot) {
      // Prefer kicking the current top bidder; otherwise any other manager.
      const target = lot.leader && lot.leader !== ids[0] ? lot.leader : ids.find((id) => id !== ids[0] && g.get(id));
      assert.strictEqual(g.action(ids[0], 'kick', { id: target }, now), null);
      kicked = true;
    }
    if (lot && lot.state === 'open' && now >= lot.opensAt) {
      for (const id of ids) {
        const m = g.get(id);
        if (!m) continue;
        const r = Math.random();
        if (r < 0.04) g.action(id, 'bid', { inc: [1, 5, 10][Math.floor(Math.random() * 3)] }, now);
        else if (r < 0.045) g.action(id, 'bid', { kind: 'allin' }, now);
        else if (r < 0.06) g.action(id, 'skip', {}, now);
      }
    }
    g.tick(now);
  }
  assert.strictEqual(g.phase, 'setup', 'auction finished');
  for (const m of g.managers) {
    assert.strictEqual(m.squad.length, 11, `${m.name} has 11 players`);
    assert(m.budget >= 0, 'budget not negative');
    const c = groupCounts(m.formation);
    for (const grp of ['GK', 'DEF', 'MID', 'FWD']) {
      assert.strictEqual(m.squad.filter((s) => POS_GROUP[g.playerById(s.pid).pos] === grp).length, c[grp], `${m.name} ${grp} count`);
    }
    assert.strictEqual(new Set(m.lineup).size, 11, 'lineup unique');
  }
  const all = g.managers.flatMap((m) => m.squad.map((s) => s.pid));
  assert.strictEqual(new Set(all).size, all.length, 'no footballer sold twice');
  // Random tactics, a formation change, then ready.
  const ments = Object.keys(MENTALITIES), styles = Object.keys(STYLES);
  for (const m of g.managers) {
    assert.strictEqual(g.action(m.id, 'tactic', { mentality: ments[Math.floor(Math.random() * 3)], style: styles[Math.floor(Math.random() * 6)] }, now), null);
    if (Math.random() < 0.5) assert.strictEqual(g.action(m.id, 'formation', { formation: forms[Math.floor(Math.random() * forms.length)] }, now), null);
  }
  // Ready is only an AFK indicator: the host starts even with someone not ready.
  for (const m of g.managers.slice(1)) g.action(m.id, 'ready', { ready: true }, now);
  assert.strictEqual(g.phase, 'setup', 'league waits for the host');
  assert.strictEqual(g.action(g.managers.find((m) => m.host).id, 'forcestart', {}, now), null);
  assert.strictEqual(g.phase, 'league');
  const host = g.managers.find((m) => m.host).id;
  assert.strictEqual(g.action(host, 'speed', { speed: 25 }, now), null);
  guard = 0;
  let mdSkips = 0;
  while (g.phase === 'league' && guard++ < 400000) {
    now += 40;
    if (g.league.stage === 'live' && g.league.md % 3 === 0 && mdSkips <= g.league.md) { g.action(host, 'skipft', {}, now); mdSkips++; }
    g.tick(now);
    if (guard % 50 === 0) JSON.stringify(g.publicState(now)); // must serialise at any point
  }
  assert.strictEqual(g.phase, 'finished');
  const nm = g.managers.length;
  const t = g.sortedTable();
  for (const row of t) assert.strictEqual(row.p, 2 * (nm - 1), 'everyone plays everyone twice');
  assert.strictEqual(t.reduce((s, r) => s + r.gf, 0), t.reduce((s, r) => s + r.ga, 0), 'goals balance');
  JSON.stringify(g.publicState(now));
  return g;
}

// A room with the auction started and the first card up next: step(g, t) deals it.
function auctionRoom(code, names, seed, budget = 100) {
  const g = new Game(code, PLAYERS, { seed });
  const ids = names.map((n) => g.addManager(n, 'token-' + n + '-xxxxxxxx').manager.id);
  const t = Date.now();
  g.action(ids[0], 'settings', { budget }, t);
  g.action(ids[0], 'start', {}, t);
  assert.strictEqual(g.action(ids[0], 'startauction', {}, t), null);
  return { g, ids, t: g.auction.lot.until };
}
function checkSquads(g) {
  assert.strictEqual(g.phase, 'setup', 'auction finishes');
  for (const m of g.managers) {
    assert.strictEqual(m.squad.length, 11, m.name + ' has a full squad');
    assert(m.budget >= 0, m.name + ' is not in debt');
    const c = groupCounts(m.formation);
    for (const grp of Object.keys(c)) assert.strictEqual(m.squad.filter((x) => POS_GROUP[g.playerById(x.pid).pos] === grp).length, c[grp], m.name + ' ' + grp);
  }
}
// The rules, worked out here without the engine's helpers: who still needs this position, and the
// most they can bid with $1 kept for every other empty place.
const needers = (g) => g.managers.filter((m) => m.squad.filter((x) => POS_GROUP[g.playerById(x.pid).pos] === g.auction.group).length < groupCounts(m.formation)[g.auction.group]);
const most = (m) => m.budget - (10 - m.squad.length);
const offFor = (m, now) => (m.connected ? 0 : now - m.offlineSince);
const squads = (g) => JSON.stringify(g.managers.map((m) => m.squad));
// Checks every card as it is dealt and as it ends, and counts what came up.
function watchDeals(g) {
  const seen = { auto: 0, open: 0, wait: 0 };
  const next = g.nextLot.bind(g), resolve = g.resolveLot.bind(g);
  g.nextLot = (now) => {
    const rich = needers(g).filter((m) => most(m) > 1);
    const here = rich.filter((m) => m.connected).length;
    const want = here > 1 ? 'open' : !g.managers.some((m) => m.connected) || rich.some((m) => !m.connected && offFor(m, now) < 60000) ? 'wait' : here && needers(g).length > 1 ? 'open' : 'auto';
    next(now);
    const lot = g.auction.lot;
    if (!lot || (lot.state === 'wait' && !lot.waitFor)) return; // round or auction over
    const got = lot.waitFor ? 'wait' : lot.quick ? 'auto' : 'open';
    assert.strictEqual(got, want, 'open while there is someone to bid against, wait for anyone who dropped, else deal');
    seen[got]++;
  };
  g.resolveLot = (now) => {
    const lot = g.auction.lot, had = squads(g);
    if (now < lot.endsAt) {
      const able = needers(g).filter((m) => offFor(m, now) < 15000 && m.id !== lot.leader && !lot.skipped.includes(m.id) && most(m) > lot.bid);
      assert.deepStrictEqual(able.map((m) => m.name), [], 'ended early while someone could still bid');
    }
    resolve(now);
    if (!lot.leader) { assert.strictEqual(lot.state, 'unsold'); assert.strictEqual(squads(g), had, 'a card nobody bid on goes to nobody'); }
  };
  return seen;
}

// 1. Full games at different sizes.
for (const n of [2, 3, 6, 20]) {
  const t0 = Date.now();
  const g = playGame(n);
  const aw = g.awards();
  assert.strictEqual(Object.keys(aw.best).length, g.managers.length, "every team has a best player");
  console.log(`ok  ${n} managers: champion ${g.sortedTable()[0].pts}pts, ${Date.now() - t0}ms`);
}
// 2. Kick during the auction (top bidder removed mid-lot).
{
  const g = playGame(5, { kickAt: { round: 1 } });
  assert.strictEqual(g.managers.length, 4);
  console.log('ok  kick during auction');
  {
    // Formation clock: picks can change freely; the auction starts when it runs out.
    const g2 = new Game('TIME', PLAYERS);
    const t0 = Date.now();
    const a = g2.addManager('A', 'token-a-xxxxxxxx').manager.id, b = g2.addManager('B', 'token-b-xxxxxxxx').manager.id;
    g2.action(a, 'start', {}, t0);
    g2.action(a, 'formation', { formation: '4-4-2' }, t0);
    g2.tick(t0 + 41000); // 2.2s title, then 40s to pick
    assert.strictEqual(g2.phase, 'formation', 'still picking before 40s while someone has not picked');
    g2.action(b, 'formation', { formation: '3-5-2' }, t0 + 41000);
    g2.action(a, 'formation', { formation: '4-3-3' }, t0 + 41500);
    g2.tick(t0 + 42100);
    assert.strictEqual(g2.phase, 'formation', 'still picking before 40s');
    g2.tick(t0 + 42201);
    assert.strictEqual(g2.phase, 'auction', 'auction starts when the clock runs out');
    // Everyone picked early: the auction starts 3s after the last pick, not at the 40s mark.
    const g4 = new Game('FAST', PLAYERS);
    const c = g4.addManager('C', 'token-c-xxxxxxxx').manager.id, d = g4.addManager('D', 'token-d-xxxxxxxx').manager.id;
    g4.action(c, 'start', {}, t0);
    g4.action(c, 'formation', { formation: '4-4-2' }, t0 + 3000);
    g4.action(d, 'formation', { formation: '4-3-3' }, t0 + 4000);
    g4.tick(t0 + 6900);
    assert.strictEqual(g4.phase, 'formation', 'a moment to change your mind');
    g4.tick(t0 + 7001);
    assert.strictEqual(g4.phase, 'auction', 'starts once everyone has picked');
    assert.strictEqual(g2.get(a).formation, '4-3-3', 'last pick counts');
    console.log('ok  formation clock');
  }
  {
    // A manager who drops out for the whole auction still ends up with a full squad, and the
    // league starts, but nothing is dealt to them in the first minute. The online manager bids $1
    // on everything.
    const g3 = new Game('AWAY', PLAYERS, { seed: 4242 });
    let t = Date.now();
    const a = g3.addManager('A', 'token-a-xxxxxxxx').manager.id, b = g3.addManager('B', 'token-b-xxxxxxxx').manager.id;
    g3.action(a, 'start', {}, t);
    g3.action(a, 'formation', { formation: '4-3-3' }, t);
    g3.action(b, 'formation', { formation: '4-4-2' }, t);
    g3.setConnected(b, false);
    g3.action(a, 'startauction', {}, t);
    const seen = watchDeals(g3), gone = t;
    let guard = 0;
    while (g3.phase === 'auction' && guard++ < 20000) {
      const lot = g3.auction.lot;
      if (lot && lot.state === 'open' && t >= lot.opensAt && lot.leader !== a) g3.action(a, 'bid', { inc: 1 }, t);
      t += 500;
      g3.tick(t);
      if (t - gone < 60000) assert.strictEqual(g3.get(b).squad.length, 0, 'nothing dealt in the first minute');
    }
    assert(seen.wait > 0, 'the auction waited for them');
    assert.strictEqual(g3.phase, 'setup', 'auction finishes with a manager offline');
    assert.strictEqual(g3.get(b).squad.length, 11, 'offline manager gets a full squad');
    assert(g3.get(b).squad.every((x) => x.price === 1), 'offline places filled at $1');
    console.log('ok  offline manager filled');
  }
  {
    // Nobody is handed a card for being offline: with one of two gone the auction waits a minute, and
    // the one still here can't flick through cards meanwhile. B is never dealt a 90+ star.
    let { g, ids: [a, b], t } = auctionRoom('PASS', ['A', 'B'], 7);
    const seen = watchDeals(g), gone = t;
    g.setConnected(b, false);
    let guard = 0;
    while (g.phase === 'auction' && guard++ < 5000) {
      t += 500; g.tick(t);
      if (t - gone < 55000) assert(g.managers.every((m) => !m.squad.length && m.budget === 100), 'nothing happens while B can still return');
    }
    checkSquads(g);
    assert.deepStrictEqual([seen.open, seen.auto], [11, 11]);
    assert(g.get(b).squad.every((x) => x.price === 1 && g.playerById(x.pid).ovr < 90), 'no star is dealt to an offline manager');
    console.log('ok  the auction waits for a manager who drops');
  }
  {
    // Gone for a second in the middle of a card: nothing changes.
    let { g, ids: [a, b], t } = auctionRoom('BLIP', ['A', 'B'], 8);
    watchDeals(g);
    g.tick(t);
    const lot = g.auction.lot, ends = lot.endsAt;
    const blip = (during) => {
      g.tick(t += 1000); g.setConnected(b, false);
      if (during) during();
      g.tick(t += 1000); g.setConnected(b, true);
      assert.strictEqual(g.auction.lot, lot, 'same card');
      assert.strictEqual(lot.state, 'open', 'still open');
      assert(g.managers.every((m) => m.squad.length === 0 && m.budget === 100), 'nobody gets a player or pays');
    };
    blip();
    blip(() => g.action(a, 'skip', {}, t));
    assert.strictEqual(lot.endsAt, ends, 'the clock is untouched');
    assert.strictEqual(g.action(b, 'bid', { inc: 1 }, t), null);
    assert.deepStrictEqual([lot.state, lot.leader], ['sold', b], 'A was out, so B gets the player');
    // With a bid in: no early sale while B is gone for under 15s.
    ({ g, ids: [a, b], t } = auctionRoom('BLIP', ['A', 'B'], 8));
    watchDeals(g);
    g.tick(t);
    const two = g.auction.lot;
    g.action(a, 'bid', { inc: 1 }, t);
    g.setConnected(b, false);
    assert.strictEqual(two.state, 'open', 'a drop does not sell the player early');
    g.tick(t += 1000); g.setConnected(b, true);
    assert.strictEqual(g.action(b, 'bid', { inc: 1 }, t), null, 'back in time to bid');
    assert.deepStrictEqual([two.state, two.leader, two.bid], ['open', b, 2]);
    console.log('ok  a one-second disconnect changes nothing');
  }
  {
    // The whole room drops in the middle of a card and comes back minutes later.
    let { g, ids, t } = auctionRoom('ROOM', ['A', 'B', 'C'], 9);
    const seen = watchDeals(g);
    g.tick(t);
    const first = g.auction.lot;
    for (const id of ids) g.setConnected(id, false);
    for (const end = t + 300000; t < end;) g.tick(t += 500);
    assert.deepStrictEqual([first.state, first.fined], ['unsold', []], 'unsold, and free');
    assert.deepStrictEqual([...g.auction.lot.waitFor].sort(), [...ids].sort(), 'waiting for everyone');
    assert(g.managers.every((m) => m.squad.length === 0 && m.budget === 100), 'nobody gets a player or pays');
    g.setConnected(ids[1], true);
    assert(g.auction.lot.waitFor, 'one back: still waiting for someone to bid against');
    g.setConnected(ids[2], true);
    assert.strictEqual(g.auction.lot.state, 'open', 'carries on as soon as two are back');
    assert.deepStrictEqual([seen.open, seen.auto], [2, 0]);
    console.log('ok  the whole room dropping pauses the auction');
  }
  {
    // Two managers online with money, the third away for good: cards come up until only one of them
    // still needs players, and the rest is dealt.
    let { g: g4, ids, t } = auctionRoom('DEAL', ['A', 'B', 'C'], 99);
    const seen = watchDeals(g4);
    g4.setConnected(ids[2], false);
    let guard = 0;
    while (g4.phase === 'auction' && guard++ < 5000) {
      const lot = g4.auction.lot;
      if (lot && lot.state === 'open' && !lot.leader) { assert.strictEqual(g4.action(ids[0], 'bid', { inc: 1 }, t), null); g4.action(ids[1], 'skip', {}, t); }
      t += 500;
      g4.tick(t);
    }
    checkSquads(g4);
    assert.deepStrictEqual([seen.open, seen.auto], [22, 11], 'A buys 11 and C is held 11 at $1, then B is dealt the rest');
    assert(ids.slice(1).every((id) => g4.get(id).squad.every((x) => x.price === 1)));
    console.log('ok  cards come up while two can bid against each other');
  }
  {
    // Two bids pressed at the same moment: both count, the later one tops it by $1.
    const g5 = new Game('BIDS', PLAYERS, { seed: 5 });
    let t = Date.now();
    const [a, b] = ['A', 'B'].map((n) => g5.addManager(n, 'token-' + n + '-xxxxxxxx').manager.id);
    g5.action(a, 'start', {}, t);
    g5.action(a, 'startauction', {}, t);
    assert.strictEqual(g5.auction.lot.state, 'wait', 'no card under the round title');
    t = g5.auction.lot.until; g5.tick(t);
    t = g5.auction.lot.opensAt + 10;
    assert.strictEqual(g5.action(a, 'bid', { inc: 1, to: 1 }, t), null);
    assert.strictEqual(g5.action(b, 'bid', { inc: 1, to: 1 }, t + 150), null, 'a same-moment bid still counts');
    assert.strictEqual(g5.auction.lot.bid, 2);
    assert.strictEqual(g5.auction.lot.leader, b);
    assert.strictEqual(g5.action(a, 'bid', { inc: 10, to: 12 }, t + 200), null, 'a jump bid lands at its target');
    assert.strictEqual(g5.auction.lot.bid, 12);
    assert(g5.action(b, 'bid', { inc: 1, to: 3 }, t + 5000), 'a stale bid seconds later is refused');
    console.log('ok  same-moment bids');
  }
  {
    // First refusal: managers down to $1 a place hold each card at $1, fewest players first, and can
    // pass it on. Anyone with money can outbid them.
    const { g, ids: [b, c, a, d], t } = auctionRoom('POOR', ['B', 'C', 'A', 'D'], 6);
    watchDeals(g);
    for (const id of [c, d]) g.get(id).budget = 11;
    g.tick(t);
    let lot = g.auction.lot;
    const at = () => [lot.state, lot.leader, lot.bid];
    assert.deepStrictEqual(at(), ['open', c, 1], 'C holds it at $1');
    assert(g.action(d, 'bid', { inc: 1 }, t), 'D is down to $1 too, so cannot outbid');
    assert.strictEqual(g.action(c, 'skip', {}, t), null, 'C passes');
    assert.deepStrictEqual(at(), ['open', d, 1], 'D is next in line');
    assert.strictEqual(g.action(a, 'bid', { inc: 1 }, t + 1000), null);
    assert.deepStrictEqual(at(), ['open', a, 2], 'and can be outbid');
    assert.strictEqual(lot.endsAt, t + 11000, 'a bid puts the clock back to 10s');
    assert.strictEqual(g.action(b, 'bid', { inc: 1 }, t + 3000), null);
    assert.deepStrictEqual([lot.endsAt, !!lot.closing], [t + 13000, false], 'every time');
    assert(g.action(b, 'skip', {}, t + 3000), 'a real top bid cannot be passed on');
    g.tick(t + 13000);
    assert.deepStrictEqual(at(), ['sold', b, 3]);
    // B has a keeper now, so only A has money and needs one. C and D can still pass, but somebody gets it.
    g.tick(lot.until); lot = g.auction.lot;
    const t2 = lot.opensAt;
    assert.deepStrictEqual(at(), ['open', c, 1]);
    assert.strictEqual(g.publicState(t2).auction.canPass, true);
    assert.strictEqual(g.action(c, 'skip', {}, t2), null, 'C passes');
    assert.deepStrictEqual(at(), ['open', d, 1], 'D is next');
    assert.strictEqual(g.action(d, 'skip', {}, t2), null, 'D passes');
    assert.deepStrictEqual(at(), ['sold', a, 1], 'A is the last one who has not refused it');
    // Defenders, with A and B both after one again. C and D both pass: it is open to anyone with money.
    while (g.auction.group === 'GK' || g.auction.lot.state === 'wait') g.tick(g.auction.lot.until);
    lot = g.auction.lot;
    const t3 = lot.opensAt;
    assert.deepStrictEqual(at().slice(0, 1).concat(lot.bid), ['open', 1]);
    g.action(c, 'skip', {}, t3); g.action(d, 'skip', {}, t3); g.action(c, 'skip', {}, t3);
    assert.deepStrictEqual(at(), ['open', null, 0]);
    assert.strictEqual(g.action(a, 'bid', { inc: 1 }, t3), null);
    assert.deepStrictEqual(at(), ['open', a, 1]);
    {
      // A, the only one with money, refuses first, then C: D is the last one left, so D gets it.
      const { g, ids: [a, c, d], t } = auctionRoom('LAST', ['A', 'C', 'D'], 7);
      for (const id of [c, d]) g.get(id).budget = 11;
      g.tick(t);
      const lot = g.auction.lot;
      assert.deepStrictEqual([lot.state, lot.leader], ['open', c]);
      for (const id of [a, c]) assert.strictEqual(g.action(id, 'skip', {}, t), null);
      assert.deepStrictEqual([lot.state, lot.leader, lot.bid], ['sold', d, 1], 'never anyone who refused it');
      // If A loses connection, C passing and then D trying to doesn't hand A the card while they are away.
      const x = auctionRoom('AWAY', ['A', 'C', 'D'], 7), [a2, c2, d2] = x.ids;
      for (const id of [c2, d2]) x.g.get(id).budget = 11;
      x.g.tick(x.t);
      x.g.setConnected(a2, false);
      assert.strictEqual(x.g.action(c2, 'skip', {}, x.t), null);
      x.g.action(d2, 'skip', {}, x.t);
      x.g.tick(x.g.auction.lot.endsAt);
      assert.deepStrictEqual([x.g.auction.lot.state, x.g.auction.lot.leader, x.g.get(a2).squad.length], ['sold', d2, 0]);
    }
    console.log('ok  first refusal for managers down to $1 a place');
  }
  {
    // Whole auctions with managers spending big, passing and dropping out, checked card by card by
    // watchDeals. In even games every drop is short, so nobody with money is ever dealt a player.
    const total = { auto: 0, open: 0, wait: 0 };
    let drops = 0;
    for (let game = 0; game < 24; game++) {
      const short = game % 2 === 0;
      let { g, ids, t } = auctionRoom('AUTO', ['A', 'B', 'C', 'D', 'E'], 100 + game, [100, 20, 300][game % 3]);
      const seen = watchDeals(g), back = {};
      let guard = 0, last = null;
      while (g.phase === 'auction' && guard++ < 50000) {
        for (const id of ids) {
          const m = g.get(id), r = Math.random(), lot = g.auction.lot;
          if (!m.connected) { if (t >= back[id]) g.setConnected(id, true); }
          else if (r < (short ? 0.01 : 0.004)) {
            g.setConnected(id, false); drops++;
            back[id] = t + (Math.random() < 0.6 ? 1000 : Math.random() * (short ? 55000 : 200000));
          } else if (lot && lot.state === 'open') {
            if (r < 0.03) g.action(id, 'bid', { inc: 1 }, t);
            else if (r < 0.04) g.action(id, 'bid', { kind: 'custom', to: lot.bid + 1 + Math.floor(Math.random() * 40), lot: lot.lotNo }, t);
            else if (r < 0.045) g.action(id, 'bid', { kind: 'allin' }, t);
            else if (r < 0.07) g.action(id, 'skip', {}, t);
          }
          assert(m.budget >= 11 - m.squad.length, 'always $1 left for every empty place');
        }
        t += 200; g.tick(t);
        const lot = g.auction.lot;
        if (short && lot && lot.quick && lot !== last) { const m = g.get(lot.leader); assert(m.budget === 11 - m.squad.length || (m.connected && lot.alone), 'a short drop never gets you a player while you have money'); }
        last = lot;
      }
      checkSquads(g);
      for (const k in total) total[k] += seen[k];
    }
    assert(total.auto > 0 && total.open > 0 && total.wait > 0, 'all kinds came up');
    console.log(`ok  auto-fill only when nobody has money (${drops} drops, ${total.auto} dealt, ${total.open} open lots, ${total.wait} waits)`);
  }
  {
    // Only one manager has money left and never buys: the others take every card for $1 until they are
    // full, then the last one is dealt theirs. Nothing is ever rolled past.
    let { g, ids, t } = auctionRoom('LONE', ['A', 'B', 'C'], 31);
    for (const id of ids.slice(1)) g.get(id).budget = 11;
    const seen = watchDeals(g);
    while (g.phase === 'auction') {
      const lot = g.auction.lot;
      if (lot.state === 'open') { for (const id of ids) g.action(id, 'skip', {}, t); assert.strictEqual(lot.state, 'sold', 'everyone tries to pass, and it still goes to somebody'); assert(!lot.skipped.includes(lot.leader), 'but not to anyone who passed'); continue; }
      t = lot.until; g.tick(t);
    }
    checkSquads(g);
    assert.deepStrictEqual(seen, { open: 22, auto: 11, wait: 0 });
    assert.strictEqual(g.get(ids[0]).budget, 89, '$1 a player');
    // The same when the others are simply full, and even if their connection blips.
    ({ g, ids, t } = auctionRoom('FULL', ['A', 'B', 'C'], 32));
    for (const id of ids.slice(1)) g.get(id).squad = PLAYERS.filter((p) => p.pos === 'GK' && p.ovr < 70).slice(0, 1).map((p) => ({ pid: p.id, price: 1 }));
    g.tick(t);
    assert(g.auction.lot.quick && g.auction.lot.leader === ids[0], 'the last one needing a keeper is given one');
    assert(g.action(ids[0], 'skip', {}, t), 'and cannot pass on it');
    console.log('ok  the last manager left gets no passes');
  }
  {
    // What a card nobody bids on costs. silent(): the next card runs out; returns what each one paid.
    let { g, ids: [a, b, c], t } = auctionRoom('COST', ['A', 'B', 'C'], 14);
    watchDeals(g);
    const silent = (before) => {
      t = g.auction.lot.until; g.tick(t);
      const lot = g.auction.lot, had = g.managers.map((m) => m.budget);
      assert.strictEqual(lot.state, 'open');
      t = lot.endsAt - 100; g.tick(t);
      if (before) before();
      t += 100; g.tick(t);
      assert.strictEqual(lot.state, 'unsold');
      const paid = g.managers.map((m, i) => had[i] - m.budget);
      assert.deepStrictEqual(lot.fined, g.managers.filter((m, i) => paid[i] > 0).map((m) => m.id), 'fined is who paid');
      return paid;
    };
    assert.deepStrictEqual(silent(), [1, 1, 1]);
    assert.deepStrictEqual(silent(() => g.setConnected(b, false)), [1, 1, 1], 'dropping out just before the end does not dodge it');
    assert.deepStrictEqual(silent(), [1, 0, 1], 'gone before the card came up: free');
    g.setConnected(b, true);
    assert.deepStrictEqual(silent(() => { for (const id of [a, b, c]) g.setConnected(id, false); }), [0, 0, 0], 'nobody here: free');
    t = g.auction.lot.until; g.tick(t);
    assert(g.auction.lot.waitFor);
    console.log('ok  the cost of a card nobody bids on');
  }
  {
    // All in: the others get 4s to see it, unless they have all pressed out already.
    let { g, ids: [a, b, c], t } = auctionRoom('ALLIN', ['A', 'B', 'C'], 15);
    watchDeals(g);
    g.tick(t);
    let lot = g.auction.lot;
    assert.strictEqual(g.action(a, 'bid', { kind: 'allin' }, t), null);
    assert.deepStrictEqual([lot.state, lot.endsAt], ['open', t + 4000], 'not sold at once');
    g.action(b, 'skip', {}, t + 1000);
    assert.deepStrictEqual([lot.state, lot.endsAt], ['open', t + 4000], 'C has not pressed out, and the clock is not pushed back');
    g.tick(t + 3999);
    assert.strictEqual(lot.state, 'open');
    g.tick(t + 4000);
    assert.deepStrictEqual([lot.state, lot.leader, lot.bid], ['sold', a, 90]);
    t = lot.until; g.tick(t); lot = g.auction.lot;
    g.action(a, 'skip', {}, t);
    g.action(b, 'bid', { kind: 'allin' }, t);
    assert.strictEqual(lot.state, 'open');
    g.action(c, 'skip', {}, t + 500);
    assert.deepStrictEqual([lot.state, lot.leader], ['sold', b], 'everyone else is out: sold at once');
    t = lot.until; g.tick(t); lot = g.auction.lot;
    for (const id of [a, b]) g.action(id, 'skip', {}, t);
    g.action(c, 'bid', { kind: 'allin' }, t);
    assert.strictEqual(lot.state, 'sold', 'all out before the all in: sold at once');
    console.log('ok  an all in stays up for 4s');
  }
  {
    // Starting money, set by the host in the lobby.
    const g = new Game('CASH', PLAYERS);
    const [a, b] = ['A', 'B'].map((n) => g.addManager(n, 'token-' + n + '-xxxxxxxx').manager.id);
    const all = (n) => assert(g.settings.budget === n && g.managers.every((m) => m.budget === n), 'everyone has $' + n);
    all(100);
    for (const budget of [19, 501, 0, -50, 50.5, NaN, Infinity, 'lots', null]) { assert(g.action(a, 'settings', { budget }), 'refused: ' + budget); all(100); }
    assert(g.action(b, 'settings', { budget: 50 }), 'host only'); all(100);
    for (const budget of [20, 500, 250]) { assert.strictEqual(g.action(a, 'settings', { budget }), null); all(budget); }
    g.action(a, 'settings', { stars: 'more' }); all(250);
    g.addManager('C', 'token-C-xxxxxxxx'); all(250);
    g.action(a, 'start', {});
    assert(g.action(a, 'settings', { budget: 50 }), 'lobby only'); all(250);
    g.phase = 'finished'; g.managers[0].budget = 3;
    assert.strictEqual(g.action(a, 'rematch', {}), null); all(250);
    console.log('ok  starting budget');
  }
  {
    // Typed bids are exact or refused, and a refused bid changes nothing.
    let { g, ids: [a, b], t } = auctionRoom('TYPE', ['A', 'B'], 12);
    g.tick(t);
    const lot = g.auction.lot, no = lot.lotNo;
    const refused = (id, d, why) => {
      const before = JSON.stringify([lot, g.managers]);
      assert.strictEqual(typeof g.action(id, 'bid', d, t), 'string', why);
      assert.strictEqual(JSON.stringify([lot, g.managers]), before, why + ': nothing changes');
    };
    const typed = (to) => ({ kind: 'custom', to, lot: no });
    for (const to of [undefined, null, '', '7', 2.5, NaN, Infinity, -3, 0, [7]]) refused(a, typed(to), 'not a whole number of dollars');
    refused(a, typed(91), 'more than $90');
    assert.strictEqual(g.action(a, 'bid', typed(37), t), null);
    assert.deepStrictEqual([lot.bid, lot.leader], [37, a], 'exactly what was typed');
    refused(b, typed(37), 'same price, even at the same moment');
    refused(b, typed(12), 'below the price');
    refused(b, typed(91), 'above the most they can bid');
    for (const d of [{ kind: 'custom', to: 50 }, { kind: 'allin' }, { inc: 5 }]) refused(b, { ...d, lot: no - 1 }, 'bid for another player');
    assert.strictEqual(g.action(b, 'bid', { inc: 5, lot: no }, t), null, 'the right player');
    assert.strictEqual(lot.bid, 42);
    assert.strictEqual(g.action(a, 'bid', typed(90), t), null, 'everything they have');
    assert.strictEqual(lot.state, 'open', 'B gets a moment to see it');
    t = lot.endsAt; g.tick(t);
    assert.deepStrictEqual([lot.state, g.get(a).budget, g.get(a).squad[0].price], ['sold', 10, 90], 'nobody can top it');
    g.get(a).budget = 100; g.nextRound(t); t = g.auction.lot.until; g.tick(t);
    assert.strictEqual(g.auction.lot.state, 'open');
    assert(g.action(b, 'bid', typed(5), t), 'a bid that arrives after the next card is up is refused');
    assert.strictEqual(g.auction.lot.bid, 0);
    console.log('ok  typed bids');
  }
  {
    // Colours: picked in the lobby, one each.
    const g = new Game('HUES', PLAYERS);
    const [a, b] = ['A', 'B'].map((n) => g.addManager(n, 'token-' + n + '-xxxxxxxx').manager);
    const old = a.color, free = R.COLORS[R.COLORS.length - 1];
    for (const color of [undefined, 'red', '#123456', b.color]) {
      assert(g.action(a.id, 'color', { color }), 'unknown or taken');
      assert.strictEqual(a.color, old);
    }
    assert.strictEqual(g.action(a.id, 'color', { color: free }), null);
    assert.strictEqual(g.publicState().managers[0].color, free);
    assert.strictEqual(g.action(a.id, 'color', { color: free }), null, 'keeping your own is fine');
    assert.strictEqual(g.action(b.id, 'color', { color: old }), null, 'a colour given up is free again');
    const c = g.addManager('C', 'token-C-xxxxxxxx').manager;
    assert.strictEqual(new Set([a, b, c].map((m) => m.color)).size, 3, 'a newcomer gets a free one');
    g.action(a.id, 'start', {});
    assert(g.action(a.id, 'color', { color: R.COLORS[10] }), 'lobby only');
    assert.strictEqual(a.color, free);
    console.log('ok  colours');
  }
}

{
  // The whole room drops for two minutes: whoever is back first, nobody with money is dealt anyone
  // until they have had their own minute to return.
  let { g, ids: [a, b, c], t } = auctionRoom('BACK', ['A', 'B', 'C'], 8);
  g.get(c).budget = 11;
  g.tick(t);
  for (const id of [a, b, c]) g.setConnected(id, false);
  for (let i = 0; i < 240; i++) { t += 500; g.tick(t); }
  g.setConnected(c, true);
  for (let i = 0; i < 118; i++) { t += 500; g.tick(t); }
  assert([a, b].every((id) => !g.get(id).squad.length), 'nobody with money is dealt anyone while they can still return');
  g.setConnected(a, true);
  g.setConnected(b, true);
  assert.strictEqual(g.auction.lot.state, 'open', 'and the auction carries on');
  console.log('ok  a whole-room drop fills nobody');
}
{
  // A manager with money who has left for good doesn't let the last one flick through cards at $1.
  let { g, ids: [a, b, c], t } = auctionRoom('SPIN', ['A', 'B', 'C'], 9);
  g.get(c).budget = 11;
  g.tick(t); g.setConnected(b, false);
  let opened = 0, last = 0;
  for (let i = 0; i < 4000 && g.phase === 'auction'; i++) {
    const lot = g.auction.lot;
    if (lot.state === 'open') { if (lot.lotNo !== last) { last = lot.lotNo; opened++; } g.action(a, 'skip', {}, t); g.action(c, 'skip', {}, t); }
    t += 500; g.tick(t);
  }
  checkSquads(g);
  assert(opened <= 26, 'nearly every card goes to somebody: ' + opened + ' cards for 22 places');
  console.log('ok  no endless cards when someone has left (' + opened + ' cards)');
}

// League clock. Everyone is broke, so the squads are dealt; then the league starts.
function leagueRoom(code, names, speed) {
  let { g, ids, t } = auctionRoom(code, names, 77);
  for (const m of g.managers) m.budget = 11;
  while (g.phase === 'auction') { t = g.auction.lot.until; g.tick(t); }
  checkSquads(g);
  assert.strictEqual(g.action(ids[0], 'forcestart', {}, t), null);
  assert.strictEqual(g.action(ids[0], 'speed', { speed }, t), null);
  return { g, host: ids[0], t };
}
// Goals in the worst places for the clock: minutes in a row, either side of half time, the first and last minute.
function forceGoals(g) {
  const simFor = g.simFor.bind(g);
  g.simFor = (f, ...rest) => {
    const sim = simFor(f, ...rest), ht = sim.ticks.findIndex((x) => x.ht), pid = g.get(f.h).lineup[10];
    const goals = [0, 10, 11, 12, ht - 1, ht + 1, sim.ticks.length - 1].map((i) => ({ i, type: 'goal', team: 'h', pid, aid: null, text: '' }));
    return { ...sim, events: [...sim.events.filter((e) => e.type !== 'goal'), ...goals].sort((x, y) => x.i - y.i) };
  };
}
// Plays the whole league with a tick every 100ms, looking at the public state every 50ms.
function watchClock(names, speed, forced) {
  let { g, t } = leagueRoom('TICK', names, speed);
  if (forced) forceGoals(g);
  let game = null, matches = 0, stops = 0, guard = 0;
  const check = () => { // every goal was shown and held, and so was half time
    if (!game) return;
    assert.deepStrictEqual(game.held, game.want, 'the clock stopped on every goal and at half time');
    matches++; stops += game.held.length; game = null;
  };
  while (g.phase === 'league' && guard++ < 200000) {
    t += 50;
    if (guard % 2 === 0) g.tick(t);
    const L = g.league, s = g.publicState(t).league;
    if (g.phase !== 'league' || L.stage !== 'live') { check(); continue; }
    const sim = L.matchdays[L.md][L.fi].sim, m = s && s.matches[0];
    if (!game || game.sim !== sim) {
      check();
      const ht = sim.ticks.findIndex((x) => x.ht);
      game = { sim, ht, goals: 0, at: null, held: [], want: [...new Set([ht, ...sim.events.filter((e) => e.type === 'goal').map((e) => e.i)])].sort((x, y) => x - y) };
    }
    assert.strictEqual(m.htAt, game.ht, 'half time is announced');
    const goals = m.events.filter((e) => e.type === 'goal');
    assert(goals.length - game.goals <= 1, 'one goal at a time');
    if (goals.length > game.goals) assert.strictEqual(goals[goals.length - 1].i, s.tick, 'a goal shows up in its own minute');
    game.goals = goals.length;
    if (game.at && s.tick !== game.at.tick) {
      // The clock has moved on: the stop lasted its hold, plus at most a minute and two steps.
      const hold = R.PACE[speed][game.at.tick === game.ht ? 'half' : 'goal'], took = t - game.at.t;
      assert(took >= hold && took <= hold + R.PACE[speed].minute + 200, `held ${took}ms, not about ${hold}ms`);
      game.at = null;
    }
    if (!game.at && game.want.includes(s.tick)) { game.at = { tick: s.tick, t }; game.held.push(s.tick); }
  }
  check();
  assert.strictEqual(g.phase, 'finished');
  assert.strictEqual(matches, names.length * (names.length - 1), 'saw every match');
  return stops;
}
{
  const stops = watchClock(['A', 'B', 'C'], 25) + watchClock(['A', 'B'], 4);
  assert.strictEqual(watchClock(['A', 'B'], 25, true), 16, 'seven goals and half time, twice');
  console.log(`ok  the clock stops on every goal and half time (${stops + 16} stops)`);
}
{
  // Pausing during a goal or half time keeps the rest of the stop for later.
  let { g, host, t } = leagueRoom('STOP', ['A', 'B'], 4);
  forceGoals(g);
  const look = () => g.publicState(t).league;
  for (const [tick, hold] of [[() => 10, R.PACE[4].goal], [() => g.league.htAt, R.PACE[4].half]]) {
    let guard = 0;
    while (!(g.league.stage === 'live' && look().tick === tick() && look().holdUntil) && guard++ < 5000) { t += 100; g.tick(t); }
    assert.strictEqual(look().holdUntil - t, hold, 'a full stop');
    t += 400; g.tick(t);
    assert.strictEqual(g.action(host, 'pause', {}, t), null);
    for (let i = 0; i < 100; i++) { t += 100; g.tick(t); assert.strictEqual(look().tick, tick(), 'paused'); }
    assert.strictEqual(g.action(host, 'pause', {}, t), null);
    assert.strictEqual(look().holdUntil - t, hold - 400, 'the rest of the stop is still to come');
    t += hold - 400; g.tick(t);
    assert.strictEqual(look().tick, tick(), 'still there as the stop ends');
    t += 100; g.tick(t);
    assert(look().tick > tick(), 'then play goes on');
  }
  console.log('ok  pausing during a stop');
}
{
  // Leaderboard: titles, then 2nds, then 3rds, then name. In memory only: nothing is written.
  const c = new Community();
  c.save = () => Promise.resolve();
  const id = {};
  for (const name of ['Hal', 'Gus', 'Fay', 'Eve', 'Dan', 'Cat', 'Bob', 'Ann']) id[name] = c.createProfile({ name, force: true }).profile.id;
  const league = (size, ...podium) => c.recordLeague({ room: 'X', size, rows: podium.map((n, i) => ({ pid: id[n], nick: n, pos: i + 1, p: 1, w: 1, d: 0, l: 0, gf: 1, ga: 0, pts: 3, best: null })) });
  for (const p of [['Ann', 'Bob', 'Cat'], ['Bob', 'Cat', 'Dan'], ['Cat', 'Ann', 'Eve'], ['Gus', 'Fay', 'Hal'], ['Gus', 'Fay', 'Hal']]) assert(league(7, ...p));
  assert.strictEqual(league(6, 'Eve', 'Dan', 'Hal'), false, 'small leagues do not count');
  const want = [['Gus', 2, 0, 0], ['Cat', 1, 1, 1], ['Ann', 1, 1, 0], ['Bob', 1, 1, 0], ['Fay', 0, 2, 0], ['Hal', 0, 0, 2], ['Dan', 0, 0, 1], ['Eve', 0, 0, 1]];
  assert.deepStrictEqual(c.leaderboard().rows, want.map(([name, titles, runnerUp, third]) => ({ id: id[name], name, titles, runnerUp, third })));
  console.log('ok  leaderboard order');
}

// 3. Simulation balance.
const byId = {};
for (const p of PLAYERS) byId[p.id] = p;
function teamFrom(minOvr, maxOvr, formation, tactic) {
  const slots = FORMATIONS[formation];
  const used = new Set();
  const lineup = slots.map(([pos]) => {
    const c = PLAYERS.filter((p) => p.pos === pos && p.ovr >= minOvr && p.ovr <= maxOvr && !used.has(p.id));
    const p = c[Math.floor(Math.random() * c.length)];
    used.add(p.id);
    return p.id;
  });
  return { formation, lineup, tactic };
}
function series(a, b, games = 600) {
  let w = 0, d = 0, l = 0, goals = 0;
  for (let i = 0; i < games; i++) {
    const home = i % 2 === 0;
    const r = home ? simulateMatch(a, b, byId, i + 1) : simulateMatch(b, a, byId, i + 1);
    const ga = home ? r.score.h : r.score.a, gb = home ? r.score.a : r.score.h;
    goals += ga + gb;
    if (ga > gb) w++; else if (ga === gb) d++; else l++;
  }
  return { w, d, l, gpg: +(goals / games).toFixed(2) };
}
const bal = { mentality: 'balanced', style: 'tiki' };
const even1 = teamFrom(79, 83, '4-3-3', bal), even2 = teamFrom(79, 83, '4-3-3', bal);
const strong = teamFrom(87, 99, '4-3-3', bal), weak = teamFrom(72, 78, '4-3-3', bal);
console.log('even teams     ', teamRatings(even1, byId).ovr, 'v', teamRatings(even2, byId).ovr, series(even1, even2));
console.log('strong v weak  ', teamRatings(strong, byId).ovr, 'v', teamRatings(weak, byId).ovr, series(strong, weak));
// Out of position: the same players with keeper and strikers swapped around.
const oop = { ...even1, lineup: even1.lineup.slice().reverse() };
console.log('out of position', teamRatings(oop, byId).ovr, 'v', teamRatings(even2, byId).ovr, series(oop, even2));
const busT = { ...even1, tactic: { mentality: 'cautious', style: 'bus' } };
console.log('bus v even     ', series(busT, even2));
