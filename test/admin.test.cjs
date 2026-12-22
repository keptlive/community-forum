const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startWithPetitions: startHub, petitionsPath } = require('./hub.cjs');

const ADMIN = 'admin@example.org';

const fakePolis = (req) => {
  if (req.method === 'GET' && req.url.startsWith('/api/v3/conversations')) {
    return [200, [
      { conversation_id: 'abc123', topic: 'Pigeons in the park', description: 'Feed them or not?', is_active: true, strict_moderation: false, participant_count: 4, created: 2 },
      { conversation_id: 'old999', topic: 'An older closed topic', is_active: false, created: 1 },
    ]];
  }
  if (req.method === 'GET' && req.url.startsWith('/api/v3/comments')) {
    return [200, [
      { tid: 1, txt: 'Feed them less', mod: 0, created: 5, agree_count: 2 },
      { tid: 2, txt: 'Something rude', mod: -1, created: 6 },
    ]];
  }
  if (req.method === 'POST' && req.url === '/api/v3/conversations') return [200, { conversation_id: 'new123' }];
  if (req.method === 'POST' && req.url === '/api/v3/comments') return [200, { tid: 9 }];
  return [200, {}];
};

async function signIn(hub, email = ADMIN) {
  const r = await hub.post('/public/admin/login', { email });
  assert.equal(r.status, 200);
  const mail = hub.mails().filter((m) => m.to === email && /verify\?t=/.test(m.text)).at(-1);
  const token = mail.text.match(/verify\?t=([A-Za-z0-9_-]+)/)[1];
  // Opening the link (as a mail scanner would) only shows a button.
  const url = `${hub.base}/public/admin/verify?t=${token}`;
  for (let i = 0; i < 2; i++) {
    const page = await fetch(url, { redirect: 'manual' });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('set-cookie'), null);
    assert.match(await page.text(), /<form method="post" action="\/public\/admin\/verify\?t=/);
  }
  assert.equal((await fetch(url, { method: 'POST', redirect: 'manual' })).status, 403, 'the button posts from this site');
  const v = await fetch(url, { method: 'POST', redirect: 'manual', headers: { Origin: hub.base } });
  assert.equal(v.status, 303);
  assert.equal(v.headers.get('location'), '/admin');
  const cookie = v.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\/public\/admin/);
  const again = await fetch(url, { method: 'POST', redirect: 'manual', headers: { Origin: hub.base } });
  assert.equal(again.headers.get('location'), '/admin?link=expired', 'a link works once');
  const c = cookie.split(';')[0];
  return {
    cookie: c,
    get: (route) => fetch(`${hub.base}/public/admin/${route}`, { headers: { Cookie: c } }),
    post: (route, body) => hub.post(`/public/admin/${route}`, body, { Cookie: c, Origin: hub.base }),
  };
}

test('only listed addresses can sign in, and a mistyped one is told so', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  assert.equal((await fetch(`${hub.base}/public/admin/me`)).status, 401);
  const r = await hub.post('/public/admin/login', { email: 'someone@example.org' });
  assert.equal(r.status, 403);
  assert.equal(hub.mails().length, 0, 'no link for an unlisted address');
  const a = await signIn(hub);
  assert.deepEqual(await (await a.get('me')).json(), { email: ADMIN, owner: true });
  // Changes need this site as Origin, even with a good session.
  const change = (origin) => fetch(`${hub.base}/public/admin/settings`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: a.cookie, ...(origin ? { Origin: origin } : {}) }, body: '{"topics":false}' });
  assert.equal((await change(null)).status, 403);
  assert.equal((await change('https://evil.example')).status, 403);
  assert.equal(hub.readState().settings?.topics, undefined, 'nothing changed');
  const st = hub.readState();
  assert.equal(Object.keys(st.adminSessions).length, 1);
  assert.ok(!JSON.stringify(st.adminSessions).includes('forum_admin'), 'only a hash of the session is stored');
});

test('nobody can sign in when no admin addresses are set', async (t) => {
  const hub = await startHub(t, { polis: fakePolis });
  await hub.post('/public/admin/login', { email: ADMIN });
  assert.equal(hub.mails().length, 0);
});

