// Starts the real hub on a free port with its own state directory and a fake
// Polis upstream. `polis(req, body)` returns [status, json] for each upstream call.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

async function freePort() {
  const s = http.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// FORUM_TEST_MEMBERS=1: the same tests with the accounts in Community Notify.
let notifyPath = null;
for (const p of [process.env.FORUM_TEST_NOTIFY, path.join(__dirname, '..', '..', 'community-notify')]) {
  if (p && fs.existsSync(path.join(p, 'index.js'))) { notifyPath = path.resolve(p); break; }
}
const MEMBERS = process.env.FORUM_TEST_MEMBERS === '1';
if (MEMBERS && !notifyPath) throw new Error('FORUM_TEST_MEMBERS=1 needs community-notify next to this repository, or FORUM_TEST_NOTIFY');

// Puts a state's accounts where the hub will look for them.
function placeState(statePath, membersDir, state) {
  const { createStore } = require(path.join(notifyPath, 'lib/store.js'));
  const { accountsOf } = require('../server/members');
  const store = createStore(membersDir);
  const accounts = accountsOf(store);
  for (const [id, a] of Object.entries(state.webAccounts || {})) {
    assertId(id);
    accounts[id] = a;
  }
  store.save();
  store.flush();
  const { webAccounts, ...rest } = state;
  fs.writeFileSync(statePath, JSON.stringify({ ...rest, accountsIn: 'members' }));
}
function assertId(id) {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throw new Error(`test account id "${id}" is too short for Community Notify`);
}

async function startHub(t, { state = {}, env = {}, polis = () => [200, {}], outboxMail = false, members = MEMBERS } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-hub-'));
  const statePath = path.join(dir, 'state.json');
  const keyPath = path.join(dir, 'jwt.pem');
  fs.writeFileSync(keyPath, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const membersDir = path.join(dir, 'members');
  if (members) placeState(statePath, membersDir, state);
  else fs.writeFileSync(statePath, JSON.stringify(state));
  const calls = [];
  const upstream = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(data || '{}'); } catch {}
      calls.push({ method: req.method, url: req.url, body, headers: req.headers });
      const [status, json] = polis(req, body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const outbox = path.join(dir, 'outbox.jsonl');
  const mailOutbox = path.join(dir, 'mail.jsonl');
  const child = spawn(process.execPath, [path.resolve(__dirname, '../server/polis-server.js')], {
    env: {
      ...process.env, PORT: String(port), STATE_FILE: statePath, POLIS_JWT_KEY: keyPath,
      POLIS_PETITIONS_DIR: path.join(dir, 'petitions'), IP_SALT_FILE: path.join(dir, 'salt'),
      POLIS_PUBLIC_URL: base, POLIS_API_URL: 'http://127.0.0.1:' + upstream.address().port,
      POLIS_PUSH_TEST_OUTBOX: outbox, MAILGUN_API_KEY: '', MAILGUN_DOMAIN: '', POLIS_WHATSAPP: '',
      FORUM_PETITIONS: '', FORUM_CALENDAR: '', FORUM_SITE_CONFIG: '', POLIS_ADMIN_EMAILS: '',
      FORUM_MEMBERS: members ? notifyPath : '', FORUM_MEMBERS_DIR: membersDir,
      ...env,
      ...(outboxMail ? { POLIS_MAIL_TEST_OUTBOX: mailOutbox } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  t.after(async () => {
    child.kill();
    if (child.exitCode === null) await once(child, 'exit');
    await new Promise((r) => upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hub did not start:\n' + log)), 5000);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`hub exited ${code}:\n${log}`)); });
    child.stdout.on('data', () => { if (log.includes('listening on')) { clearTimeout(timer); resolve(); } });
  });
  const post = (route, body, headers = {}) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const readState = () => {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!members) return state;
    const { createStore } = require(path.join(notifyPath, 'lib/store.js'));
    const { accountsOf, toHubAccount } = require('../server/members');
    // A copy: this process must not touch the hub's own file.
    const copy = fs.mkdtempSync(path.join(dir, 'read-'));
    fs.copyFileSync(path.join(membersDir, 'notify-state.json'), path.join(copy, 'notify-state.json'));
    const accounts = accountsOf(createStore(copy));
    return { ...state, webAccounts: Object.fromEntries(Object.entries(accounts).map(([id, a]) => [id, toHubAccount(a)])) };
  };
  // What a program on this machine sends to use the hub's local routes.
  const local = { 'X-Forum-Local-Key': fs.readFileSync(path.join(dir, 'local-key'), 'utf8') };
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const pushes = () => lines(outbox);
  const mails = () => lines(mailOutbox);
  return { base, post, readState, pushes, mails, calls, local, log: () => log, dir, members, mailbox: mailOutbox, child };
}

// With the petitions plug-in when it is there, and emails kept in a file.
let petitionsPath = null;
for (const p of [process.env.FORUM_TEST_PETITIONS, path.join(__dirname, '..', '..', 'community-petitions')]) {
  if (p && fs.existsSync(path.join(p, 'index.js'))) { petitionsPath = path.resolve(p); break; }
}
const startWithPetitions = (t, options = {}) => startHub(t, {
  outboxMail: true, ...options, env: { FORUM_PETITIONS: petitionsPath || '', ...options.env },
});

module.exports = { startHub, startWithPetitions, notifyPath, petitionsPath };
