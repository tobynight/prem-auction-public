// Joins a started room as a spectator and checks the server treats it as one.
// Usage: node test/spectate.js ROOM [name] [url] [seconds]
const { io } = require('socket.io-client');
const [code, name = 'Watcher', url = 'http://localhost:3000', secs = '20'] = process.argv.slice(2);
const token = 'spec-' + Math.random().toString(36).slice(2, 12);
const s = io(url, { transports: ['websocket'] });
let checked = false;
s.on('connect', () => s.emit('join', { code, name, token }, (r) => console.log('join ->', JSON.stringify(r))));
s.on('joined', (j) => console.log('joined ->', JSON.stringify(j)));
s.on('state', (st) => {
  if (checked) return;
  checked = true;
  console.log('phase', st.phase, 'managers', st.managers.length, 'spectators', JSON.stringify(st.spectators));
  s.emit('act', { type: 'bid', data: { inc: 1 } }, (r) => console.log('bid as spectator ->', JSON.stringify(r)));
});
setTimeout(() => { s.close(); process.exit(0); }, +secs * 1000);
