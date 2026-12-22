// Accounts in Community Notify (FORUM_MEMBERS, server/members.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startHub, notifyPath } = require('./hub.cjs');
const { accountsOf, toHubAccount } = require('../server/members');

const skip = !notifyPath && 'community-notify is not next to this repository';
const ID = 'mariaAccountId00001';
const OTHER = 'otherAccountId00002';
const MARIA = { name: 'Maria', email: 'maria@example.org', emailVerified: true, verified: true, subs: ['abc123'], allTopics: true, created: '2026-10-01T00:00:00.000Z' };

function subscription() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: 'https://fcm.googleapis.com/fcm/send/' + crypto.randomBytes(8).toString('hex'),
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}
function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-members-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return require(path.join(notifyPath, 'lib/store.js')).createStore(dir);
}

test('the map: looks, writes, lists and forgets like the hub’s own', { skip }, (t) => {
  const store = tempStore(t);
  const accounts = accountsOf(store);
  assert.deepEqual(Object.keys(accounts), []);
  accounts[ID] = { ...MARIA, xid: 'web:1', closedFollows: ['old1'], whatsapp: '15550000000', whatsappVerified: true };
  assert.deepEqual(Object.keys(accounts), [ID]);
  assert.ok(Object.hasOwn(accounts, ID) && ID in accounts);
  for (const id of ['__proto__', 'constructor', 'toString', '', undefined, 'nobodyHasThisId00']) assert.equal(accounts[id], undefined, String(id));
  const a = accounts[ID];
  assert.equal(accounts[ID], a, 'one object per account');
  assert.equal(store.findByEmail('maria@example.org'), ID);
  assert.deepEqual(store.get(ID).topics.sort(), ['forum-abc123', 'forum-all']);
  a.subs = [...a.subs, 'def456'];
  a.allTopics = false;
  assert.deepEqual(a.subs, ['abc123', 'def456']);
  assert.deepEqual(store.subscribers('forum-def456'), [ID]);
  assert.throws(() => a.subs.push('ghi789'), TypeError, 'a change that would be lost is loud');
  // Another part of the site follows a topic of its own: not the forum's to touch.
  store.get(ID).topics.push('calendar-weekly');
  a.subs = [];
  assert.deepEqual(store.get(ID).topics, ['calendar-weekly']);
  // Email off, then on again.
  a.email = null; a.emailVerified = false;
  assert.equal(store.findByEmail('maria@example.org'), null);
  assert.equal(a.channel, 'whatsapp');
  a.email = 'new@example.org';
  assert.equal(a.emailVerified, false);
  assert.equal(store.findByEmail('new@example.org'), null, 'not before it is confirmed');
  a.emailVerified = true;
  assert.equal(store.findByEmail('new@example.org'), ID);
  assert.equal(a.channel, 'email');
  assert.equal(a.contact, 'new@example.org');
  assert.deepEqual(toHubAccount(a), {
    name: 'Maria', email: 'new@example.org', emailVerified: true, verified: true, subs: [], allTopics: false, created: MARIA.created,
    devices: [], removedDevices: [], channel: 'email', contact: 'new@example.org', xid: 'web:1', closedFollows: ['old1'], whatsapp: '15550000000', whatsappVerified: true,
  });
  delete accounts[ID];
  assert.equal(accounts[ID], undefined);
  assert.equal(store.findByEmail('new@example.org'), null);
});

test('one account, both ways in: the forum’s page and Community Notify’s', { skip }, async (t) => {
  const hub = await startHub(t, { members: true, outboxMail: true, state: { webAccounts: { [ID]: MARIA } } });
  assert.equal((await fetch(hub.base + '/public/members/')).status, 200);
  const auth = { Authorization: `Bearer ${ID}` };
  const seen = await (await fetch(hub.base + '/public/members/api/account', { headers: auth })).json();
  assert.equal(seen.email, 'maria@example.org');
  assert.deepEqual(seen.topics.sort(), ['forum-abc123', 'forum-all']);

  // A device added on the forum shows there; one key pair serves both.
  const sub = subscription();
  const added = await (await hub.post('/public/push', { accountId: ID, subscription: sub })).json();
  assert.equal(added.devices.length, 1);
  assert.equal((await (await fetch(hub.base + '/public/members/api/account', { headers: auth })).json()).devices[0].id, added.deviceId);
  const { publicKey } = await (await fetch(hub.base + '/public/members/api/config')).json();
  assert.equal(publicKey, (await (await fetch(hub.base + '/public/push-key')).json()).publicKey);

  // Signing in there with the same address gives the same account.
  const origin = { Origin: hub.base };
  const asked = await (await hub.post('/public/members/api/signin', { email: 'maria@example.org' }, origin)).json();
  const code = /(\d{3}) (\d{3})/.exec(hub.mails().at(-1).text);
  const back = await (await hub.post('/public/members/api/signin-complete', { id: asked.id, code: code[1] + code[2] }, origin)).json();
  assert.equal(back.accountId, ID);

  // An account made there is one here.
  const second = await (await hub.post('/public/members/api/signin', { email: 'neil@example.org' }, origin)).json();
  const c2 = /(\d{3}) (\d{3})/.exec(hub.mails().at(-1).text);
  const neil = await (await hub.post('/public/members/api/signin-complete', { id: second.id, code: c2[1] + c2[2] }, origin)).json();
  const followed = await hub.post('/public/subscribe', { accountId: neil.accountId, zinvite: 'abc123' });
  assert.deepEqual(await followed.json(), { ok: true, subs: ['abc123'] });
  assert.equal(hub.readState().webAccounts[neil.accountId].email, 'neil@example.org');
  const file = JSON.parse(fs.readFileSync(path.join(hub.dir, 'state.json'), 'utf8'));
  assert.equal(file.webAccounts, undefined, 'accounts are in one place');
  assert.equal(file.accountsIn, 'members');
});

