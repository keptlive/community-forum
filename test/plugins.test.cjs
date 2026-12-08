// The optional plug-ins: Community Petitions (FORUM_PETITIONS) and Community
// Calendar (FORUM_CALENDAR), on and off.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startHub } = require('./hub.cjs');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// community-petitions next to this repository (or installed).
let petitionsPath = null;
for (const p of [process.env.FORUM_TEST_PETITIONS, path.join(__dirname, '..', '..', 'community-petitions')]) {
  if (p && fs.existsSync(path.join(p, 'index.js'))) { petitionsPath = p; break; }
}
// In CI the petitions tests must run, not skip (FORUM_TEST_REQUIRE_PETITIONS=1).
const petitionsSkip = !petitionsPath && process.env.FORUM_TEST_REQUIRE_PETITIONS !== '1' && 'community-petitions is not next to this repository';

// Signs in to the forum's admin page the way a person does: the emailed link,
// then the page's button (a POST from this site), which sets the cookie.
async function adminSession(hub, email) {
  const origin = { Origin: hub.base };
  const r = await hub.post('/public/admin/login', { email }, origin);
  assert.equal(r.status, 200);
  const mail = hub.mails().reverse().find((m) => m.to === email && /admin/.test(m.subject));
  const t = /\/public\/admin\/verify\?t=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
  const v = await fetch(hub.base + '/public/admin/verify?t=' + t, { method: 'POST', headers: origin, redirect: 'manual' });
  assert.equal(v.status, 303);
  const cookie = 'forum_admin=' + /forum_admin=([A-Za-z0-9_-]+)/.exec(v.headers.get('set-cookie'))[1];
  return {
    get: (route) => fetch(hub.base + route, { headers: { Cookie: cookie } }),
    post: (route, body) => hub.post(route, body, { ...origin, Cookie: cookie }),
  };
}

const ACCOUNTS = {
  'organizer-account-0001': { name: 'Olive Organizer', email: 'olive@example.org', emailVerified: true, subs: [], allTopics: false, devices: [] },
  'follower-account-00002': { name: 'Fay Follower', email: 'fay@example.org', emailVerified: true, subs: [], allTopics: true, devices: [] },
  'admin-account-00000003': { name: 'Ada Admin', email: 'ada@example.org', emailVerified: true, subs: [], allTopics: false, devices: [] },
};

test('without plug-ins: no petition or calendar routes, and the settings say so', async (t) => {
  const hub = await startHub(t, { env: { FORUM_PETITIONS: '', FORUM_CALENDAR: '' } });
  const settings = await (await fetch(hub.base + '/public/settings')).json();
  assert.deepEqual(settings.modules, { petitions: false, calendar: false });
  assert.equal((await fetch(hub.base + '/public/petitions')).status, 404);
  assert.equal((await fetch(hub.base + '/public/calendar/events')).status, 404);
});

test('a missing plug-in is a clear start-up error, not a silent gap', async (t) => {
  await assert.rejects(
    startHub(t, { env: { FORUM_PETITIONS: path.join(__dirname, 'no-such-folder') } }),
    /community-petitions could not be loaded/,
  );
});

test('the calendar plug-in gets the hub helpers and its routes', async (t) => {
  const hub = await startHub(t, { env: { FORUM_CALENDAR: path.join(__dirname, 'fixtures', 'fake-calendar.cjs') } });
  const r = await fetch(hub.base + '/public/calendar/events');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.calendar, true);
  assert.equal(body.base, hub.base);
  assert.equal(body.started, true, 'started when the hub listens');
  assert.equal(body.hasHelpers, true);
  const settings = await (await fetch(hub.base + '/public/settings')).json();
  assert.equal(settings.modules.calendar, true);
});

