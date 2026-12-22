// bin/move-accounts.js: the accounts of an existing forum into Community Notify, and back.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { notifyPath } = require('./hub.cjs');
const push = require('../server/push');

const skip = !notifyPath && 'community-notify is not next to this repository';
const TOOL = path.join(__dirname, '..', 'bin', 'move-accounts.js');

const device = (n) => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${n}`;
  return { id: crypto.createHash('sha256').update(endpoint).digest('base64url').slice(0, 12), endpoint, created: '2026-10-01T00:00:00.000Z',
    p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url'), platform: 'android' };
};
const id = (n) => `account${String(n).padStart(15, '0')}`;

function forum(t, change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-move-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = path.join(dir, 'old');
  fs.mkdirSync(path.join(old, 'petitions/uploads/p1'), { recursive: true });
  const created = '2026-10-01T00:00:00.000Z';
  const state = {
    webAccounts: {
      [id(1)]: { name: 'Maria Secretname', email: 'maria@example.org', emailVerified: true, verified: true, subs: ['abc123', 'def456'], closedFollows: ['old1'], allTopics: true, xid: 'web:1', devices: [device('a'), device('b')], created },
      [id(2)]: { name: 'Neil', email: 'neil@example.org', emailVerified: false, verified: true, subs: ['abc123'], devices: [device('c')], removedDevices: [crypto.randomBytes(9).toString('base64url')], created },
      [id(3)]: { name: 'Old', channel: 'email', contact: 'old@example.org', subs: [] },
      [id(4)]: { name: 'Empty', email: null, verified: false, subs: [], created },
    },
    admins: { 'clerk@example.org': { added: created } }, adminSessions: { hash1: { email: 'clerk@example.org' } },
    topicSlugs: { pigeons: 'abc123' }, settings: { push: true }, somethingNew: { kept: [1, 2, 3] },
  };
  change(state, old);
  fs.writeFileSync(path.join(old, 'voting-state.json'), JSON.stringify(state));
  push.createPush({ keyFile: path.join(old, 'vapid.json'), subject: 'https://forum.example.org' });
  for (const f of ['link-secret', 'ip-salt']) fs.writeFileSync(path.join(old, f), crypto.randomBytes(32).toString('hex'));
  fs.writeFileSync(path.join(old, 'petitions/petitions.json'), JSON.stringify({ petitions: { p1: {} }, signatures: { p1: [{ id: 's1', email: 'a@example.org' }, { id: 's2' }] } }));
  fs.writeFileSync(path.join(old, 'petitions/uploads/p1/s1.png'), crypto.randomBytes(64));
  const run = (cmd, ...args) => {
    const r = spawnSync(process.execPath, [TOOL, cmd, ...args], { encoding: 'utf8' });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const source = ['--state', path.join(old, 'voting-state.json'), '--notify', notifyPath || ''];
  return { dir, old, state, run, source, to: path.join(dir, 'new'), before: bytes(old) };
}
function bytes(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f).toString('base64')]));
}

test('dry run, move, check, move again, roll back', { skip }, (t) => {
  const f = forum(t);
  const plan = f.run('plan', ...f.source);
  assert.equal(plan.code, 0, plan.text);
  assert.deepEqual(fs.readdirSync(f.dir), ['old'], 'a dry run writes nothing');

  const moved = f.run('apply', ...f.source, '--to', f.to);
  assert.equal(moved.code, 0, moved.text);
  assert.match(moved.text, /accounts +4 +4\n/);
  assert.match(moved.text, /devices +3 +3\n/);
  assert.match(moved.text, /signatures +2 +2\n/);
  for (const r of [plan, moved]) assert.doesNotMatch(r.text, /example\.org|Secretname|account0/, 'counts only');
  assert.deepEqual(bytes(f.old), f.before);
  const now = bytes(f.to);
  for (const name of ['link-secret', 'ip-salt', 'petitions/petitions.json', 'petitions/uploads/p1/s1.png']) assert.equal(now[name], f.before[name], name);
  assert.equal(now['members/vapid.json'], f.before['vapid.json']);
  const state = JSON.parse(fs.readFileSync(path.join(f.to, 'voting-state.json'), 'utf8'));
  assert.equal(state.webAccounts, undefined);
  assert.deepEqual(state.somethingNew, f.state.somethingNew, 'keys this tool has never heard of come along');
  assert.equal(fs.statSync(f.to).mode & 0o077, 0);
  for (const name of Object.keys(now)) assert.equal(fs.statSync(path.join(f.to, name)).mode & 0o077, 0, name);

  assert.equal(f.run('check', '--to', f.to).code, 0);
  const again = f.run('apply', ...f.source, '--to', f.to);
  assert.equal(again.code, 0);
  assert.match(again.text, /Nothing was changed/);
  assert.deepEqual(bytes(f.to), now, 'a second run is no run');

  const back = f.run('rollback', '--to', f.to);
  assert.equal(back.code, 0, back.text);
  assert.ok(!fs.existsSync(f.to));
  assert.deepEqual(bytes(f.old), f.before);
  assert.equal(f.run('apply', ...f.source, '--to', f.to).code, 0, 'and it can be moved again');
});

test('export brings everything back in the old layout', { skip }, (t) => {
  const f = forum(t);
  assert.equal(f.run('apply', ...f.source, '--to', f.to).code, 0);
  const out = path.join(f.dir, 'back');
  const r = f.run('export', '--to', f.to, '--out', out);
  assert.equal(r.code, 0, r.text);
  const back = JSON.parse(fs.readFileSync(path.join(out, 'voting-state.json'), 'utf8'));
  assert.equal(back.accountsIn, undefined);
  assert.deepEqual(Object.keys(back.webAccounts).sort(), Object.keys(f.state.webAccounts).sort());
  const one = back.webAccounts[id(1)];
  assert.equal(one.email, 'maria@example.org');
  assert.deepEqual(one.closedFollows, ['old1']);
  assert.deepEqual(one.devices.map((d) => d.auth), f.state.webAccounts[id(1)].devices.map((d) => d.auth));
  assert.equal(back.webAccounts[id(2)].emailVerified, false);
  assert.equal(bytes(out)['vapid.json'], f.before['vapid.json']);
});

test('stops, leaving nothing behind, when anything would be lost', { skip }, (t) => {
  const cases = [
    [/second account/, (s) => { s.webAccounts[id(2)].email = 'MARIA@example.org'; s.webAccounts[id(2)].emailVerified = true; }],
    [/no browser can use/, (s) => { s.webAccounts.short = { name: 'x', subs: [], verified: true }; }],
    [/malformed or on two accounts/, (s) => { s.webAccounts[id(2)].devices = [s.webAccounts[id(1)].devices[0]]; }],
    [/can’t exist/, (s) => { s.webAccounts[id(1)].subs.push('no such/topic'); }],
    [/no accounts/, (s) => { delete s.webAccounts; }],
  ];
  for (const [why, change] of cases) {
    const f = forum(t, change);
    for (const args of [['plan', ...f.source], ['apply', ...f.source, '--to', f.to]]) {
      const r = f.run(...args);
      assert.equal(r.code, 1, `${why} ${args[0]}`);
      assert.match(r.text, why);
      assert.doesNotMatch(r.text, /example\.org|Secretname/);
    }
    assert.deepEqual(fs.readdirSync(f.dir), ['old']);
    assert.deepEqual(bytes(f.old), f.before);
  }
  const f = forum(t);
  fs.rmSync(path.join(f.old, 'vapid.json'));
  assert.match(f.run('plan', ...f.source).text, /every phone would stop/);
});

test('rollback won’t lose what happened since, and won’t trust changed old data', { skip }, (t) => {
  const f = forum(t);
  assert.equal(f.run('apply', ...f.source, '--to', f.to).code, 0);
  const file = path.join(f.to, 'petitions/petitions.json');
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  p.signatures.p1.push({ id: 's3' });
  fs.writeFileSync(file, JSON.stringify(p));
  const no = f.run('rollback', '--to', f.to);
  assert.equal(no.code, 1);
  assert.match(no.text, /has changed since/);
  assert.ok(fs.existsSync(f.to));
  assert.equal(f.run('check', '--to', f.to).code, 1);
  fs.appendFileSync(path.join(f.old, 'voting-state.json'), ' ');
  assert.match(f.run('rollback', '--to', f.to, '--discard-new').text, /not what it was/);
  assert.match(f.run('apply', ...f.source, '--to', f.to).text, /made from other data/);
});