test('someone who turned all email off there gets no forum email, and can still sign in', { skip }, async (t) => {
  const polis = (req) => (req.method === 'POST' && req.url === '/api/v3/conversations' ? [200, { conversation_id: 'new123' }] : [200, []]);
  const hub = await startHub(t, { members: true, outboxMail: true, polis, state: { webAccounts: {
    [ID]: MARIA, [OTHER]: { ...MARIA, name: 'Olga', email: 'olga@example.org' },
  } } });
  const off = await hub.post('/public/members/api/account', { emailOn: false }, { Authorization: `Bearer ${ID}`, Origin: hub.base });
  assert.equal(off.status, 200);
  assert.equal((await hub.post('/public/create', { topic: 'Sidewalk on Main Street' })).status, 200);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(hub.mails().map((m) => m.to), ['olga@example.org']);
  assert.equal((await hub.post('/public/signin', { email: 'maria@example.org' })).status, 200);
  assert.equal(hub.mails().at(-1).to, 'maria@example.org');
});

test('folding a phone-only account in keeps devices, follows and other parts’ data', { skip }, async (t) => {
  const hub = await startHub(t, { members: true, outboxMail: true, state: { webAccounts: { [ID]: { ...MARIA, allTopics: false } } } });
  const sub = subscription();
  const phone = await (await hub.post('/public/push', { subscription: sub, zinvite: 'def456' })).json();
  const asked = await (await hub.post('/public/signin', { email: 'maria@example.org' })).json();
  const code = /(\d{3}) (\d{3})/.exec(hub.mails().at(-1).text);
  const back = await (await hub.post('/public/signin-complete', { id: asked.id, code: code[1] + code[2], previousAccountId: phone.accountId })).json();
  assert.equal(back.accountId, ID);
  assert.deepEqual(back.subs, ['abc123', 'def456']);
  assert.equal(back.devices.length, 1);
  assert.deepEqual(Object.keys(hub.readState().webAccounts), [ID]);
});

test('phone notifications off on the admin page counts on Community Notify’s routes too', { skip }, async (t) => {
  const hub = await startHub(t, { members: true, state: { settings: { push: false } } });
  assert.equal((await hub.post('/public/members/api/push', { subscription: subscription() }, { Origin: hub.base })).status, 403);
});

test('the hub refuses to start with accounts in two places, or in none', { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-twice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(startHub(t, { members: false, state: { webAccounts: { [ID]: MARIA } }, env: { FORUM_MEMBERS: notifyPath } }), /still holds 1 accounts/);
  await assert.rejects(startHub(t, { members: false, state: { accountsIn: 'members' } }), /FORUM_MEMBERS is off/);
  await assert.rejects(startHub(t, { members: false, state: { accountsIn: 'members', accountsMoved: '2026-12-22' }, env: { FORUM_MEMBERS: notifyPath, FORUM_MEMBERS_DIR: dir } }), /that store is empty/);
});

test('sign-in links open the discussions page, wherever the site has it', async (t) => {
  const site = path.join(os.tmpdir(), `forum-site-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(site, JSON.stringify({ paths: { discussions: '/discussions' } }));
  t.after(() => fs.rmSync(site, { force: true }));
  const hub = await startHub(t, { outboxMail: true, env: { FORUM_SITE_CONFIG: site } });
  assert.equal((await hub.post('/public/signin', { email: 'maria@example.org' })).status, 200);
  assert.ok(hub.mails()[0].text.includes(`${hub.base}/discussions?signin=`));
});
