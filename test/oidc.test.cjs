// The Polis console's sign-in served by the hub (server/oidc.js): the whole
// code flow with PKCE as oidc-client-ts runs it, the tokens checked the way
// the Polis server checks them, and every refusal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { startHub } = require('./hub.cjs');

const OWNER = 'ada@example.org';        // POLIS_ADMIN_EMAILS
const ADDED = 'bo@example.org';         // an admin added on the admin page
const EXTRA = 'eve@example.org';        // oidc.extraEmails: the console only
const STRANGER = 'sam@example.org';
const CLIENT = 'polis-admin';
const AUDIENCE = 'polis-test-api';
const CONSOLE = 'https://forum.example.org';          // where Polis's console lives
const LOGGED_OUT = 'https://forum.example.org/home2';

function oidcConfig(t, oidc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-oidc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'site.json');
  fs.writeFileSync(file, JSON.stringify({ storagePrefix: 'forum', oidc }));
  return { file, dir };
}

const SETTINGS = {
  enabled: true, clientId: CLIENT, audience: AUDIENCE,
  redirectUris: [CONSOLE], postLogoutRedirectUris: [LOGGED_OUT], extraEmails: [EXTRA],
};

async function start(t, { oidc = {}, env = {}, state } = {}) {
  const cfg = oidcConfig(t, { ...SETTINGS, ...oidc });
  const hub = await startHub(t, {
    outboxMail: true,
    state: state || { admins: { [ADDED]: { addedBy: OWNER, added: Date.now() } } },
    env: { FORUM_SITE_CONFIG: cfg.file, FORUM_OIDC_DEV_HTTP: '1', POLIS_ADMIN_EMAILS: OWNER, ...env },
  });
  hub.issuer = hub.base + '/oidc';
  hub.cfgDir = cfg.dir;
  return hub;
}

// A browser's cookies for the hub.
function browser(ip = '203.0.113.7') {
  const jar = {};
  return {
    jar,
    headers(extra = {}) {
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      return { 'X-Forwarded-For': ip, ...(cookie ? { Cookie: cookie } : {}), ...extra };
    },
    keep(res) {
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const name = pair.slice(0, pair.indexOf('=')), value = pair.slice(pair.indexOf('=') + 1);
        if (!value || /Max-Age=0\b/i.test(line)) delete jar[name]; else jar[name] = value;
      }
      return res;
    },
  };
}

// A GET with the path sent as it is (fetch would normalise it first).
function rawGet(base, p, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    require('node:http').get({ hostname, port, path: p, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

// What oidc-client-ts sends: a fresh PKCE pair, state and nonce.
function request(over = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const params = {
    client_id: CLIENT, redirect_uri: CONSOLE, response_type: 'code', scope: 'openid profile email',
    state: crypto.randomBytes(16).toString('hex'), nonce: crypto.randomBytes(16).toString('hex'),
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    audience: AUDIENCE, ...over,
  };
  for (const [k, v] of Object.entries(params)) if (v === undefined) delete params[k];
  return { verifier, params };
}

const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function authorize(hub, b, params) {
  return b.keep(await fetch(`${hub.issuer}/authorize?${new URLSearchParams(params)}`, { headers: b.headers(), redirect: 'manual' }));
}

// The page's form, as the browser posts it.
async function postForm(hub, b, route, fields, headers = { Origin: hub.base }) {
  return b.keep(await fetch(hub.issuer + route, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
    headers: b.headers({ 'Content-Type': 'application/x-www-form-urlencoded', ...headers }),
  }));
}

async function signInForm(hub, b, params) {
  const r = await authorize(hub, b, params);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Sign in to the Polis console/);
  return {
    csrf: /name="csrf" value="([^"]+)"/.exec(html)[1],
    q: unescape(/name="q" value="([^"]*)"/.exec(html)[1]),
    html, headers: r.headers,
  };
}

async function askForLink(hub, b, params, email) {
  const { csrf, q } = await signInForm(hub, b, params);
  return postForm(hub, b, '/signin', { csrf, q, email });
}

function linkFor(hub, email) {
  const mail = hub.mails().reverse().find((m) => m.to === email && /Polis console/.test(m.subject));
  assert.ok(mail, 'a sign-in email went out');
  return /\/oidc\/verify\?t=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
}

