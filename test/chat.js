// Checks the room chat against its own server on port 3111.
// Usage: node test/chat.js
const path = require('path');
const { spawn } = require('child_process');
const { io } = require('socket.io-client');

const PORT = 3111, url = `http://localhost:${PORT}`;
const env = { ...process.env, PORT: String(PORT) };
delete env.DATABASE_URL;
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const socks = [];
let failed = 0;
function check(name, ok, extra) {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || extra === undefined ? '' : ' -> ' + JSON.stringify(extra)}`);
}
function client(name, token = `test-${name}-${Math.random().toString(36).slice(2, 12)}`) {
  const s = io(url, { transports: ['websocket'], forceNew: true });
  const c = { s, name, token, got: [], log: null, id: null, state: null };
  c.ask = (ev, data) => new Promise((res, rej) => s.timeout(4000).emit(ev, data, (e, r) => (e ? rej(new Error(`${ev}: no reply`)) : res(r))));
  c.say = (text) => c.ask('chat', { text });
  c.join = (code) => c.ask('join', { code, name, token: c.token });
  s.on('joined', (j) => { c.id = j.id; });
  s.on('chat', (m) => c.got.push(m));
  s.on('chatlog', (l) => { c.log = l; });
  s.on('state', (st) => { c.state = st; });
  socks.push(s);
  return c;
}

async function main() {
  await new Promise((res, rej) => {
    server.stdout.on('data', (d) => { if (String(d).includes('running on')) res(); });
    server.on('exit', (c) => rej(new Error('server stopped early, code ' + c)));
    setTimeout(() => rej(new Error('server did not start')), 15000).unref();
  });
  const host = client('Host'), ann = client('Ann'), bob = client('Bob'), other = client('Other');
  const { code } = await host.ask('create', { name: 'Host', token: host.token });
  await other.ask('create', { name: 'Other', token: other.token });
  await ann.join(code);
  await bob.join(code);
  check('empty history for a new room', host.log && host.log.code === code && host.log.messages.length === 0, host.log);

  check('message accepted', (await host.say('Hello all')).ok);
  await wait(100);
  check('reaches everyone in the room', [host, ann, bob].every((c) => c.got.length === 1 && c.got[0].text === 'Hello all'));
  check('does not reach another room', other.got.length === 0, other.got);
  const m = ann.got[0] || {};
  check('carries id, name and colour', m.id === host.id && m.name === 'Host' && /^#/.test(m.color) && m.spec === false && m.n === 1 && m.at > 0, m);

  const html = '<img src=x onerror=alert(1)> & <b>hi</b>';
  await ann.say(html);
  await ann.say('  two\n\nlines\u0000\u0007 \u202Ehere  ');
  await ann.say('x'.repeat(500));
  await wait(100);
  const texts = host.got.map((x) => x.text);
  check('HTML passes through as plain text', texts[1] === html, texts[1]);
  check('newlines and control characters removed', texts[2] === 'two lines here', texts[2]);
  check('cut to 200 characters', (texts[3] || '').length === 200, (texts[3] || '').length);
  for (const bad of ['', '  \n ', '\u200b', null, 42, { a: 1 }]) check(`refused: ${JSON.stringify(bad)}`, !!(await bob.say(bad)).error);
  check('refused: not in a room', !!(await client('Stray').say('hi')).error);

  const late = client('Late');
  await late.join(code);
  await wait(50);
  check('history on join', late.log && late.log.messages.map((x) => x.text).join('|') === texts.join('|'), late.log);
  const back = client('Ann', ann.token);
  await back.ask('resume', { code, token: ann.token });
  await wait(50);
  check('history on resume', back.log && back.log.messages.length === 4 && back.log.me === ann.id, back.log);

  const burst = [];
  for (let i = 0; i < 7; i++) burst.push(await bob.say('spam ' + i));
  check('rate limit after 5', burst.filter((r) => r.ok).length === 5 && burst[6].error === 'Slow down a little.', burst);
  const bob2 = client('Bob', bob.token);
  await bob2.join(code);
  check('rate limit follows the person to a new connection', !!(await bob2.say('more spam')).error);
  check('others can still talk', (await late.say('calm down')).ok);

  // A started game: someone new watches, and can chat marked as a spectator.
  await host.ask('act', { type: 'start' });
  const fan = client('Fan');
  await fan.join(code);
  check('spectator message accepted', (await fan.say('watching')).ok);
  await wait(100);
  const f = host.got[host.got.length - 1];
  check('spectator marked, own id known, token not sent', f.spec === true && f.name === 'Fan' && f.id === fan.log.me && !JSON.stringify([f, host.log, fan.log]).includes(fan.token), f);

  await host.ask('act', { type: 'kick', data: { id: late.id } });
  const before = late.got.length;
  check('kicked manager cannot chat', !!(await late.say('let me back')).error);
  await host.say('after the kick');
  await wait(100);
  check('kicked manager receives nothing', late.got.length === before);
  check('kicked manager cannot rejoin', !!(await late.join(code)).error);

  await wait(6100);
  check('limit clears after a few seconds', (await bob.say('back again')).ok);
  check('chat is not in the game state', !!host.state && !JSON.stringify(host.state).includes('back again') && !('chat' in host.state));
}

main().catch((e) => { failed++; console.error('FAIL', e.message); }).finally(() => {
  for (const s of socks) s.close();
  server.removeAllListeners('exit');
  server.kill();
  console.log(failed ? `${failed} failed` : 'All chat checks passed');
  process.exit(failed ? 1 : 0);
});
