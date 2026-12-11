// Fill a room with bot managers for testing. Usage: node test/bots.js <ROOM> [count] [url]
const { io } = require('socket.io-client');
const { FORMATIONS, STYLES, MENTALITIES } = require('../shared/rules');

const [code, count = '3', url = 'http://localhost:3000'] = process.argv.slice(2);
if (!code) { console.log('Usage: node test/bots.js <ROOM> [count] [url]'); process.exit(1); }
const NAMES = ['Arry', 'Big Sam', 'Pep Talk', 'Fergie', 'The Prof', 'Rafa', 'Moyesie', 'Pulis', 'Klopp-ish', 'Tinkerman'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

for (let i = 0; i < Number(count); i++) {
  const s = io(url, { transports: ['websocket'] });
  const token = 'bot-' + i + '-' + Math.random().toString(36).slice(2, 10);
  let myId = null;
  let lastLot = null, picking = false, setupDone = false;
  const act = (type, data) => s.emit('act', { type, data });
  s.on('connect', () => s.emit('join', { code, name: NAMES[i % NAMES.length], token }, (r) => r.error && console.log('join failed:', r.error)));
  s.on('joined', ({ id }) => { myId = id; setTimeout(() => act('lobbyready', { ready: true }), 500 + i * 300); });
  s.on('kicked', () => { console.log(NAMES[i], 'was kicked'); s.close(); });
  s.on('state', (st) => {
    const me = st.managers.find((m) => m.id === myId);
    if (!me) return;
    if (st.phase === 'formation' && !me.formation && !picking) { picking = true; setTimeout(() => act('formation', { formation: pick(Object.keys(FORMATIONS)) }), 800 + Math.random() * 1500); }
    if (st.phase !== 'formation') picking = false;
    if (st.phase === 'auction' && st.auction.lot && st.auction.lot.state === 'open') {
      const lot = st.auction.lot;
      const key = lot.lotNo + ':' + lot.bid;
      if (key === lastLot) return;
      lastLot = key;
      if (!(st.auction.active || []).includes(myId)) return;
      const delay = Math.max(0, lot.opensAt - st.now) + 400 + Math.random() * 2500;
      setTimeout(() => {
        const r = Math.random();
        if (lot.bid > 25 || r < 0.35) act('skip');
        else if (r < 0.95) act('bid', { inc: pick([1, 1, 5, 5, 10]) });
        else act('bid', { kind: 'allin' });
      }, delay);
    }
    if (st.phase !== 'setup') setupDone = false;
    if (st.phase === 'setup' && !me.ready && !setupDone) {
      setupDone = true; // once per setup, not once per state message (that snowballs)
      setTimeout(() => {
        act('tactic', { mentality: pick(Object.keys(MENTALITIES)), style: pick(Object.keys(STYLES)) });
        // BOT_READY_MS holds the bots back, e.g. to look at the screen of teams waiting to kick off.
        setTimeout(() => act('ready', { ready: true }), Number(process.env.BOT_READY_MS) || 300);
      }, 1000 + Math.random() * 2000);
      me.ready = true;
    }
  });
}
console.log(`${count} bots joining ${code}`);