// From the authorization request to the code, the way a person does it:
// the email form, the emailed link, its page's button.
async function codeBySignIn(hub, b, params, email = OWNER) {
  const asked = await askForLink(hub, b, params, email);
  assert.equal(asked.status, 200);
  assert.match(await asked.text(), /Check your email/);
  const t = linkFor(hub, email);
  const page = await fetch(`${hub.issuer}/verify?t=${t}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post"/);
  const v = await postForm(hub, b, `/verify?t=${t}`, {});
  assert.equal(v.status, 303);
  assert.ok(b.jar.forum_oidc, 'the sign-in session cookie is set');
  assert.match(v.headers.get('set-cookie'), /forum_oidc=[^;]+; Path=\/oidc; HttpOnly; Secure; SameSite=Strict/);
  const back = b.keep(await fetch(hub.base + v.headers.get('location'), { headers: b.headers(), redirect: 'manual' }));
  return codeFrom(back, params);
}

function codeFrom(res, params) {
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get('location'));
  assert.equal(to.origin + to.pathname, CONSOLE + '/');
  assert.equal(to.searchParams.get('error'), null, `no error: ${to.searchParams.get('error_description')}`);
  assert.equal(to.searchParams.get('state'), params.state);
  return to.searchParams.get('code');
}

const redeem = (hub, fields, ip = '203.0.113.7') => fetch(`${hub.issuer}/token`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip },
  body: new URLSearchParams(Array.isArray(fields) ? fields : Object.entries(fields).filter(([, v]) => v !== undefined)).toString(),
});

const exchange = (hub, code, req, over = {}) => redeem(hub, {
  grant_type: 'authorization_code', code, redirect_uri: req.params.redirect_uri,
  code_verifier: req.verifier, client_id: CLIENT, ...over,
});

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));

// What the Polis server does with an access token (express-jwt + jwks-rsa):
// RS256 only, the key named by kid from JWKS_URI, iss and aud exactly.
async function verifyAsPolis(jwksUri, token, { issuer, audience }) {
  const [h, p, s] = token.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  assert.equal(header.alg, 'RS256');
  const { keys } = await (await fetch(jwksUri)).json();
  const jwk = keys.find((k) => k.kid === header.kid);
  assert.ok(jwk, 'the token names a key from the JWKS');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url')), 'signature');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, audience);
  const now = Date.now() / 1000;
  assert.ok(claims.exp > now && claims.exp <= now + 3601, 'expires in about an hour');
  // Polis takes a token with these for one of its own participant tokens.
  for (const k of ['standard_user_participant', 'xid_participant', 'anonymous_participant', 'oidc_sub', 'xid']) assert.equal(claims[k], undefined);
  return { header, claims };
}

test('the Polis console signs in by the emailed link: code flow with PKCE, tokens Polis accepts', async (t) => {
  const hub = await start(t);
  const disc = await (await fetch(`${hub.issuer}/.well-known/openid-configuration`)).json();
  assert.equal(disc.issuer, hub.issuer);
  assert.equal(disc.authorization_endpoint, `${hub.issuer}/authorize`);
  assert.equal(disc.token_endpoint, `${hub.issuer}/token`);
  assert.equal(disc.jwks_uri, `${hub.issuer}/jwks`);
  assert.equal(disc.userinfo_endpoint, `${hub.issuer}/userinfo`);
  assert.equal(disc.end_session_endpoint, `${hub.issuer}/logout`);
  assert.deepEqual(disc.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(disc.response_types_supported, ['code']);

  const b = browser();
  const req = request();
  const form = await signInForm(hub, b, req.params);
  assert.equal(form.headers.get('x-frame-options'), 'DENY');
  // Not no-referrer: then browsers send "Origin: null" on the form's post.
  assert.equal(form.headers.get('referrer-policy'), 'strict-origin');
  assert.ok(b.jar['__Host-forum_oidc_b'], 'the page ties the sign-in to this browser');
  const code = await codeBySignIn(hub, b, req.params);
  const r = await exchange(hub, code, req);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const tokens = await r.json();
  assert.equal(tokens.token_type, 'Bearer');
  assert.ok(tokens.expires_in > 3500 && tokens.expires_in <= 3600);

  const { header, claims } = await verifyAsPolis(disc.jwks_uri, tokens.access_token, { issuer: hub.issuer, audience: AUDIENCE });
  assert.equal(claims.email, OWNER);
  assert.equal(claims.email_verified, true);
  assert.match(claims.sub, /^forum\|[A-Za-z0-9_-]{22}$/);
  assert.ok(!claims.sub.includes('ada'), 'sub is not the address');
  const { keys } = await (await fetch(disc.jwks_uri)).json();
  assert.deepEqual(keys.map((k) => k.kid), [header.kid]);
  assert.equal(keys[0].d, undefined, 'only the public key is published');

  const id = claimsOf(tokens.id_token);
  assert.equal(id.iss, hub.issuer);
  assert.equal(id.aud, CLIENT);
  assert.equal(id.sub, claims.sub);
  assert.equal(id.nonce, req.params.nonce);
  assert.equal(id.email, OWNER);
  assert.equal(id.at_hash, crypto.createHash('sha256').update(tokens.access_token).digest().subarray(0, 16).toString('base64url'));
  assert.equal(JSON.parse(Buffer.from(tokens.id_token.split('.')[0], 'base64url')).kid, header.kid);

  const info = await fetch(`${hub.issuer}/userinfo`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(info.status, 200);
  assert.deepEqual(await info.json(), { sub: claims.sub, email: OWNER, email_verified: true });
  // An ID token is not an access token.
  assert.equal((await fetch(`${hub.issuer}/userinfo`, { headers: { Authorization: `Bearer ${tokens.id_token}` } })).status, 401);
  assert.equal((await fetch(`${hub.issuer}/userinfo`, { headers: { Authorization: 'Bearer nonsense' } })).status, 401);

  // While the session lasts: a new code at once (the console's silent renew,
  // prompt=none in a hidden frame), for the same subject.
  const again = request({ prompt: 'none' });
  const code2 = codeFrom(await authorize(hub, b, again.params), again.params);
  const t2 = await (await exchange(hub, code2, again)).json();
  assert.equal(claimsOf(t2.access_token).sub, claims.sub);
  // prompt=login asks for the email again, and does not loop once it's given.
  const login = request({ prompt: 'login' });
  await signInForm(hub, b, login.params);
  const code3 = await codeBySignIn(hub, b, login.params);
  assert.equal((await exchange(hub, code3, login)).status, 200);

  // The key file: made on first start, readable by its owner only.
  const keyFile = path.join(hub.dir, 'oidc-key.pem');
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  // Nothing logged carries an address, a code or a token; the state file keeps
  // only the session's hash.
  const log = hub.log();
  for (const secret of [OWNER, code, code2, tokens.access_token, tokens.id_token, b.jar.forum_oidc]) assert.ok(!log.includes(secret), 'not in the log');
  assert.match(log, /oidc: tokens issued/);
  const state = JSON.stringify(hub.readState());
  assert.ok(!state.includes(b.jar.forum_oidc));
  assert.match(state, /"kind": ?"console"/);
});

test('refusals: unknown client or redirect_uri, PKCE missing or wrong, codes reused or expired', async (t) => {
  const hub = await start(t, { env: { FORUM_OIDC_TEST_CODE_TTL_MS: '1500' } });
  const b = browser();

  // A path that only normalises out of /oidc/ is answered by the provider
  // (its 404 says no-store), never by the hub's other routes: the
  // external-request gate let it in as /oidc/.
  for (const p of ['/oidc/%2e%2e/wa/send', '/oidc/%2E%2E/public/admin/state', '/oidc/x/%2e%2e/%2e%2e/_gate/comments']) {
    const r = await rawGet(hub.base, p, { 'X-External-Request': '1' });
    assert.equal(r.status, 404, p);
    assert.equal(r.headers['cache-control'], 'no-store', p);
  }

  // A bad client_id or redirect_uri: a page, never a redirect.
  for (const over of [{ redirect_uri: 'https://evil.example.net' }, { redirect_uri: CONSOLE + '/' }, { redirect_uri: undefined }, { client_id: 'other' }]) {
    const r = await authorize(hub, b, request(over).params);
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.equal(r.headers.get('location'), null);
  }
  // Errors after that go back to the console, with its state.
  const errorOf = async (over) => {
    const req = request(over);
    const r = await authorize(hub, b, req.params);
    assert.equal(r.status, 302);
    const to = new URL(r.headers.get('location'));
    assert.equal(to.searchParams.get('state'), req.params.state);
    assert.equal(to.searchParams.get('code'), null);
    return to.searchParams.get('error');
  };
  assert.equal(await errorOf({ code_challenge: undefined }), 'invalid_request');
  assert.equal(await errorOf({ code_challenge_method: undefined }), 'invalid_request');
  assert.equal(await errorOf({ code_challenge_method: 'plain' }), 'invalid_request');
  assert.equal(await errorOf({ response_type: 'token' }), 'unsupported_response_type');
  assert.equal(await errorOf({ scope: 'profile email' }), 'invalid_scope');
  assert.equal(await errorOf({ audience: 'someone-else' }), 'invalid_request');
  assert.equal(await errorOf({ prompt: 'none' }), 'login_required');

  // The form needs this site's origin, and the page's token for this browser.
  const { csrf, q } = await signInForm(hub, b, request().params);
  const form = { csrf, q };
  assert.equal((await postForm(hub, b, '/signin', { ...form, email: OWNER }, {})).status, 403);
  assert.equal((await postForm(hub, b, '/signin', { ...form, email: OWNER }, { Origin: 'https://evil.example.net' })).status, 403);
  assert.equal((await postForm(hub, b, '/signin', { ...form, csrf: 'x'.repeat(43), email: OWNER })).status, 403);
  assert.equal((await postForm(hub, browser(), '/signin', { ...form, email: OWNER })).status, 403, 'another browser');
  assert.equal(hub.mails().length, 0);

  // The token endpoint.
  const req = request();
  const code = await codeBySignIn(hub, b, req.params);
  const sibReq = request();
  const sib = codeFrom(await authorize(hub, b, sibReq.params), sibReq.params);
  const err = async (r) => [r.status, (await r.json()).error];
  assert.deepEqual(await err(await exchange(hub, code, req, { client_id: 'other' })), [401, 'invalid_client']);
  assert.deepEqual(await err(await exchange(hub, code, req, { grant_type: 'refresh_token' })), [400, 'unsupported_grant_type']);
  assert.deepEqual(await err(await exchange(hub, 'no-such-code', req)), [400, 'invalid_grant']);
  // The first try uses the code up, even when it fails.
  assert.deepEqual(await err(await exchange(hub, code, req, { code_verifier: crypto.randomBytes(32).toString('base64url') })), [400, 'invalid_grant']);
  assert.deepEqual(await err(await exchange(hub, code, req)), [400, 'invalid_grant'], 'reused');
  // A reused code ends the session it came from: the next request asks
  // again, and a code it issued before is refused.
  assert.equal((await authorize(hub, b, request().params)).status, 200);
  assert.deepEqual(await err(await exchange(hub, sib, sibReq)), [400, 'invalid_grant'], 'code from an ended session');

  const next = request();
  const fresh = await codeBySignIn(hub, b, next.params);
  assert.deepEqual(await err(await exchange(hub, fresh, next, { code_verifier: undefined })), [400, 'invalid_grant'], 'no verifier');
  const other = request();
  const c2 = codeFrom(await authorize(hub, b, other.params), other.params);
  assert.deepEqual(await err(await exchange(hub, c2, other, { redirect_uri: CONSOLE + '/x' })), [400, 'invalid_grant'], 'redirect_uri differs');
  const late = request();
  const c3 = codeFrom(await authorize(hub, b, late.params), late.params);
  await sleep(1700);
  assert.deepEqual(await err(await exchange(hub, c3, late)), [400, 'invalid_grant'], 'expired');
  const ok = request();
  const c4 = codeFrom(await authorize(hub, b, ok.params), ok.params);
  assert.equal((await exchange(hub, c4, ok)).status, 200);
  // A form body only, and the parameters once each.
  const json = await fetch(`${hub.issuer}/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.deepEqual(await err(json), [400, 'invalid_request']);
  const twice = await redeem(hub, [['grant_type', 'authorization_code'], ['code', 'a'], ['code', 'b'], ['client_id', CLIENT]]);
  assert.deepEqual(await err(twice), [400, 'invalid_request']);
});

