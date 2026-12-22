// The automatic updates and their switches (admin Settings → Notifications).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startWithPetitions: startHub, petitionsPath } = require('./hub.cjs');

const OPEN = { conversation_id: 'abc123', topic: 'Pigeons in the park', is_active: true, created: 2 };
const LISTED = [{ tid: 1, txt: 'Feed them in one spot' }, { tid: 2, txt: 'Add a fountain' }, { tid: 3, txt: 'Feed them less' }];
const GONE = { conversation_id: 'gone1', topic: 'The old bridge', is_active: false };
const fakePolis = (req) => {
  if (req.method === 'POST' && req.url === '/api/v3/conversations') return [200, { conversation_id: 'new123' }];
  if (req.url === '/api/v3/conversations?conversation_id=gone1') return [200, GONE];
  if (req.url.startsWith('/api/v3/conversations')) return [200, [OPEN]];
  if (req.url.startsWith('/api/v3/participationInit')) {
    return [200, { auth: { token: 'tok' }, ptpt: { pid: 7 },
      nextComment: { tid: 2, txt: 'Add a fountain', remaining: 1, total: 3 }, votes: [] }];
  }
  // What residents can see (Polis leaves out what's hidden or waiting).
  if (req.url.startsWith('/api/v3/comments')) return [200, LISTED];
  return [200, {}];
};

function device() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { id: crypto.randomBytes(6).toString('hex'), endpoint: 'https://fcm.googleapis.com/fcm/send/' + crypto.randomBytes(8).toString('hex'),
    p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url'), platform: 'android' };
}

// Maria follows an open topic with new statements and one that has closed
// since; Dev follows everything new.
function state(settings) {
  return {
    settings,
    knownActiveTopics: { abc123: OPEN.topic, gone1: 'The old bridge' },
    seenStatements: { abc123: [1] },
    webAccounts: {
      mariaAccount00001: { name: 'Maria', email: 'maria@example.org', emailVerified: true, verified: true, subs: ['abc123', 'gone1'],
        devices: [device()], xid: 'web:' + crypto.randomUUID(), created: '2026-10-01T00:00:00.000Z' },
      devAccount0000001: { name: 'Dev', email: 'dev@example.org', emailVerified: true, verified: true, subs: [], allTopics: true,
        devices: [device()], created: '2026-10-02T00:00:00.000Z' },
    },
  };
}

const start = (t, settings, st = state(settings)) => startHub(t, { state: st, polis: fakePolis, env: { POLIS_TEST_FIRST_RUN_MS: '150' } });
const until = async (hub, done) => {
  for (let i = 0; i < 60 && !done(hub.readState()); i++) await new Promise((r) => setTimeout(r, 50));
};
// The checker has run: the closed topic is gone from Maria's follows.
const checked = (hub) => until(hub, (s) => !s.webAccounts.mariaAccount00001.subs.includes('gone1'));
const settle = () => new Promise((r) => setTimeout(r, 300));
const subjects = (hub) => hub.mails().map((m) => `${m.to} ${m.subject}`).sort();
const newTopic = (hub) => hub.post('/public/create', { topic: 'Sidewalk on Main Street', description: 'Should the town build one?', statements: [] });
const newPetition = (hub) => hub.post('/public/petition-create', { accountId: 'mariaAccount00001', title: 'Light the Main Street crossing',
  body: 'We ask the Town Board to put a streetlight at the Main Street crossing before winter.', target: 'The Town Board' });

test('by default every kind of update goes out, by notification and email', { skip: !petitionsPath && 'community-petitions is not next to this repository' }, async (t) => {
  const hub = await start(t, {});
  await checked(hub);
  await settle();
  assert.deepEqual(subjects(hub), [
    'maria@example.org 2 new statements to vote on: Pigeons in the park',
    'maria@example.org 2 statements waiting for your vote',
    'maria@example.org Topic closed — results: The old bridge',
  ]);
  assert.equal(hub.pushes().length, 3);
  assert.equal((await newTopic(hub)).status, 200);
  assert.equal((await newPetition(hub)).status, 200);
  await settle();
  assert.ok(hub.mails().some((m) => m.to === 'dev@example.org' && m.subject === 'New topic: Sidewalk on Main Street — Community Forum'));
  assert.ok(hub.mails().some((m) => m.to === 'dev@example.org' && m.subject === 'New petition: Light the Main Street crossing'));
  assert.equal(hub.pushes().length, 5);
});