test('the petitions plug-in: the forum account starts a petition, signers get the forum email', { skip: petitionsSkip }, async (t) => {
  assert.ok(petitionsPath, 'community-petitions must be next to this repository (FORUM_TEST_REQUIRE_PETITIONS=1)');
  const siteFile = path.join(require('node:os').tmpdir(), `forum-site-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(siteFile, JSON.stringify({ storagePrefix: 'forum', petitions: { place: 'Riverton', authority: 'the Town', examples: { target: 'the Riverton Town Board' } } }));
  t.after(() => fs.rmSync(siteFile, { force: true }));
  const hub = await startHub(t, {
    state: { webAccounts: ACCOUNTS },
    env: {
      FORUM_PETITIONS: petitionsPath, FORUM_SITE_CONFIG: siteFile, BRAND_NAME: 'Riverton Community Forum',
      BRAND_LEAD: 'Riverton', POLIS_ADMIN_EMAILS: 'ada@example.org',
      POLIS_MAIL_TEST_OUTBOX: '', // set below, inside the hub's folder
    },
    outboxMail: true,
  });
  const settings = await (await fetch(hub.base + '/public/settings')).json();
  assert.equal(settings.modules.petitions, true);

  // The page is nginx's to serve: an internal redirect.
  const page = await fetch(hub.base + '/petitions');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-accel-redirect'), '/_petitions');

  // The forum's HttpOnly account cookie is enough to start one.
  const cookie = { Cookie: 'forum_acct=organizer-account-0001' };
  const noTarget = await hub.post('/public/petition-create', { title: 'Plow the River Road sidewalk', body: 'We ask the Town to clear the River Road sidewalk before the first train on snow days.' }, cookie);
  assert.equal(noTarget.status, 400);
  assert.match((await noTarget.json()).error, /the Riverton Town Board/, 'the example from the site config');
  const created = await hub.post('/public/petition-create', { title: 'Plow the River Road sidewalk', target: 'the Town Board', body: 'We ask the Town to clear the River Road sidewalk before the first train on snow days.' }, cookie);
  assert.equal(created.status, 200);
  const { slug } = await created.json();
  assert.equal((await fetch(hub.base + '/p/' + slug)).headers.get('x-accel-redirect'), '/_petitions');

  const signed = await hub.post('/public/petition-sign', { slug, name: 'Sam Signer', address: '1 Example Lane', signature: PNG, email: 'sam@example.org' });
  assert.equal(signed.status, 200);
  await new Promise((r) => setTimeout(r, 300));
  const mails = hub.mails();
  const receipt = mails.find((m) => m.to === 'sam@example.org');
  assert.ok(receipt, 'a receipt');
  assert.ok(receipt.html.includes('Riverton <i>Community Forum</i>'), 'in the forum email design, with its brand');
  const note = mails.find((m) => m.to === 'olive@example.org');
  assert.ok(note, 'the organizer is told');
  assert.match(note.text, /—\nRiverton Community Forum · http:\/\/127\.0\.0\.1:\d+\nUnsubscribe from everything: /);
  assert.ok(note.unsubUrl, 'with an unsubscribe link');
  const announced = mails.find((m) => m.to === 'fay@example.org');
  assert.ok(announced && /^New petition: /.test(announced.subject), 'a follower of everything hears about it');
  assert.ok(!mails.some((m) => m.to === 'olive@example.org' && /^New petition/.test(m.subject)), 'not the organizer');

  // The data stays in the forum's petitions folder.
  assert.ok(fs.existsSync(path.join(hub.dir, 'petitions', 'petitions.json')));

  // Inside the forum the module's own admin routes are off: petitions are
  // administered on the forum's admin page only (emailed link, Strict cookie,
  // Origin check), even for a forum admin's account token.
  for (const route of ['/public/petition-admin/list', '/public/petition-admin/signers?id=x']) {
    const r = await fetch(hub.base + route, { headers: { Authorization: 'Bearer admin-account-00000003' } });
    assert.equal(r.status, 404, route);
  }
  const viaBody = await hub.post('/public/petition-admin/status', { id: 'x', status: 'closed', accountId: 'admin-account-00000003' });
  assert.equal(viaBody.status, 404);
  const admin = await adminSession(hub, 'ada@example.org');
  const list = await admin.get('/public/admin/petitions');
  assert.equal(list.status, 200);
  const [petition] = (await list.json()).petitions;
  assert.equal(petition.slug, slug);
  const signers = await (await admin.get('/public/admin/petition-signers?id=' + petition.id)).json();
  assert.equal(signers.signers.length, 1);
  const erased = await admin.post('/public/admin/petition-signature', { id: petition.id, sigId: signers.signers[0].id, reason: 'asked' });
  assert.equal(erased.status, 200);
  const store = JSON.parse(fs.readFileSync(path.join(hub.dir, 'petitions', 'petitions.json'), 'utf8'));
  assert.equal(store.signatures[petition.id][0].removedBy, 'admin:ada@example.org');
  // Without the session cookie, nothing.
  assert.equal((await fetch(hub.base + '/public/admin/petitions')).status, 401);
});

test('petitions off: the admin page\'s petition routes say so', async (t) => {
  const hub = await startHub(t, { state: { webAccounts: ACCOUNTS }, env: { POLIS_ADMIN_EMAILS: 'ada@example.org' }, outboxMail: true });
  const admin = await adminSession(hub, 'ada@example.org');
  for (const route of ['/public/admin/petitions', '/public/admin/petition-signers?id=x']) {
    const r = await admin.get(route);
    assert.equal(r.status, 404, route);
    assert.match((await r.json()).error, /not turned on/);
  }
  assert.equal((await admin.post('/public/admin/petition', { id: 'x', status: 'closed' })).status, 404);
  assert.equal((await admin.post('/public/admin/petition-signature', { id: 'x', sigId: 'y' })).status, 404);
  assert.equal((await fetch(hub.base + '/public/petition-admin/list', { headers: { Authorization: 'Bearer admin-account-00000003' } })).status, 404);
});

test('FORUM_NO_TIMERS: no background work, so the calendar\'s collectors do not start', async (t) => {
  const hub = await startHub(t, { env: { FORUM_NO_TIMERS: '1', FORUM_CALENDAR: path.join(__dirname, 'fixtures', 'fake-calendar.cjs') } });
  const body = await (await fetch(hub.base + '/public/calendar/events')).json();
  assert.equal(body.calendar, true, 'its routes still answer');
  assert.equal(body.started, false);
});

test('FORUM_READONLY: reads answer, every change is refused with 503', async (t) => {
  const hub = await startHub(t, { env: { FORUM_READONLY: '1' } });
  assert.equal((await fetch(hub.base + '/public/settings')).status, 200);
  for (const route of ['/public/create', '/public/signin', '/public/push']) {
    const r = await hub.post(route, { topic: 'A bench at the bus stop', email: 'sam@example.org' });
    assert.equal(r.status, 503, route);
    assert.equal(r.headers.get('retry-after'), '120');
  }
});

test('the old setting names stop the hub before it does anything', async (t) => {
  await assert.rejects(startHub(t, { env: { NEWS_MIGRATION_STAGING: '1' } }), /NEWS_MIGRATION_STAGING was renamed: use FORUM_NO_TIMERS=1/);
  await assert.rejects(startHub(t, { env: { NEWS_MIGRATION_READONLY: '1' } }), /NEWS_MIGRATION_READONLY was renamed: use FORUM_READONLY=1/);
});

test('a missing calendar adapter is a clear start-up error', async (t) => {
  await assert.rejects(
    startHub(t, { env: { FORUM_CALENDAR: path.join(__dirname, 'no-such-calendar.cjs') } }),
    /Community Calendar's forum adapter could not be loaded/,
  );
});