test('only admins and the listed addresses get a link; a console session is not an admin session', async (t) => {
  const hub = await start(t);
  const b = browser();

  const refused = await askForLink(hub, b, request().params, STRANGER);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /can’t sign in to the Polis console: only the forum’s admins can/);
  assert.equal(hub.mails().filter((m) => m.to === STRANGER).length, 0);
  assert.ok(!hub.log().includes(STRANGER), 'the refusal logs no address');

  // An admin added on the admin page, and an address listed for the console only.
  const subs = new Set();
  for (const email of [ADDED, EXTRA]) {
    const who = browser('198.51.100.' + email.length);
    const req = request();
    const code = await codeBySignIn(hub, who, req.params, email);
    const tokens = await (await exchange(hub, code, req)).json();
    assert.equal(claimsOf(tokens.access_token).email, email);
    subs.add(claimsOf(tokens.access_token).sub);
    who.tokens = tokens;
    // The console's session cookie never opens the admin page.
    const me = await fetch(`${hub.base}/public/admin/me`, { headers: { Cookie: `forum_admin=${who.jar.forum_oidc}` } });
    assert.equal(me.status, 401);
    if (email === ADDED) b.added = who;
  }
  assert.equal(subs.size, 2, 'one subject per person');

  // An admin link is not a console link, and the other way round.
  const origin = { Origin: hub.base, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${hub.base}/public/admin/login`, { method: 'POST', headers: origin, body: JSON.stringify({ email: OWNER }) })).status, 200);
  const adminMail = hub.mails().reverse().find((m) => m.to === OWNER && /admin/.test(m.subject));
  const adminToken = /\/public\/admin\/verify\?t=([A-Za-z0-9_-]+)/.exec(adminMail.text)[1];
  assert.equal((await fetch(`${hub.issuer}/verify?t=${adminToken}`)).status, 410);
  await askForLink(hub, browser('198.51.100.40'), request().params, OWNER);
  const consoleToken = linkFor(hub, OWNER);
  const wrong = await fetch(`${hub.base}/public/admin/verify?t=${consoleToken}`, { method: 'POST', headers: { Origin: hub.base }, redirect: 'manual' });
  assert.equal(wrong.headers.get('location'), '/admin?link=expired');
  // The admin page's own sign-in still works, and its owner removes Bo.
  const v = await fetch(`${hub.base}/public/admin/verify?t=${adminToken}`, { method: 'POST', headers: { Origin: hub.base }, redirect: 'manual' });
  assert.equal(v.status, 303);
  const adminCookie = 'forum_admin=' + /forum_admin=([A-Za-z0-9_-]+)/.exec(v.headers.get('set-cookie'))[1];
  const removed = await fetch(`${hub.base}/public/admin/admin-remove`, { method: 'POST', headers: { ...origin, Cookie: adminCookie }, body: JSON.stringify({ email: ADDED }) });
  assert.equal(removed.status, 200);
  // Bo's console session is over, and the hub no longer answers for his token
  // (Polis itself accepts it until it expires, within the hour).
  assert.equal((await authorize(hub, b.added, request().params)).status, 200, 'asked to sign in again');
  assert.equal((await fetch(`${hub.issuer}/userinfo`, { headers: { Authorization: `Bearer ${b.added.tokens.access_token}` } })).status, 401);
  assert.equal((await askForLink(hub, b.added, request().params, ADDED)).status, 403);
});

test('a link signs in only the browser that asked for it', async (t) => {
  const hub = await start(t);
  const first = browser('203.0.113.20');
  const other = browser('203.0.113.21');
  const req = request();
  assert.equal((await askForLink(hub, first, req.params, OWNER)).status, 200);
  const t1 = linkFor(hub, OWNER);
  // Another browser (or someone who asked for a link to their own address
  // and sent it to an admin): nothing is signed in, the link isn't used up.
  for (const [b, why] of [[other, 'no binding cookie'], [browser('203.0.113.22'), 'another binding cookie']]) {
    if (why === 'another binding cookie') await authorize(hub, b, request().params);
    const v = await postForm(hub, b, `/verify?t=${t1}`, {});
    assert.equal(v.status, 403, why);
    assert.equal(v.headers.get('location'), null);
    assert.match(await v.text(), /Open this link where you asked for it/);
    assert.equal(b.jar.forum_oidc, undefined, why);
  }
  // A second binding cookie (planted from another subdomain) counts as none.
  const planted = browser('203.0.113.20');
  Object.assign(planted.jar, first.jar);
  const twice = await fetch(`${hub.issuer}/verify?t=${t1}`, { method: 'POST', redirect: 'manual',
    headers: { ...planted.headers({ Origin: hub.base }), Cookie: `${planted.headers().Cookie}; __Host-forum_oidc_b=${'A'.repeat(43)}` } });
  assert.equal(twice.status, 403);
  // Without this site's origin the button does nothing.
  assert.equal((await postForm(hub, first, `/verify?t=${t1}`, {}, {})).status, 403);
  // The browser that asked finishes with the same link.
  const v = await postForm(hub, first, `/verify?t=${t1}`, {});
  assert.equal(v.status, 303);
  assert.ok(first.jar.forum_oidc);
  assert.ok(codeFrom(await authorize(hub, first, req.params), req.params));
  assert.equal((await authorize(hub, other, request().params)).status, 200, 'the other browser still asks');
});

test('sign-out ends the session, and goes back only to a listed address', async (t) => {
  const hub = await start(t);
  const b = browser();
  const req = request();
  await codeBySignIn(hub, b, req.params);
  const earlyReq = request();
  const early = codeFrom(await authorize(hub, b, earlyReq.params), earlyReq.params);
  const err = async (res) => [res.status, (await res.json()).error];
  const r = b.keep(await fetch(`${hub.issuer}/logout?${new URLSearchParams({ client_id: CLIENT, post_logout_redirect_uri: LOGGED_OUT, audience: AUDIENCE })}`, { headers: b.headers(), redirect: 'manual' }));
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), LOGGED_OUT);
  assert.equal(b.jar.forum_oidc, undefined, 'cookie cleared');
  // A code issued before signing out no longer works.
  assert.deepEqual(await err(await exchange(hub, early, earlyReq)), [400, 'invalid_grant'], 'code from an ended session');
  const silent = request({ prompt: 'none' });
  const to = new URL((await authorize(hub, b, silent.params)).headers.get('location'));
  assert.equal(to.searchParams.get('error'), 'login_required');

  await codeBySignIn(hub, b, request().params);
  for (const elsewhere of ['https://evil.example.net/', LOGGED_OUT + '/x']) {
    const out = await fetch(`${hub.issuer}/logout?post_logout_redirect_uri=${encodeURIComponent(elsewhere)}`, { headers: b.headers(), redirect: 'manual' });
    assert.equal(out.status, 200);
    assert.equal(out.headers.get('location'), null);
  }
});

test('rate limits: authorization requests, token requests, sign-in links', async (t) => {
  const hub = await start(t);
  const b = browser('192.0.2.1');
  for (let i = 0; i < 60; i++) assert.equal((await authorize(hub, b, request().params)).status, 200);
  const busy = new URL((await authorize(hub, b, request().params)).headers.get('location'));
  assert.equal(busy.searchParams.get('error'), 'temporarily_unavailable');
  assert.equal((await authorize(hub, browser('192.0.2.2'), request().params)).status, 200, 'another connection is not held up');

  for (let i = 0; i < 30; i++) assert.equal((await redeem(hub, { grant_type: 'authorization_code', code: 'x', client_id: CLIENT }, '192.0.2.3')).status, 400);
  assert.equal((await redeem(hub, { grant_type: 'authorization_code', code: 'x', client_id: CLIENT }, '192.0.2.3')).status, 429);

  // Links: 10 requests an hour from one connection (the admin page's limit,
  // shared), and 3 links an hour to one address from anywhere.
  const one = browser('192.0.2.4');
  const form = await signInForm(hub, one, request().params);
  for (let i = 0; i < 10; i++) await postForm(hub, one, '/signin', { csrf: form.csrf, q: form.q, email: `nobody${i}@example.org` });
  const tooMany = await postForm(hub, one, '/signin', { csrf: form.csrf, q: form.q, email: OWNER });
  assert.equal(tooMany.status, 429);
  assert.match(await tooMany.text(), /Too many tries/);
  for (let i = 0; i < 3; i++) assert.equal((await askForLink(hub, browser(`192.0.2.${10 + i}`), request().params, EXTRA)).status, 200);
  const fourth = await askForLink(hub, browser('192.0.2.20'), request().params, EXTRA);
  assert.equal(fourth.status, 429);
  assert.equal(hub.mails().filter((m) => m.to === EXTRA).length, 3);
});

test('switched off: every /oidc/ route answers 404', async (t) => {
  for (const site of [null, { enabled: false, redirectUris: [CONSOLE] }]) {
    const env = { FORUM_OIDC_DEV_HTTP: '1' };
    if (site) env.FORUM_SITE_CONFIG = oidcConfig(t, site).file;
    const hub = await startHub(t, { env });
    for (const route of ['/.well-known/openid-configuration', '/jwks', '/authorize?client_id=polis-admin', '/userinfo', '/logout']) {
      assert.equal((await fetch(hub.base + '/oidc' + route)).status, 404, route);
      assert.equal((await fetch(hub.base + '/oidc' + route, { headers: { 'X-External-Request': '1' } })).status, 404, route);
    }
    assert.equal((await fetch(hub.base + '/oidc/token', { method: 'POST', body: 'x' })).status, 404);
    assert.ok(!fs.existsSync(path.join(hub.dir, 'oidc-key.pem')), 'no key made');
    assert.ok(!hub.log().includes('oidc:'));
  }
});

test('start-up refuses an http issuer, the participant key, and settings that cannot work', async (t) => {
  const refuse = async (oidc, env, why) => {
    const cfg = oidcConfig(t, { ...SETTINGS, ...oidc });
    await assert.rejects(startHub(t, { env: { FORUM_SITE_CONFIG: cfg.file, FORUM_OIDC_DEV_HTTP: '1', ...env } }), why);
  };
  await refuse({}, { FORUM_OIDC_DEV_HTTP: '' }, /issuer http:\/\/127\.0\.0\.1:\d+\/oidc must be https/);
  await refuse({ redirectUris: ['http://forum.example.org'] }, { FORUM_OIDC_DEV_HTTP: '', POLIS_PUBLIC_URL: 'https://forum.example.org' }, /redirectUris\[0\] must be an https address/);
  await refuse({ redirectUris: [] }, {}, /oidc\.redirectUris must list/);
  await refuse({ redirectUris: ['https://forum.example.org/#x'] }, {}, /without a #fragment/);
  await refuse({ audience: CLIENT }, {}, /must differ/);
  await refuse({ extraEmails: ['not an address'] }, {}, /extraEmails\[0\]/);
  // The participant JWT key, by path or as a copy.
  const dir = oidcConfig(t, {}).dir;
  const key = path.join(dir, 'shared.pem');
  fs.writeFileSync(key, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await refuse({}, { POLIS_JWT_KEY: key, FORUM_OIDC_KEY: key }, /must not be the participant JWT key/);
  const copy = path.join(dir, 'copy.pem');
  fs.copyFileSync(key, copy);
  await refuse({}, { POLIS_JWT_KEY: key, FORUM_OIDC_KEY: copy }, /is the participant JWT key/);
  // ...or as the previous key.
  fs.copyFileSync(key, path.join(dir, 'mine.previous.pem'));
  await refuse({}, { POLIS_JWT_KEY: key, FORUM_OIDC_KEY: path.join(dir, 'mine.pem') }, /mine\.previous\.pem is the participant JWT key/);
  // Polis tells participant tokens from the console's by issuer.
  await refuse({}, { POLIS_JWT_ISS: 'http://127.0.0.1:1/oidc/', POLIS_PUBLIC_URL: 'http://127.0.0.1:1' }, /POLIS_JWT_ISS must differ/);
});

test('key rotation: the previous key stays published, new tokens use the new one', async (t) => {
  const dir = oidcConfig(t, {}).dir;
  const keyFile = path.join(dir, 'oidc-key.pem');
  const before = await start(t, { env: { FORUM_OIDC_KEY: keyFile } });
  const b1 = browser();
  const r1 = request();
  const old = await (await exchange(before, await codeBySignIn(before, b1, r1.params), r1)).json();
  const oldKid = JSON.parse(Buffer.from(old.access_token.split('.')[0], 'base64url')).kid;

  fs.renameSync(keyFile, path.join(dir, 'oidc-key.previous.pem'));
  const after = await start(t, { env: { FORUM_OIDC_KEY: keyFile } });
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const { keys } = await (await fetch(`${after.issuer}/jwks`)).json();
  assert.equal(keys.length, 2);
  assert.equal(keys[1].kid, oldKid);
  const b2 = browser();
  const r2 = request();
  const fresh = await (await exchange(after, await codeBySignIn(after, b2, r2.params), r2)).json();
  const { header } = await verifyAsPolis(`${after.issuer}/jwks`, fresh.access_token, { issuer: after.issuer, audience: AUDIENCE });
  assert.equal(header.kid, keys[0].kid);
  assert.notEqual(header.kid, oldKid);
  // A token signed before the rotation still verifies against the new JWKS.
  const [h, p, s] = old.access_token.split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: keys[1], format: 'jwk' }), Buffer.from(s, 'base64url')));
});