test('"Send updates" off: nothing goes out, and nothing piles up for later', async (t) => {
  const hub = await start(t, { notify: false });
  await checked(hub);
  assert.equal((await newTopic(hub)).status, 200);
  assert.equal((await newPetition(hub)).status, 200);
  await settle();
  assert.deepEqual(hub.mails(), []);
  assert.deepEqual(hub.pushes(), []);
  const s = hub.readState();
  assert.deepEqual(s.webAccounts.mariaAccount00001.subs, ['abc123'], 'a closed topic still drops its followers');
  assert.deepEqual(s.seenStatements.abc123, [1, 2, 3], 'statements that came in while paused are not announced later');
  assert.equal(s.nudgeLog._lastSweep, undefined, 'the weekly sweep did not run');
});

test('one kind off stops only that kind', { skip: !petitionsPath && 'community-petitions is not next to this repository' }, async (t) => {
  const hub = await start(t, { notifyClosed: false, notifyReminder: false, notifyTopics: false });
  await checked(hub);
  assert.equal((await newTopic(hub)).status, 200);
  assert.equal((await newPetition(hub)).status, 200);
  await settle();
  assert.deepEqual(subjects(hub), [
    'dev@example.org New petition: Light the Main Street crossing',
    'maria@example.org 2 new statements to vote on: Pigeons in the park',
  ]);
});

test('phone notifications off: email only, no new devices, and devices already on are kept', async (t) => {
  const hub = await start(t, { push: false });
  await checked(hub);
  await settle();
  assert.deepEqual(hub.pushes(), []);
  assert.equal(hub.mails().length, 3, 'email carries on');
  assert.equal((await (await fetch(hub.base + '/public/settings')).json()).push, false);

  const fresh = device();
  const sub = (d) => ({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } });
  const refused = await hub.post('/public/push', { subscription: sub(fresh) });
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /Use email instead/);
  const maria = hub.readState().webAccounts.mariaAccount00001.devices[0];
  assert.equal((await hub.post('/public/push', { subscription: sub(maria), accountId: 'mariaAccount00001' })).status, 200, 'a device already on may refresh');
  assert.equal(hub.readState().webAccounts.mariaAccount00001.devices.length, 1);
  await settle();
  assert.deepEqual(hub.pushes(), [], 'and is not welcomed again');
});

test('ids like __proto__ name no account, so nobody can add a device to everyone', async (t) => {
  const hub = await start(t, {});
  const attacker = device();
  const sub = { endpoint: attacker.endpoint, keys: { p256dh: attacker.p256dh, auth: attacker.auth } };
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.equal((await hub.post('/public/push', { subscription: sub, accountId: id, xid: 'web:' + crypto.randomUUID() })).status, 404, id);
    assert.equal((await fetch(`${hub.base}/public/account?account=${id}`)).status, 404, id);
  }
  // Dev follows everything new; an email-only resident must not inherit a device.
  await checked(hub);
  await settle();
  const before = hub.pushes().length;
  await hub.post('/public/account', { name: 'Ann', channel: 'email', contact: 'ann@example.org', allTopics: true });
  assert.equal((await newTopic(hub)).status, 200);
  await settle();
  assert.deepEqual(hub.pushes().slice(before).map((p) => p.endpoint), [hub.readState().webAccounts.devAccount0000001.devices[0].endpoint]);
});

const stillOpen = { ...GONE, is_active: true };
for (const [name, answer] of [
  ['Polis not answering', () => [500, { error: 'polis_err' }]],
  ['Polis answering with an empty list', (url) => [200, url.endsWith('=gone1') ? stillOpen : url.endsWith('=abc123') ? OPEN : []]],
  ['a topic renamed to a title the forum hides', () => [200, [{ ...OPEN, topic: 'Testing the water fountains' }, stillOpen]]],
]) {
  test(`${name} is not a topic closing`, async (t) => {
    const hub = await startHub(t, {
      state: state({}),
      polis: (req, body) => (req.method === 'GET' && req.url.startsWith('/api/v3/conversations') ? answer(req.url) : fakePolis(req, body)),
      env: { POLIS_TEST_FIRST_RUN_MS: '150' },
    });
    for (let i = 0; i < 60 && !hub.calls.some((c) => c.url.startsWith('/api/v3/conversations')); i++) await new Promise((r) => setTimeout(r, 50));
    await settle();
    assert.ok(hub.calls.some((c) => c.url.startsWith('/api/v3/conversations')), 'the checker ran');
    assert.deepEqual(hub.mails().filter((m) => /closed/i.test(m.subject)), []);
    assert.deepEqual(hub.readState().webAccounts.mariaAccount00001.subs, ['abc123', 'gone1'], 'follows kept');
    assert.doesNotMatch(hub.log(), /Topic closed/);
  });
}

