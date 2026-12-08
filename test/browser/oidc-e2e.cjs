// The Polis console's sign-in with the hub as its OpenID Connect provider,
// driven in Chromium with the real oidc-client-ts, set up the way Polis's
// console sets it up (client-admin/src/index.js): redirect_uri is the site's
// origin, whose page (the forum's landing page) passes ?code= on to /home2.
// A small page at /home2 stands in for the console.
//
//   OIDC_CLIENT_TS=/path/to/oidc-client-ts/dist/browser/oidc-client-ts.min.js \
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node test/browser/oidc-e2e.cjs [shots-dir]
//
// Covers: sign-in by the emailed link (redirect, the email form, the link's
// page and its button), the code exchange with PKCE, a silent renew in a
// hidden frame (prompt=none, as the console's automatic renew does), and
// sign-out through the end-session endpoint.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const { startStack } = require('./stack.cjs');

const lib = fs.readFileSync(process.env.OIDC_CLIENT_TS || require.resolve('oidc-client-ts/dist/browser/oidc-client-ts.min.js'), 'utf8');
const shots = process.argv[2];
const ADMIN = 'ada@example.org';

// The console's settings, as client-admin/src/index.js has them.
const CONSOLE = `<!doctype html><html><head><meta charset="utf-8"><title>Console stand-in</title>
<script src="/oidc-client-ts.js"></script></head><body><p id="out">…</p>
<script>
const mgr = new oidc.UserManager({
  authority: location.origin + '/oidc', client_id: 'polis-admin', redirect_uri: location.origin,
  post_logout_redirect_uri: location.origin + '/home2', scope: 'openid profile email',
  userStore: new oidc.WebStorageStateStore({ store: window.localStorage }),
  extraQueryParams: { audience: 'polis' },
});
window.mgr = mgr;
window.ready = (async () => {
  const q = new URLSearchParams(location.search);
  if ((q.has('code') || q.has('error')) && q.has('state')) {
    try { await mgr.signinCallback(); } catch (e) { window.callbackError = String(e && e.message || e); }
    if (window.parent === window) history.replaceState(null, '', '/home2');
  }
  window.user = await mgr.getUser();
  document.getElementById('out').textContent = window.user ? 'Signed in as ' + window.user.profile.email : 'Signed out';
})();
</script></body></html>`;

function verify(jwks, token, issuer) {
  const [h, p, s] = token.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  assert.ok(jwk && header.alg === 'RS256');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url')));
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, 'polis');
  return claims;
}

(async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-oidc-e2e-'));
  const stack = await startStack({
    mail: true,
    pages: { '/home2': CONSOLE, '/oidc-client-ts.js': lib },
    env: (base) => {
      const file = path.join(cfgDir, 'site.json');
      fs.writeFileSync(file, JSON.stringify({ oidc: { enabled: true, audience: 'polis', redirectUris: [base], postLogoutRedirectUris: [`${base}/home2`] } }));
      return { FORUM_SITE_CONFIG: file, FORUM_OIDC_DEV_HTTP: '1', POLIS_ADMIN_EMAILS: ADMIN };
    },
  });
  const browser = await chromium.launch();
  let failed = false;
  let page;
  try {
    const issuer = `${stack.base}/oidc`;
    page = await (await browser.newContext()).newPage();
    const step = async (name) => { console.log('ok -', name); if (shots) await page.screenshot({ path: path.join(shots, `oidc-${name.replace(/\W+/g, '-')}.png`) }); };

    await page.goto(`${stack.base}/home2`);
    await page.evaluate(() => window.ready);
    assert.equal(await page.evaluate(() => window.user), null);
    page.evaluate(() => { window.mgr.signinRedirect(); }).catch(() => {});
    await page.waitForURL(/\/oidc\/authorize\?/);
    await page.getByText('Sign in to the Polis console').first().waitFor();
    await step('the console sends the browser to the sign-in page');

    await page.fill('#email', ADMIN);
    await page.click('button[type=submit]');
    await page.getByText('Check your email').waitFor();
    await step('the form emails a link');

    const mail = stack.mails().reverse().find((m) => m.to === ADMIN);
    const link = /https?:\S+\/oidc\/verify\?t=[A-Za-z0-9_-]+/.exec(mail.text)[0];
    await page.goto(link);
    await page.click('button[type=submit]');
    await page.waitForURL(`${stack.base}/home2`);
    await page.waitForFunction(() => window.user || window.callbackError);
    assert.equal(await page.evaluate(() => window.callbackError), undefined);
    const user = await page.evaluate(() => ({ at: window.user.access_token, profile: window.user.profile, expires: window.user.expires_in }));
    assert.equal(user.profile.email, ADMIN);
    assert.match(user.profile.sub, /^forum\|/);
    assert.ok(user.expires > 3500);
    const jwks = await (await fetch(`${issuer}/jwks`)).json();
    const claims = verify(jwks, user.at, issuer);
    assert.equal(claims.email, ADMIN);
    assert.equal(claims.sub, user.profile.sub);
    await page.getByText(`Signed in as ${ADMIN}`).waitFor();
    await step('the link signs in and the console holds a token Polis accepts');

    const renewed = await page.evaluate(async () => {
      const u = await window.mgr.signinSilent();
      return { at: u.access_token, sub: u.profile.sub };
    });
    assert.notEqual(renewed.at, user.at);
    assert.equal(renewed.sub, user.profile.sub);
    verify(jwks, renewed.at, issuer);
    await step('a silent renew in a hidden frame gets a new token without an email');

    // Polis's SignOut: forget the user, then the provider's end-session endpoint.
    await page.evaluate(async () => { await window.mgr.removeUser(); window.mgr.signoutRedirect(); }).catch(() => {});
    await page.waitForURL(`${stack.base}/home2`);
    await page.getByText('Signed out').waitFor();
    const after = await page.evaluate(() => window.mgr.signinSilent().then(() => 'signed in', (e) => e.error || e.message));
    assert.equal(after, 'login_required');
    await step('sign-out ends the session at the hub');
  } catch (e) {
    failed = true;
    console.error('not ok -', e.stack || e);
    if (page) console.error('at', page.url(), '\n', (await page.innerText('body').catch(() => '')).slice(0, 600));
    console.error(stack.log().split('\n').slice(-20).join('\n'));
  } finally {
    await browser.close();
    await stack.stop();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
})();
