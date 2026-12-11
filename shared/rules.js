// Shared game rules: positions, formations, tactics, position fit and data parsing.
// Works in Node (require) and the browser (window.BIDXI_RULES).
(function (root) {
  const POS_GROUP = {
    GK: 'GK',
    LB: 'DEF', CB: 'DEF', RB: 'DEF',
    DM: 'MID', CM: 'MID', AM: 'MID', LM: 'MID', RM: 'MID',
    LW: 'FWD', ST: 'FWD', RW: 'FWD',
  };
  const GROUP_NAMES = { DEF: 'Defenders', MID: 'Midfielders', FWD: 'Forwards', GK: 'Goalkeepers' };
  const ROUNDS = ['GK', 'DEF', 'MID', 'FWD'];

  // [position, x across (0 = left touchline), y depth (0 = own goal line, 100 = opponent goal line)]
  const BACK4 = [['GK', 50, 4], ['LB', 14, 24], ['CB', 38, 20], ['CB', 62, 20], ['RB', 86, 24]];
  const BACK3 = [['GK', 50, 4], ['CB', 26, 21], ['CB', 50, 19], ['CB', 74, 21]];
  const BACK5 = [['GK', 50, 4], ['LB', 8, 30], ['CB', 28, 21], ['CB', 50, 20], ['CB', 72, 21], ['RB', 92, 30]];
  const FORMATIONS = {
    '4-4-2': [...BACK4, ['LM', 14, 52], ['CM', 38, 48], ['CM', 62, 48], ['RM', 86, 52], ['ST', 38, 78], ['ST', 62, 78]],
    '4-3-3': [...BACK4, ['CM', 30, 50], ['DM', 50, 40], ['CM', 70, 50], ['LW', 16, 76], ['ST', 50, 82], ['RW', 84, 76]],
    '4-2-3-1': [...BACK4, ['DM', 38, 40], ['DM', 62, 40], ['LW', 16, 66], ['AM', 50, 62], ['RW', 84, 66], ['ST', 50, 84]],
    '4-1-2-1-2': [...BACK4, ['DM', 50, 38], ['CM', 30, 52], ['CM', 70, 52], ['AM', 50, 65], ['ST', 38, 82], ['ST', 62, 82]],
    '4-1-4-1': [...BACK4, ['DM', 50, 38], ['LM', 14, 58], ['CM', 38, 55], ['CM', 62, 55], ['RM', 86, 58], ['ST', 50, 82]],
    '4-5-1': [...BACK4, ['LM', 12, 55], ['CM', 32, 50], ['DM', 50, 40], ['CM', 68, 50], ['RM', 88, 55], ['ST', 50, 82]],
    '4-3-2-1': [...BACK4, ['CM', 30, 47], ['DM', 50, 40], ['CM', 70, 47], ['AM', 36, 66], ['AM', 64, 66], ['ST', 50, 84]],
    '4-2-4': [...BACK4, ['CM', 38, 46], ['CM', 62, 46], ['LW', 12, 74], ['ST', 38, 82], ['ST', 62, 82], ['RW', 88, 74]],
    '3-5-2': [...BACK3, ['LM', 10, 54], ['CM', 34, 50], ['DM', 50, 40], ['CM', 66, 50], ['RM', 90, 54], ['ST', 38, 80], ['ST', 62, 80]],
    '3-4-3': [...BACK3, ['LM', 12, 52], ['CM', 38, 46], ['CM', 62, 46], ['RM', 88, 52], ['LW', 18, 76], ['ST', 50, 82], ['RW', 82, 76]],
    '3-4-1-2': [...BACK3, ['LM', 12, 52], ['CM', 38, 46], ['CM', 62, 46], ['RM', 88, 52], ['AM', 50, 64], ['ST', 38, 82], ['ST', 62, 82]],
    '5-3-2': [...BACK5, ['CM', 30, 48], ['CM', 50, 44], ['CM', 70, 48], ['ST', 38, 78], ['ST', 62, 78]],
    '5-4-1': [...BACK5, ['LM', 14, 52], ['CM', 38, 46], ['CM', 62, 46], ['RM', 86, 52], ['ST', 50, 80]],
    // Midfield variants. Same number of defenders, midfielders and forwards as the base shape.
    '4-3-3 flat': [...BACK4, ['CM', 28, 48], ['CM', 50, 46], ['CM', 72, 48], ['LW', 16, 76], ['ST', 50, 82], ['RW', 84, 76]],
    '4-3-3 att': [...BACK4, ['CM', 30, 45], ['AM', 50, 60], ['CM', 70, 45], ['LW', 16, 78], ['ST', 50, 84], ['RW', 84, 78]],
    '3-5-2 flat': [...BACK3, ['LM', 10, 54], ['CM', 32, 48], ['CM', 50, 46], ['CM', 68, 48], ['RM', 90, 54], ['ST', 38, 80], ['ST', 62, 80]],
    '3-5-2 att': [...BACK3, ['LM', 10, 52], ['CM', 34, 45], ['AM', 50, 62], ['CM', 66, 45], ['RM', 90, 52], ['ST', 36, 82], ['ST', 64, 82]],
    '5-3-2 hold': [...BACK5, ['CM', 30, 50], ['DM', 50, 40], ['CM', 70, 50], ['ST', 38, 78], ['ST', 62, 78]],
    '5-3-2 att': [...BACK5, ['CM', 30, 45], ['AM', 50, 60], ['CM', 70, 45], ['ST', 36, 80], ['ST', 64, 80]],
  };

  // What the formation pickers show: each shape once, with its midfield options when it has them.
  const SHAPES = [
    { name: '4-4-2', variants: [['4-4-2', '']] },
    { name: '4-1-2-1-2', variants: [['4-1-2-1-2', '']] },
    { name: '4-3-3', variants: [['4-3-3', 'Holding', 'CM DM CM'], ['4-3-3 flat', 'Neutral', 'CM CM CM'], ['4-3-3 att', 'Attacking', 'CM AM CM']] },
    { name: '4-2-3-1', variants: [['4-2-3-1', '']] },
    { name: '4-1-4-1', variants: [['4-1-4-1', '']] },
    { name: '4-3-2-1', variants: [['4-3-2-1', '']] },
    { name: '4-2-4', variants: [['4-2-4', '']] },
    { name: '3-5-2', variants: [['3-5-2', 'Holding', 'CM DM CM'], ['3-5-2 flat', 'Neutral', 'CM CM CM'], ['3-5-2 att', 'Attacking', 'CM AM CM']] },
    { name: '3-4-3', variants: [['3-4-3', '']] },
    { name: '3-4-1-2', variants: [['3-4-1-2', '']] },
    { name: '5-3-2', variants: [['5-3-2 hold', 'Holding', 'CM DM CM'], ['5-3-2', 'Neutral', 'CM CM CM'], ['5-3-2 att', 'Attacking', 'CM AM CM']] },
    { name: '5-4-1', variants: [['5-4-1', '']] },
  ];
  // The shape a formation key belongs to. Keys no longer offered (like 4-5-1) still work on their own.
  function shapeOf(key) {
    return SHAPES.find((s) => s.variants.some(([k]) => k === key)) || { name: key, variants: [[key, '']] };
  }
  // Readable name, e.g. "4-3-3 (attacking)".
  function formationLabel(key) {
    const s = shapeOf(key), v = s.variants.find(([k]) => k === key);
    return v && v[1] && s.variants.length > 1 ? `${s.name} (${v[1].toLowerCase()})` : s.name;
  }

  // How long everything in a match lasts at each speed, in ms: a match minute, the stop on a goal, half
  // time, and the result staying up after a game and after the last game of a matchday. The stops are
  // most of a match, so they shrink with the speed too: at x25 a game is little more than its goals.
  // quick: no build-up on the pitch, a goal cuts straight to the shot (see pitch.js).
  const PACE = {
    1: { minute: 1000, goal: 5400, half: 1100, post: 4000, day: 7000 },
    4: { minute: 100, goal: 3000, half: 900, post: 2000, day: 3500 },
    10: { minute: 35, goal: 1500, half: 400, post: 900, day: 2000, quick: true },
    // Just under a round 100ms, because the server moves the clock on every 100ms.
    25: { minute: 5, goal: 690, half: 90, post: 290, day: 790, quick: true },
  };
  // Team colours, one each. A few more than the biggest room, so there is always one free to swap to.
  const COLORS = [
    '#F5C518', '#5AB4F0', '#F0645A', '#B48CF0', '#5AD2A0', '#F59A3C', '#F07AB4', '#A0D25A', '#E6E6E6', '#3CC8C8',
    '#C8A0FF', '#FF8C69', '#7FD1FF', '#E2E27A', '#FF6FA8', '#8FE3B5', '#D4955B', '#9AA8FF', '#FFB3D9', '#6FE0D0',
    '#FF3B3B', '#3D8BFF', '#00E676', '#FFD9A0',
  ];
  // Pre-match prediction from the two team overalls, like a broadcaster's win probability.
  // Ordered logit fitted to simulated matches: WP.scale points of overall move the odds by e,
  // WP.draw sets how wide the draw band is, and the home side gets a small edge.
  const WP = { scale: 5.8, draw: 3, home: 0.8 };
  function winProbability(diff) {
    const sig = (x) => 1 / (1 + Math.exp(-x));
    const home = sig((diff + WP.home - WP.draw) / WP.scale);
    const away = sig((-diff - WP.home - WP.draw) / WP.scale);
    return { home, draw: Math.max(0, 1 - home - away), away };
  }
  // Whole-number percentages that always add up to 100.
  function percentages(p) {
    const raw = [p.home * 100, p.draw * 100, p.away * 100];
    const out = raw.map(Math.floor);
    let left = 100 - out.reduce((a, b) => a + b, 0);
    raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
    return { home: out[0], draw: out[1], away: out[2] };
  }

  function groupCounts(formation) {
    const c = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const [pos] of FORMATIONS[formation]) c[POS_GROUP[pos]]++;
    return c;
  }

  const MENTALITIES = {
    aggressive: { label: 'Aggressive', att: 0.04, def: -0.03, leak: 1, cards: 1.2, fatigue: 0.01, blurb: 'More players get forward. Expect more chances at both ends and more cards.' },
    balanced: { label: 'Balanced', att: 0, def: 0, leak: 1, cards: 1, fatigue: 0, blurb: 'No change to attack or defence.' },
    cautious: { label: 'Cautious', att: -0.065, def: 0.07, leak: 0.97, cards: 0.8, fatigue: -0.01, blurb: 'Defend first. Games have fewer chances.' },
  };

  // vol: how many chances the style makes. qual: how good they are. def: extra strength in defence.
  // leak: the share of the usual chances it allows the other side; deep styles let in fewer.
  const STYLES = {
    tiki: {
      label: 'Tiki-Taka', poss: 0.11, vol: 0.9, qual: 1.2, def: 0, leak: 1, attr: 'PAS',
      blurb: 'Short passes and patient build-up. Needs good passers. Makes fewer chances, but better ones.',
      beats: ['wing', 'long'],
    },
    gegen: {
      label: 'Gegenpress', poss: 0.05, vol: 1.24, qual: 1.0, def: 0.03, leak: 1, attr: 'PHY', fatigue: 0.04,
      blurb: 'Press high to win the ball back. Makes lots of chances, but players tire after about 65 minutes unless they are physically strong.',
      beats: ['tiki', 'bus'],
    },
    counter: {
      label: 'Counter Attack', poss: -0.08, vol: 0.74, qual: 1.14, def: 0.03, leak: 0.92, attr: 'PAC',
      blurb: 'Sit deep and break quickly. Works best with fast forwards.',
      beats: ['tiki', 'gegen'],
    },
    wing: {
      label: 'Wing Play', poss: 0.02, vol: 1.05, qual: 1.0, def: 0, leak: 0.99, attr: 'DRI',
      blurb: 'Get the ball wide and cross it. Needs good dribblers on the flanks.',
      beats: ['counter', 'bus'],
    },
    long: {
      label: 'Long Ball', poss: -0.06, vol: 1.22, qual: 1.0, def: 0.05, leak: 0.97, attr: 'PHY',
      blurb: 'Hit it long to the striker. Works best with a strong, physical forward.',
      beats: ['gegen', 'wing'],
    },
    bus: {
      label: 'Park the Bus', poss: -0.14, vol: 0.72, qual: 1.08, def: 0.1, leak: 0.86, attr: 'DEF',
      blurb: 'Everyone behind the ball. You concede little but score little too.',
      beats: ['counter', 'long'],
    },
  };
  for (const k of Object.keys(STYLES)) {
    STYLES[k].weak = Object.keys(STYLES).filter((o) => STYLES[o].beats.includes(k));
  }

  const SIDE = { LB: 'L', LM: 'L', LW: 'L', RB: 'R', RM: 'R', RW: 'R' };
  const ADJ = {
    LB: ['LM', 'CB'], RB: ['RM', 'CB'], CB: ['DM', 'LB', 'RB'],
    DM: ['CM'], CM: ['DM', 'AM'], AM: ['CM', 'ST', 'LW', 'RW'],
    LM: ['LW', 'LB', 'CM'], RM: ['RW', 'RB', 'CM'],
    LW: ['LM', 'ST', 'AM'], RW: ['RM', 'ST', 'AM'], ST: ['AM', 'LW', 'RW'],
  };
  const ALT_ORDER = ['GK', 'LB', 'CB', 'RB', 'DM', 'CM', 'AM', 'LM', 'RM', 'LW', 'RW', 'ST'];
  const MIRROR = { LB: 'RB', RB: 'LB', LM: 'RM', RM: 'LM', LW: 'RW', RW: 'LW' };

  // CM and DM are the same job for this game: either plays the other at full strength.
  const TWIN = { CM: 'DM', DM: 'CM' };
  // How a player fits a slot:
  //   natural  – their main position or any alternative shown on their card: no deduction
  //   cover    – the same role on the other flank, or a neighbouring role: -1
  //   out      – any other outfield role: -5
  //   keeper   – a keeper in the outfield or an outfielder in goal: a different job entirely
  function positionClass(player, slotPos) {
    if (player.pos === slotPos) return 'natural';
    if (slotPos === 'GK' || player.pos === 'GK') return 'keeper';
    if (player.alts.includes(slotPos) || TWIN[player.pos] === slotPos) return 'natural';
    if (MIRROR[player.pos] === slotPos || (ADJ[player.pos] && ADJ[player.pos].includes(slotPos))) return 'cover';
    return 'out';
  }
  const DEDUCT = { natural: 0, cover: 1, out: 5 };
  // Rating points lost in this slot.
  function positionPenalty(player, slotPos) {
    const c = positionClass(player, slotPos);
    if (c === 'keeper') return Math.round(player.ovr * 0.7);
    return DEDUCT[c];
  }
  // Multiplier on the player's skills in this slot, matching the rating deduction.
  function positionFit(player, slotPos) {
    const ovr = player.ovr || 60;
    return Math.max(0.2, (ovr - positionPenalty(player, slotPos)) / ovr);
  }

  function slotRating(player, slotPos) {
    return player.zero ? 1 : Math.max(1, player.ovr - positionPenalty(player, slotPos));
  }

  // Greedy best-fit lineup: fills the most constrained slots first.
  function autoLineup(formation, squadPlayers) {
    const slots = FORMATIONS[formation].map(([pos]) => pos);
    const lineup = new Array(slots.length).fill(null);
    const left = [...squadPlayers];
    const pairs = [];
    slots.forEach((pos, i) => left.forEach((p) => pairs.push({ i, p, v: slotRating(p, pos) + (p.pos === pos ? 0.5 : 0) })));
    pairs.sort((a, b) => b.v - a.v);
    const used = new Set();
    for (const { i, p } of pairs) {
      if (lineup[i] !== null || used.has(p.id)) continue;
      lineup[i] = p.id;
      used.add(p.id);
    }
    return lineup;
  }

  // Parse data lines: Name|OVR|POS|ALTS|ERA|s1|s2|s3|s4|s5|s6
  // A player listed twice (e.g. RB in one file, RM in another) becomes one player:
  // the higher-rated entry is the main position and the other becomes an alternative.
  function parsePlayers(texts) {
    const out = [];
    const seen = new Map(); // name -> index in out
    for (const text of texts) {
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const f = line.split('|');
        if (f.length < 11) continue;
        const name = f[0].trim();
        const key = name.toLowerCase();
        const pos = f[2].trim();
        if (!POS_GROUP[pos]) continue;
        const nums = f.slice(5, 11).map((n) => Math.max(1, Math.min(99, Number(n) || 50)));
        const ovr = Math.max(1, Math.min(99, Number(f[1]) || 50));
        const lineAlts = f[3].trim() ? f[3].trim().split(/\s+/).filter((a) => POS_GROUP[a]) : [];
        if (seen.has(key)) {
          const prev = out[seen.get(key)];
          if ((prev.pos === 'GK') !== (pos === 'GK')) continue;
          // The position from the other listing goes first so it survives the alt cap.
          const loser = ovr > prev.ovr ? prev.pos : pos;
          const alts = new Set([loser, ...prev.alts, ...lineAlts]);
          if (ovr > prev.ovr) {
            const [PAC, SHO, PAS, DRI, DEF, PHY] = nums;
            Object.assign(prev, { ovr, pos, PAC, SHO, PAS, DRI, DEF, PHY });
          }
          alts.delete(prev.pos);
          prev.alts = [...alts];
          continue;
        }
        seen.set(key, out.length);
        const p = {
          id: out.length + 1,
          name,
          ovr,
          pos,
          alts: lineAlts.filter((a) => a !== pos),
          era: (f[4].trim() || 'F')[0],
        };
        if (pos === 'GK') {
          const [DIV, HAN, KIC, REF, SPD, POSN] = nums;
          Object.assign(p, { DIV, HAN, KIC, REF, SPD, POSN });
        } else {
          const [PAC, SHO, PAS, DRI, DEF, PHY] = nums;
          Object.assign(p, { PAC, SHO, PAS, DRI, DEF, PHY });
        }
        out.push(p);
      }
    }
    // Every position a player really played, at full rating (CM/DM are interchangeable anyway).
    for (const p of out) {
      p.ownAlts = p.alts.slice(); // what the data lists; shapes the player's detailed attributes
      p.alts = [...new Set(p.alts)].filter((a) => a !== p.pos && a !== TWIN[p.pos]);
      p.alts.sort((a, b) => ALT_ORDER.indexOf(a) - ALT_ORDER.indexOf(b));
    }
    // Easter egg: one player is rated 1 across the board, and plays like it.
    for (const p of out) {
      if (!ZERO.has(p.name.toLowerCase())) continue;
      for (const k of ['PAC', 'SHO', 'PAS', 'DRI', 'DEF', 'PHY', 'DIV', 'HAN', 'KIC', 'REF', 'SPD', 'POSN']) if (typeof p[k] === 'number') p[k] = 1;
      p.ovr = 1;
      p.zero = true;
    }
    return out;
  }
  const ZERO = new Set([]); // names (lower case) forced to 1 rated; empty for now

  // Outfield-style stats for any player (keepers playing outfield get poor numbers).
  function outfieldStats(p) {
    if (p.pos !== 'GK') return p;
    return { PAC: p.SPD || 40, SHO: 25, PAS: p.KIC ? Math.round(p.KIC * 0.7) : 40, DRI: 30, DEF: 35, PHY: 55 };
  }

  // ---------- detailed attributes ----------
  // The match engine works on 32 individual skills rather than the six card numbers. They are
  // derived from the card stats, the player's position, and a fixed per-player variation, so two
  // players with the same card can still differ (a better header, a weaker left foot).
  const ATTR_GROUPS = [
    { key: 'ball', label: 'On the ball', attrs: [['ballControl', 'Ball control'], ['dribbling', 'Dribbling'], ['shortPass', 'Short passing'], ['longPass', 'Long passing'], ['crossing', 'Crossing'], ['vision', 'Vision'], ['creativity', 'Creativity']] },
    { key: 'attack', label: 'In attack', attrs: [['finishing', 'Finishing'], ['longShots', 'Long shots'], ['heading', 'Heading'], ['offBall', 'Attacking movement'], ['composure', 'Composure'], ['weakFoot', 'Weak foot']] },
    { key: 'defend', label: 'Without the ball', attrs: [['tackling', 'Tackling'], ['interceptions', 'Interceptions'], ['positioning', 'Defensive positioning'], ['pressing', 'Pressing'], ['aerial', 'Aerial defending'], ['aggression', 'Aggression']] },
    { key: 'physical', label: 'Physical', attrs: [['acceleration', 'Acceleration'], ['sprint', 'Sprint speed'], ['agility', 'Agility'], ['strength', 'Strength'], ['stamina', 'Stamina'], ['jumping', 'Jumping']] },
    { key: 'gk', label: 'Goalkeeping', attrs: [['reflexes', 'Reflexes'], ['shotStopping', 'Shot stopping'], ['oneOnOne', 'One on ones'], ['gkAerial', 'Aerial control'], ['gkPositioning', 'Positioning'], ['distribution', 'Distribution'], ['sweeping', 'Sweeping']] },
  ];
  function nameSeed(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function detailed(p) {
    if (!p) return null;
    if (p._d) return p._d;
    let a = nameSeed(p.name || String(p.id)) || 1;
    const r = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const n = (k) => (r() * 2 - 1) * k;
    const c = (v) => Math.round(Math.max(15, Math.min(99, v)));
    const pos = p.pos, all = [pos, ...(p.ownAlts || p.alts || [])];
    const has = (...ps) => all.some((x) => ps.includes(x));
    const isGK = pos === 'GK';
    const s = outfieldStats(p);
    const { PAC, SHO, PAS, DRI, DEF, PHY } = s;
    const ovr = p.zero ? 1 : (p.ovr || 60);
    const d = {
      ballControl: c(DRI * 0.7 + PAS * 0.3 + n(3)),
      dribbling: c(DRI + n(3)),
      shortPass: c(PAS + n(3)),
      longPass: c(PAS - 3 + (has('CB', 'DM', 'CM') ? 3 : 0) + n(5)),
      crossing: c(PAS * 0.6 + DRI * 0.25 + (has('LB', 'RB', 'LM', 'RM', 'LW', 'RW') ? 14 : 4) + n(6)),
      vision: c(PAS * 0.8 + ovr * 0.2 + (has('AM', 'CM') ? 2 : 0) + n(5)),
      creativity: c((DRI + PAS) / 2 + (has('AM', 'LW', 'RW') ? 4 : 0) + n(6)),
      finishing: c(SHO + n(3)),
      longShots: c(SHO - 3 + (has('CM', 'AM', 'DM') ? 3 : 0) + n(7)),
      heading: c(SHO * 0.35 + PHY * 0.45 + (has('CB', 'ST') ? 12 : 4) + n(7)),
      offBall: c((SHO + PAC) / 2 + (has('ST', 'LW', 'RW', 'AM') ? 5 : -2) + n(5)),
      composure: c(ovr * 0.7 + SHO * 0.15 + PAS * 0.15 + n(5)),
      weakFoot: c(40 + r() * 50),
      tackling: c(DEF + n(3)),
      interceptions: c(DEF + (has('DM', 'CB') ? 3 : 0) + n(4)),
      positioning: c(DEF * 0.8 + ovr * 0.2 + n(4)),
      pressing: c(DEF * 0.35 + PHY * 0.35 + PAC * 0.3 + n(6)),
      aerial: c(DEF * 0.5 + PHY * 0.5 + (has('CB') ? 6 : 0) + n(6)),
      aggression: c(PHY * 0.5 + DEF * 0.3 + 15 + n(10)),
      acceleration: c(PAC + n(4)),
      sprint: c(PAC + n(4)),
      agility: c((PAC + DRI) / 2 + n(5)),
      strength: c(PHY + n(5)),
      stamina: c(PHY * 0.6 + 30 + (has('CM', 'DM', 'LB', 'RB') ? 4 : 0) + n(8)),
      jumping: c(PHY * 0.7 + 22 + (has('CB', 'ST') ? 4 : 0) + n(8)),
    };
    if (isGK) {
      const { DIV = 60, HAN = 60, KIC = 60, REF = 60, SPD = 50, POSN = 60 } = p;
      Object.assign(d, {
        reflexes: c(REF + n(3)), shotStopping: c((DIV + REF) / 2 + n(3)), oneOnOne: c((REF + SPD) / 2 + 4 + n(5)),
        gkAerial: c(HAN * 0.7 + POSN * 0.3 + n(4)), gkPositioning: c(POSN + n(3)), distribution: c(KIC + n(3)), sweeping: c(SPD * 0.6 + POSN * 0.4 + n(5)),
      });
    } else {
      // Outfielders in goal: hopeless, a little better if they are tall and brave.
      const g = 18 + PHY * 0.12;
      Object.assign(d, { reflexes: c(g + n(4)), shotStopping: c(g + n(4)), oneOnOne: c(g + n(4)), gkAerial: c(g + 6 + n(4)), gkPositioning: c(g + n(4)), distribution: c(PAS * 0.6 + n(4)), sweeping: c(g + PAC * 0.1 + n(4)) });
    }
    Object.defineProperty(p, '_d', { value: d, enumerable: false });
    return d;
  }

  const api = {
    POS_GROUP, GROUP_NAMES, ROUNDS, FORMATIONS, SHAPES, shapeOf, formationLabel, winProbability, percentages, PACE, COLORS, MENTALITIES, STYLES,
    groupCounts, positionFit, positionClass, positionPenalty, slotRating, autoLineup, parsePlayers, outfieldStats,
    ATTR_GROUPS, detailed,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BIDXI_RULES = api;
})(typeof window !== 'undefined' ? window : globalThis);
