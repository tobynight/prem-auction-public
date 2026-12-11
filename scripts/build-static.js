// Builds the page as a static site in dist/: it opens instantly even while the game server
// (which may sleep on a free plan) is waking up.
// Usage: SERVER_URL=https://prem-auction.onrender.com node scripts/build-static.js
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'dist');
const server = String(process.env.SERVER_URL || '').trim().replace(/\/+$/, '');
if (!/^https?:\/\/[^/\s]+$/.test(server)) {
  console.error('Set SERVER_URL to the game server address, e.g. https://prem-auction.onrender.com');
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
fs.mkdirSync(path.join(out, 'shared'), { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'shared'))) {
  if (f.endsWith('.js')) fs.copyFileSync(path.join(root, 'shared', f), path.join(out, 'shared', f));
}
const client = path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.min.js');
fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
fs.copyFileSync(client, path.join(out, 'vendor', 'socket.io.min.js'));
fs.writeFileSync(path.join(out, 'config.js'), `// Written by scripts/build-static.js\nwindow.PREM_SERVER = ${JSON.stringify(server)};\n`);
console.log(`Static site built in dist/ for ${server}`);
