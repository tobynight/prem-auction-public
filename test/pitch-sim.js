// Drives public/pitch.js headlessly through full matches and checks the animation keeps up:
// every goal reaches the net, the right player scores, the ball stays near the pitch, and nothing
// teleports (no player or ball moves further in one frame than it could at full speed).
// Also checks that goals go in in order, that only the side that scored celebrates, and that the teams
// change ends at half time.
// Usage: node test/pitch-sim.js [speed=1] [matches=3] [fps=60]
// Env: STYLES=1 prints how each side played (passes, pass length, lofted share, line height, width).
//      PROFILE=1 prints time spent in each action.
const path = require('path');
const fs = require('fs');
const R = require('../shared/rules.js');
const S = require('../shared/sim.js');

const speed = +(process.argv[2] || 1), matches = +(process.argv[3] || 3), fps = +(process.argv[4] || 60);
const noop = () => {};
const ctx = new Proxy({}, { get: (_, k) => (k === 'measureText' ? () => ({ width: 5 }) : noop), set: () => true });
global.window = { BIDXI_RULES: R, addEventListener: noop, removeEventListener: noop, devicePixelRatio: 1 };
let now = 0;
global.performance = { now: () => now };
global.requestAnimationFrame = () => 0;
global.cancelAnimationFrame = noop;
eval(fs.readFileSync(path.join(__dirname, '../public/pitch.js'), 'utf8'));
const PitchView = window.PitchView;

const players = R.parsePlayers(['gk', 'cb', 'fb', 'cm', 'wide', 'st'].map((f) => fs.readFileSync(path.join(__dirname, '../shared/data', f + '.txt'), 'utf8')));
const BY = {}; for (const p of players) BY[p.id] = p;
const STY = ['tiki', 'gegen', 'counter', 'wing', 'long', 'bus'];
const MEN = ['balanced', 'aggressive', 'cautious'];
function team(form, color, seed, style, mentality) {
  const used = new Set();
  const lineup = R.FORMATIONS[form].map(([pos], i) => {
    const c = players.filter((p) => p.pos === pos && !used.has(p.id));
    const p = c[(seed * 31 + i * 17) % c.length]; used.add(p.id); return p.id;
  });
  return { id: color, color, formation: form, lineup, tactic: { mentality, style } };
}

