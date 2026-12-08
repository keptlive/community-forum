// The public pages: templates in web/, built by bin/build-web.js from a site config.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build, pageData } = require('../bin/build-web.js');
const { render } = require('../lib/template.js');

const EXAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'site.example.json'), 'utf8'));
const petitionsPath = [process.env.FORUM_TEST_PETITIONS, path.join(__dirname, '..', '..', 'community-petitions')]
  .find((p) => p && fs.existsSync(path.join(p, 'index.js')));
// In CI the petitions tests must run, not skip (FORUM_TEST_REQUIRE_PETITIONS=1).
const petitionsSkip = !petitionsPath && process.env.FORUM_TEST_REQUIRE_PETITIONS !== '1' && 'community-petitions is not next to this repository';
const FORBIDDEN = (process.env.FORBIDDEN_WORDS || '').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);

function out(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-web-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

test('template: escaping and conditions', () => {
  assert.equal(render('{{a}}|{{js:a}}|{{json:a}}', { a: '<"`$' }), '&lt;&quot;`$|\\u003c\\u0022\\u0060\\u0024|"\\u003c\\"`$"');
  assert.equal(render('{{#if a.b}}x{{else}}y{{/if}}', { a: { b: false } }), 'y');
  assert.throws(() => render('{{nope}}', {}), /no value/);
});

test('every page builds from the example config with nothing left to fill in', (t) => {
  const dir = out(t);
  const files = build({ ...EXAMPLE, modules: { ...EXAMPLE.modules, petitions: false } }, dir);
  for (const f of ['landing.html', 'admin.html', 'privacy.html', 'tos.html', 'mission.html', 'sw.js', 'manifest.webmanifest']) {
    assert.ok(files.includes(f), f);
    const body = read(dir, f);
    assert.ok(!body.includes('{{'), `${f}: no placeholders left`);
    // Words of the site this code came from are kept out of the repository:
    // FORBIDDEN_WORDS="one,two" checks that no page carries them.
    FORBIDDEN.forEach((w, i) => assert.ok(!body.toLowerCase().includes(w), `${f}: forbidden word #${i + 1}`));
  }
  const manifest = JSON.parse(read(dir, 'manifest.webmanifest'));
  assert.equal(manifest.name, 'Riverton Community Forum');
  assert.equal(manifest.short_name, 'Riverton Forum');
  const landing = read(dir, 'landing.html');
  assert.ok(landing.includes('<title>Riverton Community Forum</title>'));
  assert.ok(landing.includes("var LS_ACCOUNT = 'riverton-account';"));
  assert.ok(landing.includes('riverton.<em>forum</em>'));
  assert.ok(!landing.includes('class="bug-mail"'), 'no email address shown without bugEmail');
  assert.ok(!/href="mailto:[^?]/.test(landing), 'no address of our own (the share button builds a mailto: without one)');
  assert.ok(fs.existsSync(path.join(dir, 'fonts', 'Inter-LICENSE.txt')), 'font licenses travel with the fonts');
  // The AGPL source offer for the modified Polis: in every footer.
  const source = '<a href="https://github.com/keptlive/polis/tree/keptlive">Source</a>';
  for (const f of ['landing.html', 'privacy.html', 'tos.html', 'mission.html']) assert.ok(read(dir, f).includes(source), `${f}: Source link`);
  assert.ok(!read(dir, 'admin.html').includes('<div class="notif-icon">C</div>'), 'the preview shows the icon, not a letter');
  // Nothing loaded from other sites: no scripts, styles, fonts or images.
  for (const f of ['landing.html', 'admin.html', 'privacy.html', 'tos.html', 'mission.html']) {
    assert.ok(!/<(script|img|link|iframe)[^>]+(src|href)="(https?:)?\/\//i.test(read(dir, f)), `${f}: nothing from another site`);
  }
});

test('plug-ins off: no petition or calendar links, no calendar requests', (t) => {
  const dir = out(t);
  build({ ...EXAMPLE, modules: { calendar: false, petitions: false, mission: true } }, dir);
  const landing = read(dir, 'landing.html');
  assert.ok(!landing.includes('href="/petitions"'));
  assert.ok(!landing.includes('/public/calendar/'));
  assert.ok(!landing.includes('href="/calendar"'));
  assert.ok(!fs.existsSync(path.join(dir, 'petitions.html')));
  const admin = read(dir, 'admin.html');
  assert.ok(!admin.includes("api('petitions')"), 'the admin page does not ask for petitions');
  assert.ok(!admin.includes("'sw-petitions'"));
  assert.ok(!read(dir, 'privacy.html').includes('<h2>Petitions</h2>'));
  assert.ok(!read(dir, 'tos.html').includes('<h2>Petitions</h2>'));
  assert.match(read(dir, 'mission.html'), /One tool, one neighborhood/);
});

test('the calendar plug-in on: its link and the preview on the home page', (t) => {
  const dir = out(t);
  build({ ...EXAMPLE, modules: { calendar: true, petitions: false, mission: true } }, dir);
  const landing = read(dir, 'landing.html');
  assert.ok(landing.includes('<a href="/calendar">Calendar</a>'));
  assert.ok(landing.includes("fetch('/public/calendar/events?"));
  assert.ok(landing.includes("timeZone:'America/Chicago'"));
  assert.match(read(dir, 'mission.html'), /Two tools, one neighborhood/);
});

test('the petitions page is rendered from Community Petitions in the forum shell', { skip: petitionsSkip }, (t) => {
  assert.ok(petitionsPath, 'community-petitions must be next to this repository (FORUM_TEST_REQUIRE_PETITIONS=1)');
  const dir = out(t);
  build(EXAMPLE, dir, { petitionsModule: petitionsPath });
  const page = read(dir, 'petitions.html');
  assert.ok(!page.includes('{{'));
  assert.ok(page.includes('<title>Petitions — Riverton Community Forum</title>'));
  assert.ok(page.includes("var LS_ACCOUNT = 'riverton-account';"), 'the forum sign-in carries over');
  assert.ok(page.includes("var ME_URL = '/public/me';"));
  assert.ok(page.includes('<a href="/petitions" aria-current="page">Petitions</a>'));
  assert.ok(page.includes('A topic on the forum maps what neighbors think'), 'the forum wording');
  assert.ok(page.includes('not a Town filing'));
  const admin = read(dir, 'admin.html');
  assert.ok(admin.includes("api('petitions')"));
  assert.ok(read(dir, 'privacy.html').includes('<h2>Petitions</h2>'));
  assert.ok(read(dir, 'tos.html').includes('speak to the Town Clerk'));
});

test('site words cannot break out of the page scripts', (t) => {
  const dir = out(t);
  build({ ...EXAMPLE, modules: { calendar: false, petitions: false, mission: false }, name: "x'</script><script>alert(1)</script>", shortName: '`${alert(1)}`' }, dir);
  for (const f of ['landing.html', 'admin.html', 'sw.js']) assert.ok(!read(dir, f).includes('<script>alert(1)'), f);
  // In the admin page the short name sits inside JavaScript template strings.
  assert.ok(!read(dir, 'admin.html').includes('${alert(1)}'));
  assert.equal(pageData({}).discussionsSlug, '');
  assert.equal(pageData({ paths: { discussions: '/discussions' } }).discussionsSlug, 'discussions');
});