test('the first statements in a topic that started with none are announced', async (t) => {
  const s = state({ notifyReminder: false });
  s.knownActiveTopics = { abc123: OPEN.topic };
  s.webAccounts.mariaAccount00001.subs = ['abc123'];
  s.seenStatements = { abc123: [] };
  const hub = await start(t, null, s);
  await until(hub, (st) => st.seenStatements.abc123.length === 3);
  await settle();
  assert.deepEqual(subjects(hub), ['maria@example.org 3 new statements to vote on: Pigeons in the park']);
  assert.equal(hub.readState().conversationCommentCounts.abc123, 3, 'the topic card’s count');
});

// Seen: 1, 2 and 4. Listed now: 1, 2, 3 and 4 — 4 is back after a hide or a
// review switch, 3 has never been shown.
test('only statements never shown before are announced, and the alert quotes those', async (t) => {
  const s = state({ notifyReminder: false });
  s.knownActiveTopics = { abc123: OPEN.topic };
  s.webAccounts.mariaAccount00001.subs = ['abc123'];
  s.seenStatements = { abc123: [1, 2, 4] };
  const hub = await startHub(t, {
    state: s,
    polis: (req, body) => (req.url === '/api/v3/comments?conversation_id=abc123'
      ? [200, [...LISTED, { tid: 4, txt: 'Back after a hide' }]] : fakePolis(req, body)),
    env: { POLIS_TEST_FIRST_RUN_MS: '150' },
  });
  await until(hub, (st) => st.seenStatements.abc123.length === 4);
  await settle();
  const mail = hub.mails().filter((m) => /new statement/.test(m.subject));
  assert.deepEqual(mail.map((m) => m.subject), ['1 new statement to vote on: Pigeons in the park']);
  assert.match(mail[0].text, /"Feed them less"/);
  assert.doesNotMatch(mail[0].text, /Back after a hide|Add a fountain/);
  assert.ok(hub.calls.some((c) => c.url === '/api/v3/comments?conversation_id=abc123'), 'the list residents see, not the moderation list');
});

test('one topic Polis can’t list waits for the next check; the others are still announced', async (t) => {
  const OTHER = { conversation_id: 'def456', topic: 'A year-round farmers market?', is_active: true, created: 3 };
  const s = state({ notifyReminder: false });
  s.knownActiveTopics = { abc123: OPEN.topic, def456: OTHER.topic };
  s.webAccounts.mariaAccount00001.subs = ['abc123', 'def456'];
  s.seenStatements = { abc123: [1], def456: [1] };
  const hub = await startHub(t, {
    state: s,
    polis: (req, body) => {
      if (req.method === 'GET' && req.url.startsWith('/api/v3/conversations?include')) return [200, [OPEN, OTHER]];
      if (req.url === '/api/v3/comments?conversation_id=abc123') return [500, { error: 'polis_err' }];
      return fakePolis(req, body);
    },
    env: { POLIS_TEST_FIRST_RUN_MS: '150' },
  });
  await until(hub, (st) => st.seenStatements.def456.length === 3);
  await settle();
  assert.deepEqual(hub.readState().seenStatements.abc123, [1]);
  assert.deepEqual(hub.mails().filter((m) => /new statement/.test(m.subject)).map((m) => m.subject), ['2 new statements to vote on: A year-round farmers market?']);
  assert.match(hub.log(), /abc123 not listed \(500\)/);
});

test('a topic never looked at is learned, announcing nothing', async (t) => {
  const s = state({ notifyReminder: false });
  delete s.seenStatements;
  s.knownActiveTopics = { abc123: OPEN.topic };
  s.webAccounts.mariaAccount00001.subs = ['abc123'];
  const hub = await start(t, null, s);
  await until(hub, (st) => ((st.seenStatements || {}).abc123 || []).length === 3);
  await settle();
  assert.deepEqual(hub.mails().filter((m) => /new statement/.test(m.subject)), []);
});