const msPerTick = R.PACE[speed].minute;
const hold = R.PACE[speed].goal;         // the server freezes the clock this long after a goal
let maxPlayer = 1, maxBall = 1;
const totals = { wrongGoal: 0, wrongCelebration: 0, wrongEnds: 0, goals: 0, netted: 0, rightScorer: 0, minutes: 0, maxPendingGoals: 0, outOfBounds: 0, maxGoalDelay: 0, teleP: 0, teleB: 0, worstP: 0, worstB: 0, offsets: [], time: {} };
const styleAgg = {};
for (let g = +(process.env.FROM || 0); g < matches; g++) {
  const hs = STY[g % 6], as = STY[(g + 3 + Math.floor(g / 6)) % 6];
  const H = team(['4-3-3', '4-4-2', '3-5-2', '4-2-3-1', '5-3-2', '4-1-4-1'][g % 6], '#F5C518', g + 1, hs, MEN[g % 3]);
  const A = team(['4-2-3-1', '4-4-2', '5-3-2', '3-4-3', '4-3-3', '5-4-1'][g % 6], '#6FB7E8', g + 7, as, MEN[(g + 1) % 3]);
  const sim = S.simulateMatch(H, A, BY, 1000 + g);
  // Real start time of each minute, with goal holds.
  const start = [0];
  const htAt = sim.flow.findIndex((f) => f.ht);
  for (let i = 0; i < sim.flow.length; i++) start.push(start[i] + msPerTick + (sim.flow[i].goal ? hold : sim.flow[i].ht ? R.PACE[speed].half : 0));
  const tickAt = (t) => { let i = 0; while (i < sim.flow.length && start[i + 1] <= t) i++; return i; };
  const canvas = { getContext: () => ctx, getBoundingClientRect: () => ({ width: 700 }), width: 0, height: 0 };
  now = 0;
  const pv = new PitchView(canvas);
  const limits = () => { const gdt = pv.vf / fps; maxPlayer = 12.5 * gdt + 0.25; maxBall = 45 * gdt + 0.4; };
  pv.setTeams('k' + g, H, A, (id) => BY[id]);
  const goalTicks = sim.flow.filter((f) => f.goal).map((f) => ({ i: f.i, s: f.s, seen: false }));
  let netted = 0, right = 0, delay = 0;
  pv.onGoal = (scorer, t, i) => {
    netted++;
    const gt = goalTicks.find((x) => !x.seen);
    if (!gt || gt.i !== i) totals.wrongGoal++;
    if (!gt) return;
    gt.seen = true; if (scorer && scorer.id === gt.s) right++;
    const off = t - start[gt.i];
    delay = Math.max(delay, Math.abs(off));
    totals.offsets.push(off);
  };
  const line = { h: [0, 0, 0], a: [0, 0, 0] };   // samples, mean back-line depth, mean width
  let lastSend = -1e9, prevPos = null;
  const end = start[sim.flow.length];
  for (now = 0; ; now += 1000 / fps) {
    const t = tickAt(now);
    if (now - lastSend >= Math.max(100, Math.min(msPerTick, 1000)) || (t < sim.flow.length && pv.lastTick !== t && msPerTick >= 100)) {
      lastSend = now;
      const done = now >= end;
      const ti = Math.min(t, sim.flow.length - 1);
      const evs = sim.events.filter((e) => e.i <= ti);
      pv.update({ flow: sim.flow[ti], clock: done ? { ft: true } : sim.ticks[ti], events: evs,
        htAt, ahead: done ? [] : sim.flow.slice(ti + 1, ti + 60).filter((x) => x.shot || x.goal) },
      msPerTick, new Set(evs.filter((e) => e.type === 'red').map((e) => e.pid)), false);
    }
    if (now > end + 8000) break;
    pv.loop(now);
    limits();
    const at = pv.action ? pv.action.type : 'none';
    // The side celebrating must be the one whose goal the clock is on (or about to reach).
    if (at === 'celebrate') {
      const told = pv.lastTick === 'ft' ? sim.flow.length - 1 : pv.lastTick; // the minute the pitch was last sent
      const cur = sim.flow.slice(told).find((x) => x.goal);
      if (!cur || cur.i !== pv.action.i || cur.p !== pv.action.team) totals.wrongCelebration++;
    }
    if (now < end && t !== htAt && pv.lastTick === t && pv.flip !== t > htAt) totals.wrongEnds++;
    totals.time[at] = (totals.time[at] || 0) + 1000 / fps;
    totals.maxPendingGoals = Math.max(totals.maxPendingGoals, pv.pendingGoals.length);
    const b = pv.ball;
    if (b.x < -4 || b.x > 109 || b.y < -3 || b.y > 71) totals.outOfBounds++;
    // Teleports.
    const pos = pv.players.map((p) => (p.out && !p.leaving ? null : [p.x, p.y]));
    if (prevPos && !pv.resetAnim && !prevPos.glide) {
      let bad = false;
      pos.forEach((q, i) => {
        if (!q || !prevPos.p[i]) return;
        const d = Math.hypot(q[0] - prevPos.p[i][0], q[1] - prevPos.p[i][1]);
        totals.worstP = Math.max(totals.worstP, d / maxPlayer);
        if (d > maxPlayer) bad = true;
      });
      if (bad) totals.teleP++;
      const db = Math.hypot(b.x - prevPos.b[0], b.y - prevPos.b[1]);
      totals.worstB = Math.max(totals.worstB, db / maxBall);
      if (db > maxBall) totals.teleB++;
    }
    prevPos = { p: pos, b: [b.x, b.y], glide: !!pv.resetAnim };
    // Shape samples while in open play.
    if (at === 'play' || at === 'attack') {
      for (const s of ['h', 'a']) {
        const defs = pv.on[s].filter((p) => p.group === 'DEF');
        const outf = pv.on[s].filter((p) => p.pos !== 'GK');
        if (!defs.length) continue;
        line[s][0]++;
        line[s][1] += defs.reduce((a, p) => a + pv.D(s, p.x), 0) / defs.length;
        line[s][2] += Math.max(...outf.map((p) => p.y)) - Math.min(...outf.map((p) => p.y));
      }
    }
  }
  if (netted < goalTicks.length) { const a = pv.action; console.log(`  missing goals at minutes ${goalTicks.filter((x) => !x.seen).map((x) => x.i).join(',')}; at the end: ${a ? a.type + ' ' + (a.phase || '') + '/' + (a.f || '') + '/' + (a.kind || '') : 'none'}, queue ${pv.queue.map((q) => q.type).join(',')}, waiting ${pv.pendingGoals.length}`); }
  totals.goals += goalTicks.length; totals.netted += netted; totals.rightScorer += right; totals.minutes += sim.flow.length;
  totals.maxGoalDelay = Math.max(totals.maxGoalDelay, delay);
  const st = pv.stats;
  for (const [s, sty] of [['h', hs], ['a', as]]) {
    const A2 = styleAgg[sty] = styleAgg[sty] || { n: 0, passes: 0, len: 0, lofted: 0, line: 0, width: 0 };
    A2.n++; A2.passes += st.passes[s]; A2.len += st.passLen[s]; A2.lofted += st.lofted[s];
    A2.line += line[s][0] ? line[s][1] / line[s][0] : 0; A2.width += line[s][0] ? line[s][2] / line[s][0] : 0;
  }
  console.log(`match ${g + 1} (${hs} v ${as}): ${sim.score.h}-${sim.score.a}, goals animated ${netted}/${goalTicks.length}, right scorer ${right}, worst goal delay ${(delay / 1000).toFixed(1)}s, tackles ${st.tackles} intercepts ${st.intercepts} clearances ${st.clearances} aerials ${st.aerials} throws ${st.throws} corners ${st.corners} goal kicks ${st.goalkicks} frees ${st.frees} crosses ${st.crosses} turnovers ${st.turnovers}`);
}
const o = totals.offsets.slice().sort((a, b) => a - b);
if (o.length) console.log(`goals >2s late: ${o.filter((x) => x > 2000).length}/${o.length}; ball in net vs scoreboard (s): min ${(o[0] / 1000).toFixed(1)}, median ${(o[o.length >> 1] / 1000).toFixed(1)}, max ${(o[o.length - 1] / 1000).toFixed(1)}`);
if (process.env.PROFILE) console.log('time by action (s):', Object.fromEntries(Object.entries(totals.time).map(([k, v]) => [k, +(v / 1000).toFixed(1)])));
if (process.env.STYLES) {
  for (const [k, v] of Object.entries(styleAgg)) {
    console.log(`  ${k.padEnd(8)} passes/match ${(v.passes / v.n).toFixed(0)}, avg pass ${(v.len / Math.max(1, v.passes)).toFixed(1)}m, lofted ${((100 * v.lofted) / Math.max(1, v.passes)).toFixed(0)}%, back line ${(v.line / v.n).toFixed(1)}m, width ${(v.width / v.n).toFixed(1)}m`);
  }
}
console.log(`speed x${speed} @${fps}fps: netted ${totals.netted}/${totals.goals}, right scorer ${totals.rightScorer}, out-of-order goals ${totals.wrongGoal}, wrong-team celebration frames ${totals.wrongCelebration}, wrong-ends frames ${totals.wrongEnds}, max goals waiting ${totals.maxPendingGoals}, ball off-pitch frames ${totals.outOfBounds}, worst goal delay ${(totals.maxGoalDelay / 1000).toFixed(1)}s, teleport frames: players ${totals.teleP} ball ${totals.teleB} (worst ${totals.worstP.toFixed(2)}x / ${totals.worstB.toFixed(2)}x of max speed)`);