test('switches: topic creation, sign-ups and statements are enforced on the server', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  const forged = await hub.post('/public/admin/settings', { topics: false }, { Cookie: 'forum_admin=x', Origin: hub.base });
  assert.equal(forged.status, 401);

  let s = await (await a.post('settings', { topics: false, signups: false })).json();
  assert.equal(s.settings.topics, false);
  assert.deepEqual(await (await fetch(`${hub.base}/public/settings`)).json(),
    { topics: false, statements: true, signups: false, petitions: true, signerComments: true, push: true, updates: true,
      modules: { petitions: !!petitionsPath, calendar: false } });
  assert.equal((await hub.post('/public/create', { topic: 'A topic that is long enough' })).status, 403);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/x1', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  assert.equal((await hub.post('/public/push', { subscription: sub })).status, 403, 'no new accounts while sign-ups are off');

  // Statements pass through to Polis untouched while allowed...
  const gate = (body) => fetch(`${hub.base}/_gate/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-External-Request': '1', Authorization: 'Bearer participant' }, body: JSON.stringify(body) });
  let g = await gate({ conversation_id: 'abc123', txt: 'Ban feeding entirely' });
  assert.equal(g.status, 200);
  assert.deepEqual(await g.json(), { tid: 9 });
  const passed = hub.calls.find((c) => c.method === 'POST' && c.url === '/api/v3/comments');
  assert.equal(passed.body.txt, 'Ban feeding entirely');
  // ...and stop for one topic, then for all.
  await a.post('topic', { zinvite: 'abc123', statementsOpen: false });
  assert.equal((await gate({ conversation_id: 'abc123', txt: 'x' })).status, 403);
  assert.equal((await gate({ conversation_id: 'other', txt: 'x' })).status, 200);
  await a.post('settings', { statements: false });
  assert.equal((await gate({ conversation_id: 'other', txt: 'x' })).status, 403);
  const writeType = hub.calls.find((c) => c.method === 'PUT' && c.body.write_type === 0);
  assert.equal(writeType.body.conversation_id, 'abc123', "Polis's own page is told too");

  // Review first goes to every open topic in Polis.
  s = await (await a.post('settings', { review: true })).json();
  assert.equal(s.applied.topics, 1);
  assert.ok(hub.calls.some((c) => c.method === 'PUT' && c.body.conversation_id === 'abc123' && c.body.strict_moderation === true));
  assert.ok(!hub.calls.some((c) => c.method === 'PUT' && c.body.conversation_id === 'old999'), 'closed topics untouched');
});

test('topics: list with waiting statements, moderate, results hidden, advanced settings, create', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  const { topics } = await (await a.get('topics')).json();
  assert.deepEqual(topics.map((x) => [x.zinvite, x.open]), [['abc123', true], ['old999', false]]);
  assert.equal(topics[0].statements, 1, 'hidden statements are not counted');

  const detail = await (await a.get('topic?z=abc123')).json();
  assert.equal(detail.statements.length, 2);
  assert.deepEqual(detail.advanced, { vis_type: false, importance_enabled: false }, 'only settings this install acts on');
  assert.equal(detail.polisPage, `${hub.base}/alpha/abc123`);

  assert.equal((await a.post('statement', { zinvite: 'abc123', tid: 1, mod: 1 })).status, 200);
  const put = hub.calls.find((c) => c.method === 'PUT' && c.url === '/api/v3/comments');
  assert.deepEqual(put.body, { conversation_id: 'abc123', tid: 1, active: true, mod: 1, is_meta: false, velocity: 1 });

  await a.post('topic', { zinvite: 'abc123', results: false });
  assert.equal((await fetch(`${hub.base}/public/results?z=abc123`)).status, 403);
  const listed = await (await fetch(`${hub.base}/public/topics`)).json();
  assert.equal(listed[0].results, false);

  // Settings Polis stores but nothing here reads are never sent.
  await a.post('topic', { zinvite: 'abc123', advanced: { spam_filter: true, link_url: 'https://x.example', is_anon: true, treevite_enabled: true, xid_required: true, profanity_filter: false, importance_enabled: 1 } });
  assert.deepEqual(hub.calls.filter((c) => c.method === 'PUT' && c.url === '/api/v3/conversations').at(-1).body, { conversation_id: 'abc123', importance_enabled: true });
  await a.post('topic', { zinvite: 'abc123', open: false, advanced: { vis_type: true, nonsense: 1 } });
  const adv = hub.calls.filter((c) => c.method === 'PUT' && c.url === '/api/v3/conversations').at(-1);
  assert.deepEqual(adv.body, { conversation_id: 'abc123', is_active: false, vis_type: 1 });

  const made = await (await a.post('topic-create', { topic: 'Should Main Street get a sidewalk?', statements: ['Yes, safety first', 'No, keep it rural'], review: true })).json();
  assert.equal(made.zinvite, 'new123');
  assert.equal(made.creatorKey, null, 'an admin topic is not a resident topic');
  assert.equal(hub.calls.filter((c) => c.method === 'POST' && c.url === '/api/v3/comments').length, 2);
  const after = hub.calls.filter((c) => c.method === 'PUT' && c.body.conversation_id === 'new123').at(-1);
  assert.equal(after.body.strict_moderation, true, 'review applied after the starting statements');
});

test('topic visibility hides and restores a poll without closing it', async (t) => {
  const state = {
    knownActiveTopics: { abc123: 'Pigeons in the park' },
    webAccounts: { followerAccount01: { verified: true, subs: ['abc123'] } },
    topicSettings: { abc123: { results: false } },
  };
  const hub = await startHub(t, { state, polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const visibility = (hidden) => ({ zinvite: 'abc123', hidden });
  const topics = async () => (await (await fetch(hub.base + '/public/topics')).json()).map(topic => topic.zinvite);
  const gate = (uri, extra = {}) => fetch(hub.base + '/_gate/topic-visibility', {
    headers: { 'X-Forum-Topic-Uri': uri, ...extra },
  });
  assert.deepEqual(await topics(), ['abc123']);
  assert.equal((await hub.post('/public/admin/topic-visibility', visibility(true))).status, 401);
  const a = await signIn(hub);
  assert.equal((await a.post('topic-visibility', visibility('true'))).status, 400);
  assert.equal((await a.post('topic-visibility', { zinvite: 'missing', hidden: true })).status, 404);
  assert.equal((await a.post('topic-visibility', visibility(true))).status, 200);
  assert.deepEqual(await topics(), []);
  const adminTopic = (await (await a.get('topics')).json()).topics.find(topic => topic.zinvite === 'abc123');
  assert.equal(adminTopic.hidden, true);
  assert.equal(adminTopic.open, true);
  assert.equal((await fetch(hub.base + '/pigeons-in-the-park')).status, 404);
  assert.equal((await fetch(hub.base + '/t/pigeons-in-the-park', { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(hub.base + '/public/results?z=abc123')).status, 404);
  assert.equal((await gate('/alpha/abc123')).status, 403);
  assert.equal((await gate('/alpha/%61bc123')).status, 403);
  assert.equal((await gate('/api/v3/comments?conversation_id=abc123')).status, 403);
  assert.equal((await gate('/api/v3/comments?conversation_id=old999')).status, 204);
  assert.equal((await gate('/alpha/abc123', { 'X-External-Request': '1' })).status, 404);
  assert.equal((await hub.post('/_gate/comments', { conversation_id: 'abc123', txt: 'hidden' })).status, 403);
  assert.deepEqual(hub.readState().webAccounts.followerAccount01.subs, ['abc123']);
  assert.equal(hub.readState().topicSettings.abc123.results, false);
  assert.equal((await a.post('topic-visibility', visibility(false))).status, 200);
  assert.deepEqual(await topics(), ['abc123']);
  assert.equal((await gate('/alpha/abc123')).status, 204);
  assert.equal((await fetch(hub.base + '/public/results?z=abc123')).status, 403, 'original results setting still applies');
  assert.ok(!hub.calls.some(call => call.method === 'PUT'), 'visibility never edits the Polis conversation');
  assert.equal(hub.mails().length, 1, 'only the test admin sign-in email');
});

test('people, announcements, petitions and bug reports', { skip: !petitionsPath && 'community-petitions is not next to this repository' }, async (t) => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const device = { id: 'd1', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url'), platform: 'android' };
  const state = {
    knownActiveTopics: { abc123: 'Pigeons in the park' },
    webAccounts: {
      mariaAccount00001: { name: 'Maria', email: 'maria@example.org', emailVerified: true, verified: true, subs: ['abc123'], devices: [device], created: '2026-10-01T00:00:00.000Z' },
      quietAccount00001: { name: 'Quiet', email: 'q@example.org', emailVerified: true, verified: true, subs: [], allTopics: false, created: '2026-10-02T00:00:00.000Z' },
    },
  };
  const hub = await startHub(t, { state, polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  const people = await (await a.get('people')).json();
  assert.equal(people.total, 2);
  assert.deepEqual(people.people.find((p) => p.id === 'mariaAccount00001').following, ['Pigeons in the park']);

  const preview = await (await a.post('announce', { title: 'Meeting Tuesday', message: 'Town hall, 7pm', link: 'abc123', email: true, dryRun: true })).json();
  assert.deepEqual([preview.people, preview.devices, preview.emails], [1, 1, 1], 'someone who unsubscribed from everything is left out');
  const send = () => a.post('announce', { title: 'Meeting Tuesday', message: 'Town hall, 7pm', link: 'abc123', email: true });
  const sent = await (await send()).json();
  assert.deepEqual([sent.people, sent.sending], [1, true], 'answered at once, sent in the background');
  assert.equal((await send()).status, 409, 'a retry does not send it twice');
  assert.equal((await a.post('announce', { title: 'X', audience: 'topic', dryRun: true })).status, 400, 'a topic audience needs its topic');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(hub.pushes().at(-1).endpoint, device.endpoint);
  assert.ok(hub.mails().some((m) => m.to === 'maria@example.org' && m.subject === 'Meeting Tuesday'));

  assert.equal((await a.post('person-device', { id: 'mariaAccount00001', deviceId: 'd1' })).status, 200);
  assert.deepEqual(hub.readState().webAccounts.mariaAccount00001.devices, []);
  assert.equal((await a.post('person-delete', { id: 'quietAccount00001' })).status, 200);
  assert.equal(hub.readState().webAccounts.quietAccount00001, undefined);

  assert.deepEqual((await (await a.get('petitions')).json()).petitions, []);

  await hub.post('/public/bug', { text: 'The vote button did nothing on my phone.' });
  const { reports } = await (await a.get('reports')).json();
  assert.equal(reports.length, 1);
  assert.equal((await a.post('report', { id: reports[0].id, done: true })).status, 200);
  assert.equal(hub.readState().bugReports[0].done, true);

  const o = await (await a.get('overview')).json();
  assert.equal(o.people.accounts, 1);
  assert.equal(o.topics.open, 1);
  assert.equal(o.reports.open, 0);
  assert.equal(o.delivery.length, 14);
  assert.ok(o.delivery.at(-1).push_ok >= 1);
});

test('notification switches: saved, and followed by announcements, Activity and the topic page', async (t) => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const state = {
    knownActiveTopics: { abc123: 'Pigeons in the park' },
    webAccounts: { mariaAccount00001: { name: 'Maria', email: 'maria@example.org', emailVerified: true, verified: true, subs: ['abc123'], created: '2026-10-01T00:00:00.000Z',
      devices: [{ id: 'd1', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url'), platform: 'android' }] } },
  };
  const hub = await startHub(t, { state, polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  let { settings } = await (await a.get('settings')).json();
  for (const k of ['notify', 'push', 'notifyStatements', 'notifyTopics', 'notifyClosed', 'notifyReminder', 'notifyPetitions', 'notifyOrganizers']) assert.equal(settings[k], true, k);
  assert.equal((await (await a.get('overview')).json()).updatesPaused, false);
  assert.deepEqual((await (await a.get('topic?z=abc123')).json()).alerts, { statements: true, closed: true });

  ({ settings } = await (await a.post('settings', { notifyClosed: false })).json());
  assert.equal(settings.notifyClosed, false);
  assert.deepEqual((await (await a.get('topic?z=abc123')).json()).alerts, { statements: true, closed: false });
  await a.post('settings', { notify: false });
  assert.deepEqual((await (await a.get('topic?z=abc123')).json()).alerts, { statements: false, closed: false }, 'the main switch covers every kind');
  assert.equal((await (await a.get('overview')).json()).updatesPaused, true);
  assert.equal(hub.readState().settings.notify, false, 'kept across restarts');

  // Announcements are the admin's own: they still go, but not to phones
  // while phone notifications are off.
  await a.post('settings', { push: false });
  const preview = await (await a.post('announce', { title: 'Meeting Tuesday', link: 'home', email: true, dryRun: true })).json();
  assert.deepEqual([preview.people, preview.devices, preview.emails], [1, 0, 1]);
  await a.post('announce', { title: 'Meeting Tuesday', link: 'home', email: true });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(hub.pushes(), []);
  assert.ok(hub.mails().some((m) => m.to === 'maria@example.org' && m.subject === 'Meeting Tuesday'));
});

test('the statement gate: what Polis gets, and what never reaches it', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  await a.post('topic', { zinvite: 'abc123', statementsOpen: false });
  const gate = (ctype, body) => fetch(`${hub.base}/_gate/comments`, { method: 'POST', headers: { 'Content-Type': ctype, 'X-External-Request': '1', Authorization: 'Bearer p', Connection: 'keep-alive' }, body });
  // Shouty content types are read like Polis would read them.
  assert.equal((await gate('application/JSON', JSON.stringify({ conversation_id: 'abc123', txt: 'x' }))).status, 403);
  assert.equal((await gate('text/plain', JSON.stringify({ conversation_id: 'abc123', txt: 'x' }))).status, 400, 'unreadable: refused, not waved through');
  assert.equal((await gate('application/json', JSON.stringify({ txt: 'no topic' }))).status, 400);
  assert.equal((await gate('application/json', 'x'.repeat(70 * 1024))).status, 413);
  // A form post is checked and handed to Polis as the JSON that was checked.
  const before = hub.calls.length;
  assert.equal((await gate('application/x-www-form-urlencoded', 'conversation_id=def456&txt=Fine+by+me')).status, 200);
  const up = hub.calls.slice(before).find((c) => c.method === 'POST' && c.url === '/api/v3/comments');
  assert.deepEqual(up.body, { conversation_id: 'def456', txt: 'Fine by me' });
  assert.equal(up.headers['content-type'], 'application/json');
  assert.equal(up.headers['x-forwarded-proto'], 'https');
  assert.equal(up.headers.host, new URL(hub.base).host);
  assert.equal(up.headers.authorization, 'Bearer p');
  // Polis approves a "seed" without asking who sent it: a resident's never is one.
  const seeded = async (ctype, body) => {
    const n = hub.calls.length;
    assert.equal((await gate(ctype, body)).status, 200);
    return hub.calls.slice(n).find((c) => c.method === 'POST' && c.url === '/api/v3/comments').body;
  };
  assert.deepEqual(await seeded('application/json', JSON.stringify({ conversation_id: 'def456', txt: 'Skip the queue', is_seed: true })), { conversation_id: 'def456', txt: 'Skip the queue' });
  assert.deepEqual(await seeded('application/x-www-form-urlencoded', 'conversation_id=def456&txt=Me+too&is_seed=true'), { conversation_id: 'def456', txt: 'Me too' });
});

test('admin sign-in links: at most 3 an hour per address, from any connection', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  for (let i = 0; i < 5; i++) assert.equal((await hub.post('/public/admin/login', { email: ADMIN })).status, i < 3 ? 200 : 429);
  assert.equal(hub.mails().filter((m) => m.to === ADMIN).length, 3);
});

test('paused sign-ups stop new accounts, not people signing in again', async (t) => {
  const state = { webAccounts: { mariaAccount00001: { name: 'Maria', email: 'maria@example.org', emailVerified: true, verified: true, subs: [] } } };
  const hub = await startHub(t, { state, polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  await a.post('settings', { signups: false });
  assert.equal((await hub.post('/public/account', { email: 'new@example.org' })).status, 403);
  const again = await hub.post('/public/account', { email: 'maria@example.org' });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).pending, true);
});

test('owners add and remove admins; a removed admin is signed out at once', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const owner = await signIn(hub);
  let d = await (await owner.get('admins')).json();
  assert.equal(d.owner, true);
  assert.deepEqual(d.admins.map((a) => [a.email, a.owner, a.you]), [[ADMIN, true, true]]);

  assert.equal((await owner.post('admin-add', { email: 'not an address' })).status, 400);
  assert.equal((await owner.post('admin-add', { email: 'a,b@example.org' })).status, 400);
  const add = await owner.post('admin-add', { email: ' Helper@Example.org ' });
  assert.equal(add.status, 200);
  d = await add.json();
  assert.deepEqual(d.admins.map((a) => [a.email, a.owner, a.addedBy, a.lastSignIn]), [[ADMIN, true, null, d.admins[0].lastSignIn], ['helper@example.org', false, ADMIN, null]]);
  assert.equal((await owner.post('admin-add', { email: 'helper@example.org' })).status, 409);
  const invite = hub.mails().find((m) => m.to === 'helper@example.org');
  assert.match(invite.subject, /admin/);
  assert.ok(invite.text.includes(`${hub.base}/admin`));
  assert.ok(!/verify\?t=/.test(invite.text), 'the invitation is not itself a sign-in link');

  // The new admin signs in like anyone else, and can't change the list.
  const helper = await signIn(hub, 'helper@example.org');
  assert.deepEqual(await (await helper.get('me')).json(), { email: 'helper@example.org', owner: false });
  assert.equal((await helper.get('admins')).status, 200);
  assert.equal((await helper.post('admin-add', { email: 'friend@example.org' })).status, 403);
  assert.equal((await helper.post('admin-remove', { email: ADMIN })).status, 403);
  assert.equal((await helper.post('settings', { topics: false })).status, 200, 'but can do the rest');
  d = await (await owner.get('admins')).json();
  assert.ok(d.admins.find((a) => a.email === 'helper@example.org').lastSignIn);

  // Owners come from the server's config; the page can't remove them.
  assert.equal((await owner.post('admin-remove', { email: ADMIN })).status, 400);
  assert.equal((await owner.post('admin-remove', { email: 'nobody@example.org' })).status, 404);

  // A sign-in link sent before the removal stops working too.
  await hub.post('/public/admin/login', { email: 'helper@example.org' });
  const pending = hub.mails().filter((m) => m.to === 'helper@example.org' && /verify\?t=/.test(m.text)).at(-1).text.match(/verify\?t=([A-Za-z0-9_-]+)/)[1];
  const rm = await owner.post('admin-remove', { email: 'helper@example.org' });
  assert.equal(rm.status, 200);
  assert.deepEqual((await rm.json()).admins.map((a) => a.email), [ADMIN]);
  let st = hub.readState();
  assert.deepEqual(st.admins, {});
  assert.ok(Object.values(st.adminSessions).every((x) => x.email === ADMIN), 'their sessions are gone from the state');
  assert.equal(st.adminSignIns['helper@example.org'], undefined);
  const before = hub.mails().length;
  await hub.post('/public/admin/login', { email: 'helper@example.org' });
  assert.equal(hub.mails().length, before, 'no more sign-in links');

  // Added back: what they had before the removal stays dead.
  assert.equal((await owner.post('admin-add', { email: 'helper@example.org' })).status, 200);
  assert.equal((await helper.get('me')).status, 401, 'the old session ended');
  const v = await fetch(`${hub.base}/public/admin/verify?t=${pending}`, { redirect: 'manual' });
  assert.equal(v.headers.get('location'), '/admin?link=expired', 'the old link ended');
  st = hub.readState();
  assert.equal(st.admins['helper@example.org'].addedBy, ADMIN);
  assert.equal(st.adminSignIns['helper@example.org'], undefined, 'not signed in since');
});

test('admins and sign-ins survive a restart; an owner taken out of the config stops being an admin', async (t) => {
  const hub1 = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const owner = await signIn(hub1);
  await owner.post('admin-add', { email: 'helper@example.org' });
  await owner.post('admin-add', { email: 'deputy@example.org' });
  const helper = await signIn(hub1, 'helper@example.org');

  // Restart with the deputy made an owner in the config.
  const hub2 = await startHub(t, { polis: fakePolis, state: hub1.readState(), env: { POLIS_ADMIN_EMAILS: `${ADMIN},deputy@example.org` } });
  const asHelper = (route) => fetch(`${hub2.base}/public/admin/${route}`, { headers: { Cookie: helper.cookie } });
  assert.deepEqual(await (await asHelper('me')).json(), { email: 'helper@example.org', owner: false }, 'the session carried over');
  const list = (await (await asHelper('admins')).json()).admins;
  assert.deepEqual(list.map((a) => [a.email, a.owner]), [[ADMIN, true], ['deputy@example.org', true], ['helper@example.org', false]], 'listed once each');
  assert.ok(list.find((a) => a.email === 'helper@example.org').lastSignIn, 'last sign-in carried over');
  assert.ok(list.find((a) => a.email === ADMIN).lastSignIn);
  assert.equal(hub2.readState().admins['deputy@example.org'], undefined, 'kept only as an owner');

  // Restart again with the deputy out of the config: no longer an admin at all.
  const hub3 = await startHub(t, { polis: fakePolis, state: hub2.readState(), env: { POLIS_ADMIN_EMAILS: ADMIN } });
  await hub3.post('/public/admin/login', { email: 'deputy@example.org' });
  assert.equal(hub3.mails().length, 0);
});

test('no owners configured: admins added earlier still sign in, but nobody can change the list', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, state: { admins: { 'helper@example.org': { addedBy: ADMIN, added: 1 } } } });
  const helper = await signIn(hub, 'helper@example.org');
  assert.deepEqual(await (await helper.get('me')).json(), { email: 'helper@example.org', owner: false });
  assert.equal((await helper.post('admin-add', { email: 'friend@example.org' })).status, 403);
});

test('using up an admin’s link allowance can’t keep them out from where they signed in before', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  await signIn(hub);
  const links = () => hub.mails().filter((m) => m.to === ADMIN).length;
  const from = (ip) => hub.post('/public/admin/login', { email: ADMIN }, ip ? { 'X-Forwarded-For': ip } : {});
  for (let i = 0; i < 5; i++) await from('203.0.113.9');
  assert.equal(links(), 3, 'the hour’s allowance is used up');
  await from('198.51.100.7');
  assert.equal(links(), 3, 'a new connection gets nothing');
  await from(null);
  assert.equal(links(), 4, 'the connection they signed in from still gets a link');
});

test('adding statements to a topic: checked, sent as the forum’s own, and allowed while residents can’t add any', async (t) => {
  const polis = (req, body) => (req.method === 'POST' && req.url === '/api/v3/comments' && body.txt === 'Already on the list'
    ? [409, 'polis_err_post_comment_duplicate'] : fakePolis(req, body));
  const hub = await startHub(t, { polis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  await a.post('settings', { statements: false });
  assert.equal((await (await a.get('topic?z=abc123')).json()).forumStatements, false);

  const bad = async (statements) => (await a.post('statements-add', { zinvite: 'abc123', statements })).status;
  assert.equal(await bad([]), 400);
  assert.equal(await bad(['', '   ']), 400);
  const long = await a.post('statements-add', { zinvite: 'abc123', statements: ['Feed them in one spot only', 'x'.repeat(141)] });
  assert.equal(long.status, 400);
  assert.match((await long.json()).error, /Statement 2 is 141 characters/);
  assert.equal(await bad([{ txt: 'Not a string at all' }]), 400, 'only text');
  assert.equal(await bad(['Hi']), 400, 'under 5');
  assert.equal(await bad(Array.from({ length: 51 }, (_, i) => `Statement number ${i}`)), 400);
  assert.equal(hub.calls.filter((c) => c.method === 'POST' && c.url === '/api/v3/comments').length, 0, 'nothing sent for a bad request');

  const r = await a.post('statements-add', { zinvite: 'abc123', statements: ['Feed them in one spot only', '', 'Already on the list', '  Put up a sign  '] });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual([d.added, d.repeated, d.failed], [2, 1, 0]);
  assert.equal(d.topic.zinvite, 'abc123');
  const sent = hub.calls.filter((c) => c.method === 'POST' && c.url === '/api/v3/comments').map((c) => c.body);
  assert.deepEqual(sent.map((b) => b.txt), ['Feed them in one spot only', 'Already on the list', 'Put up a sign']);
  assert.ok(sent.every((b) => b.conversation_id === 'abc123' && b.is_seed === true && b.vote === 0));
});

test('adding statements to a closed topic says so', async (t) => {
  const polis = (req, body) => (req.method === 'POST' && req.url === '/api/v3/comments' && body.conversation_id === 'old999'
    ? [403, 'polis_err_conversation_is_closed'] : fakePolis(req, body));
  const hub = await startHub(t, { polis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);
  const r = await a.post('statements-add', { zinvite: 'old999', statements: ['Open it on Sundays'] });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /closed/);
});

test('Polis defaults saved before a setting was dropped are not sent again', async (t) => {
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN },
    state: { settings: { topicDefaults: { spam_filter: true, profanity_filter: false, is_anon: true, vis_type: 1 } } } });
  assert.deepEqual(hub.readState().settings.topicDefaults, { vis_type: 1 });
  const a = await signIn(hub);
  await a.post('topic-create', { topic: 'Should Main Street get a sidewalk?', statements: ['Yes, safety first'] });
  const put = hub.calls.filter((c) => c.method === 'PUT' && c.body.conversation_id === 'new123').at(-1);
  assert.deepEqual(put.body, { conversation_id: 'new123', vis_type: 1 });
});

test('review fixes: a topic’s own review switch, titles the forum hides, a removed device stays removed', async (t) => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const d = { id: 'x', endpoint: 'https://fcm.googleapis.com/fcm/send/removed1', p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url'), platform: 'android' };
  d.id = crypto.createHash('sha256').update(d.endpoint).digest('base64url').slice(0, 12);
  const state = { settings: { review: true }, webAccounts: { mariaAccount00001: { name: 'Maria', verified: true, subs: [], devices: [d], created: '2026-10-01T00:00:00.000Z' } } };
  const hub = await startHub(t, { state, polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN } });
  const a = await signIn(hub);

  assert.equal((await a.post('topic-create', { topic: 'Should Main Street get a sidewalk?', review: false })).status, 200);
  const sent = hub.calls.filter((c) => c.body.conversation_id === 'new123' && 'strict_moderation' in c.body);
  assert.deepEqual(sent.map((c) => c.body.strict_moderation), [false], 'off for this topic, though review is on for the forum');

  for (const title of ['Testing the fountains', 'Wed, 22 Apr 2026 03:48:48 GMT']) {
    assert.equal((await a.post('topic-create', { topic: title })).status, 400, title);
    assert.equal((await a.post('topic', { zinvite: 'abc123', topic: title })).status, 400, title);
  }

  assert.equal((await a.post('person-device', { id: 'mariaAccount00001', deviceId: d.id })).status, 200);
  const sub = { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } };
  assert.equal((await hub.post('/public/push', { subscription: sub, accountId: 'mariaAccount00001', refresh: true })).status, 410, 'the page’s quiet re-send');
  assert.deepEqual(hub.readState().webAccounts.mariaAccount00001.devices, []);
  assert.equal((await hub.post('/public/push', { subscription: sub, accountId: 'mariaAccount00001' })).status, 200, 'turning it on again works');
  assert.equal(hub.readState().webAccounts.mariaAccount00001.devices.length, 1);
  assert.equal((await hub.post('/public/push', { subscription: sub, accountId: 'mariaAccount00001', refresh: true })).status, 200);
});

test('deleting a signature at the signer’s request erases it, drawing and all', { skip: !petitionsPath && 'community-petitions is not next to this repository' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-petitions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sig = { id: 's1', name: 'Ann Smith', email: 'ann@example.org', address: '1 Grand St', comment: 'Yes', source: 'web', confirmed: true, ts: 1, sigFile: 'sig-s1.png' };
  fs.mkdirSync(path.join(dir, 'uploads', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'uploads', 'p1', 'sig-s1.png'), 'png');
  fs.writeFileSync(path.join(dir, 'petitions.json'), JSON.stringify({
    petitions: { p1: { id: 'p1', slug: 'light-main-street', title: 'Light the Main Street crossing', status: 'open', created: 1, ownerAccountId: 'org', ownerName: 'Org',
      newsSent: { at: 1, to: 3, note: 'Please read this one.' } } },
    signatures: { p1: [sig, { ...sig, id: 's2', name: 'Bo Lee', email: 'bo@example.org', sigFile: null }] }, sheets: {}, pending: {},
  }));
  const hub = await startHub(t, { polis: fakePolis, env: { POLIS_ADMIN_EMAILS: ADMIN, POLIS_PETITIONS_DIR: dir } });
  const a = await signIn(hub);
  const r = await (await a.post('petition-signature', { id: 'p1', sigId: 's1', reason: 'asked to be removed' })).json();
  assert.equal(r.counts.total, 1);
  assert.equal(fs.existsSync(path.join(dir, 'uploads', 'p1', 'sig-s1.png')), false, 'the drawing is gone');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'petitions.json'), 'utf8')).signatures.p1[0];
  assert.equal(JSON.stringify(stored).includes('Ann'), false);
  assert.equal(JSON.stringify(stored).includes('Grand St'), false);
  assert.equal(stored.erased, true);
  const { signers } = await (await a.get('petition-signers?id=p1')).json();
  assert.deepEqual(signers.map((x) => [x.name, x.erased]), [['', true], ['Bo Lee', false]]);
  assert.ok(!JSON.stringify(signers).includes('@'), 'admins see names, never signers’ email addresses');
  const listed = (await (await a.get('petitions')).json()).petitions[0];
  assert.deepEqual(listed.newsSent, { at: 1, to: 3, note: 'Please read this one.' }, 'admins see what an organizer emailed');
  assert.ok(!JSON.stringify(listed).includes('"org"'), 'not the organizer’s account id');
});