test('statements after a new topic’s starting ones are news, even before the first check', async (t) => {
  let tid = 10;
  const s = state({ notifyReminder: false });
  s.webAccounts.devAccount0000001.allTopics = false;
  s.webAccounts.devAccount0000001.subs = [];
  let made = false;
  const hub = await startHub(t, {
    state: s,
    polis: (req, body) => {
      if (req.method === 'POST' && req.url === '/api/v3/conversations') { made = true; return [200, { conversation_id: 'new123' }]; }
      if (req.method === 'POST' && req.url === '/api/v3/comments') return [200, { tid: tid++ }];
      if (req.method === 'GET' && req.url.startsWith('/api/v3/conversations?include')) {
        return [200, [OPEN, ...(made ? [{ conversation_id: 'new123', topic: 'Sidewalk on Main Street', is_active: true }] : [])]];
      }
      if (req.url === '/api/v3/comments?conversation_id=new123') return [200, [{ tid: 10, txt: 'Yes' }, { tid: 11, txt: 'No' }, { tid: 12, txt: 'Only near the school' }]];
      return fakePolis(req, body);
    },
    env: { POLIS_TEST_FIRST_RUN_MS: '1200' },
  });
  const r = await (await hub.post('/public/create', { topic: 'Sidewalk on Main Street', statements: ['Yes, build it', 'No, leave it'] })).json();
  await hub.post('/public/subscribe', { accountId: 'devAccount0000001', zinvite: r.zinvite });
  assert.deepEqual(hub.readState().seenStatements.new123, [10, 11]);
  await until(hub, (st) => st.seenStatements.new123.length === 3);
  await settle();
  const mail = hub.mails().filter((m) => m.to === 'dev@example.org' && /new statement/.test(m.subject));
  assert.deepEqual(mail.map((m) => m.subject), ['1 new statement to vote on: Sidewalk on Main Street']);
});

test('a closed topic’s followers are set aside, and follow it again when it reopens', async (t) => {
  const s = state({ notifyReminder: false });
  delete s.knownActiveTopics.abc123; // closed when the hub last looked
  s.webAccounts.mariaAccount00001.subs = ['gone1'];
  s.webAccounts.mariaAccount00001.closedFollows = ['abc123'];
  s.webAccounts.devAccount0000001.closedFollows = ['abc123'];
  delete s.seenStatements.abc123; // forgotten when it closed
  const hub = await start(t, null, s);
  await until(hub, (st) => st.webAccounts.mariaAccount00001.subs.includes('abc123'));
  await settle();
  const st = hub.readState();
  assert.deepEqual(st.webAccounts.mariaAccount00001.subs, ['abc123'], 'back on the reopened topic, off the closed one');
  assert.deepEqual(st.webAccounts.mariaAccount00001.closedFollows, ['gone1'], 'set aside in case it reopens');
  assert.deepEqual(st.webAccounts.devAccount0000001.subs, ['abc123']);
  assert.deepEqual(hub.mails().filter((m) => /new statement/.test(m.subject)), [], 'nothing announced for the reopening');

  // Unsubscribing from everything leaves nothing to come back.
  await hub.post('/public/unsubscribe', { accountId: 'mariaAccount00001', all: true });
  assert.deepEqual(hub.readState().webAccounts.mariaAccount00001.closedFollows, []);
});

test('the pages are told when updates are paused, and Polis’s own page which topics hide results', async (t) => {
  const s = state({ notifyStatements: false });
  s.topicSettings = { abc123: { results: false } };
  const hub = await start(t, null, s);
  assert.equal((await (await fetch(hub.base + '/public/settings')).json()).updates, false);
  const sw = async (z) => (await (await fetch(`${hub.base}/public/topic-switches?z=${z}`)).json()).results;
  assert.equal(await sw('abc123'), false);
  assert.equal(await sw('def456'), true);
  assert.equal(await sw('__proto__'), true);
});

test('hidden results still count as votes: a creator can’t remove a topic others have voted on', async (t) => {
  const s = state({});
  s.topicSettings = { abc123: { results: false } };
  s.communityTopics = { abc123: { accountId: 'mariaAccount00001', created: new Date(Date.now() - 2 * 3600000).toISOString() } };
  const hub = await startHub(t, {
    state: s,
    polis: (req, body) => {
      if (req.url.includes('moderation=true')) return [200, [{ tid: 1, txt: 'Feed them less', mod: 1, count: 5, agree_count: 5 }]];
      if (req.url.startsWith('/api/v3/participation?')) return [200, {}];
      return fakePolis(req, body);
    },
  });
  const r = await hub.post('/public/topic-remove', { accountId: 'mariaAccount00001', zinvite: 'abc123' });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /5 votes/);
  assert.equal((await fetch(`${hub.base}/public/results?z=abc123`)).status, 403, 'and residents still can’t see them');
});
