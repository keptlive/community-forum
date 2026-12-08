// Sign-in for the Polis admin console, served by the hub: a small OpenID
// Connect provider, so a site needs no outside login company. Off unless the
// site config (FORUM_SITE_CONFIG) has "oidc": { "enabled": true, ... }; see
// docs/self-hosted-sign-in.md. Any other OIDC provider (Auth0, ...) still
// works: this is only one more choice for Polis's AUTH_ISSUER.
//
// Who: the forum's admins (POLIS_ADMIN_EMAILS and the admins added on the
// admin page) and the addresses in oidc.extraEmails. They sign in with the
// admin page's emailed link (server/admin.js: the same one-time links and the
// same limits), which opens a 12-hour sign-in session held in an HttpOnly,
// SameSite=Strict cookie scoped to /oidc. While it lasts, the console gets new
// tokens without another email: oidc-client-ts renews them in a hidden frame
// (prompt=none). No refresh tokens, so nothing long-lived sits in the
// browser's storage.
//
// Endpoints, under the issuer <origin of POLIS_PUBLIC_URL>/oidc:
//   GET  /.well-known/openid-configuration  discovery
//   GET  /jwks                              the public signing keys
//   GET  /authorize                         authorization code flow; PKCE S256 required
//   POST /signin                            the sign-in page's form: emails a link
//   GET  /verify?t=                         the emailed link: a page whose button (POST) signs in,
//                                           only in the browser that asked for the link
//   POST /token                             code -> access token + ID token
//   GET  /userinfo                          sub, email, email_verified (POST too)
//   GET  /logout                            ends the sign-in session (RP-initiated logout)
//
// Tokens are RS256 JWTs signed with a key of their own (oidc-key.pem next to
// the state file, made on first start, mode 600), never the participant JWT
// key. The access token is for Polis (aud = oidc.audience) and carries the
// address the hub proved with its link, with email_verified: true; sub is an
// HMAC of the address, not the address. Codes (one use, 60 seconds) and the
// per-connection limits live in memory; sign-in sessions are kept with the
// admin page's in the state file. Nothing logged here carries a code, a
// token or an email address.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PREFIX = '/oidc';
// The cookie that ties an emailed link to the browser that asked for it.
// __Host-: no other subdomain of the site's domain can set it (so Path=/).
const BIND = '__Host-forum_oidc_b';
const SCOPES = ['openid', 'profile', 'email'];
const TOKEN_TTL = 3600;                 // seconds
const MAX_CODES = 2000;
// Per connection (hashed address): [requests, window].
const LIMITS = { authorize: [60, 10 * 60000], token: [30, 10 * 60000], userinfo: [60, 10 * 60000] };
const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'nonce', 'code_challenge',
  'code_challenge_method', 'prompt', 'max_age', 'audience', 'response_mode', 'request', 'request_uri'];

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const hashHex = (s) => sha256(String(s)).toString('hex');
const random = (n = 32) => crypto.randomBytes(n).toString('base64url');
// Constant time, whatever the lengths.
const same = (a, b) => crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));

function fail(message) {
  throw new Error(`oidc: ${message} (docs/self-hosted-sign-in.md)`);
}

// The private key in `file`, made (RSA 2048, mode 600) when there is none.
function loadOrCreateKey(file) {
  let pem;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
    console.log(`oidc: made a new signing key, ${path.basename(file)}`);
  }
  if (fs.statSync(file).mode & 0o077) console.warn(`oidc: ${path.basename(file)} can be read by other users: chmod 600 it`);
  const key = crypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) fail(`${path.basename(file)} must be an RSA key of 2048 bits or more`);
  return key;
}

// The public JWK and its RFC 7638 thumbprint as kid.
function publicJwk(key) {
  const { kty, n, e } = (key.type === 'public' ? key : crypto.createPublicKey(key)).export({ format: 'jwk' });
  const kid = sha256(JSON.stringify({ e, kty, n })).toString('base64url');
  return { kty, n, e, kid, use: 'sig', alg: 'RS256' };
}

function uriList(list, name, devHttp) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) fail(`oidc.${name} must be a list of addresses`);
  return list.map((u, i) => {
    let url;
    try { url = new URL(u); } catch { fail(`oidc.${name}[${i}] is not an address`); }
    if (url.hash || (url.protocol !== 'https:' && !(devHttp && url.protocol === 'http:'))) {
      fail(`oidc.${name}[${i}] must be an https address without a #fragment`);
    }
    return String(u);
  });
}

function load(hub) {
  const cfg = (hub.siteConfig() || {}).oidc;
  if (!cfg || cfg.enabled !== true) return null;
  const { signIn } = hub;

  // FORUM_OIDC_DEV_HTTP=1: an http issuer and redirect addresses, for local
  // tests only. Browsers and Polis must never fetch tokens over plain http.
  const devHttp = process.env.FORUM_OIDC_DEV_HTTP === '1';
  const origin = new URL(hub.PUBLIC_URL).origin;
  const issuer = origin + PREFIX;
  if (!issuer.startsWith('https://') && !devHttp) fail(`the issuer ${issuer} must be https: set POLIS_PUBLIC_URL to the https address`);
  // Polis tells its own participant tokens from the console's by issuer.
  if (String(hub.PARTICIPANT_ISS || '').replace(/\/+$/, '') === issuer) fail(`POLIS_JWT_ISS must differ from the console sign-in's issuer ${issuer}`);

  const text = (v, name, dflt) => {
    if (v === undefined) return dflt;
    if (typeof v !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(v)) fail(`oidc.${name} must be a short string without spaces`);
    return v;
  };
  const clientId = text(cfg.clientId, 'clientId', 'polis-admin');
  const audience = text(cfg.audience, 'audience', 'polis');
  // The ID token's audience is the client: were they equal, an ID token
  // would pass as an access token.
  if (clientId === audience) fail('oidc.clientId and oidc.audience must differ');
  const redirectUris = uriList(cfg.redirectUris, 'redirectUris', devHttp);
  if (!redirectUris.length) fail('oidc.redirectUris must list the Polis console\'s address, e.g. ["https://forum.example.org"]');
  const logoutUris = uriList(cfg.postLogoutRedirectUris, 'postLogoutRedirectUris', devHttp);
  if (cfg.extraEmails !== undefined && !Array.isArray(cfg.extraEmails)) fail('oidc.extraEmails must be a list of addresses');
  const extraEmails = new Set((cfg.extraEmails || []).map((e, i) => {
    const email = String(e).trim().toLowerCase();
    if (!signIn.validEmail(email)) fail(`oidc.extraEmails[${i}] is not a plain email address`);
    return email;
  }));
  const allowed = (email) => !!email && (hub.isAdmin(email) || extraEmails.has(email));

  // The signing key, and the one before it while tokens it signed may still
  // be in use (key rotation: docs/self-hosted-sign-in.md).
  const keyFile = path.resolve(process.env.FORUM_OIDC_KEY || path.join(hub.STATE_DIR, 'oidc-key.pem'));
  if (keyFile === path.resolve(hub.PARTICIPANT_KEY)) fail('FORUM_OIDC_KEY must not be the participant JWT key (POLIS_JWT_KEY)');
  const key = loadOrCreateKey(keyFile);
  const jwk = publicJwk(key);
  let participantKid = null;
  try {
    participantKid = publicJwk(crypto.createPrivateKey(fs.readFileSync(hub.PARTICIPANT_KEY))).kid;
  } catch { /* no participant key yet */ }
  if (participantKid === jwk.kid) fail(`${path.basename(keyFile)} is the participant JWT key: the console needs a key of its own`);
  const prevFile = keyFile.replace(/\.pem$/i, '') + '.previous.pem';
  let prev = null;
  if (fs.existsSync(prevFile)) {
    prev = publicJwk(crypto.createPublicKey(fs.readFileSync(prevFile)));
    if (prev.kid === participantKid) fail(`${path.basename(prevFile)} is the participant JWT key: the console needs a key of its own`);
    if (prev.kid === jwk.kid) prev = null;
  }
  const jwks = { keys: prev ? [jwk, prev] : [jwk] };
  const verifyKeys = new Map(jwks.keys.map(k => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })]));

  const CODE_TTL = parseInt(process.env.FORUM_OIDC_TEST_CODE_TTL_MS || '', 10) || 60000;
  const csrfKey = crypto.randomBytes(32);
  const codes = new Map();                   // sha256(code) -> { ..., used }
  const rate = { authorize: {}, token: {}, userinfo: {} };

  const subjectOf = (email) => 'forum|' + crypto.createHmac('sha256', hub.LINK_SECRET()).update('oidc-sub\n' + email).digest('base64url').slice(0, 22);
  const csrfFor = (bind) => crypto.createHmac('sha256', csrfKey).update('signin\n' + bind).digest('base64url');
  const limited = (req, kind) => hub.throttled(rate[kind], hub.clientIp(req), ...LIMITS[kind]);

  // --- Responses ---

  function json(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
    return true;
  }

  function page(res, status, title, html, headers = {}) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      // strict-origin: the link's address (?t=) never goes out in a Referer,
      // not even to this site's own fonts. Not no-referrer: with that,
      // browsers send "Origin: null" on the page's form posts.
      'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'Referrer-Policy': 'strict-origin',
      ...headers,
    });
    res.end(hub.pageShell(title, html));
    return true;
  }

  // title and text are HTML: escape what came from outside.
  const message = (res, status, icon, title, text, headers) =>
    page(res, status, title, `<div class="icon">${icon}</div><h1>${title}</h1><p>${text}</p>`, headers);

  function redirect(res, status, location, headers = {}) {
    res.writeHead(status, { Location: location, 'Cache-Control': 'no-store', ...headers });
    res.end();
    return true;
  }

  // The client's address with these parameters added.
  function back(uri, params) {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
    return u.href;
  }

  const cookie = (name, value, maxAge, where = PREFIX) => `${name}=${value}; Path=${where}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
  // A cookie's value, only when the browser sent one of that name: a second
  // one was planted (by another subdomain of the site's domain, say), so
  // neither counts.
  const onlyCookie = (req, name) =>
    (String(req.headers.cookie || '').split(/;\s*/).filter(c => c.startsWith(name + '=')).length === 1 ? signIn.cookieOf(req, name) : null);

  // --- The authorization request ---

  // { page: [status, text] } while the client or its address is in doubt
  // (then never redirect), { redirectUri, state, error, description } to send
  // back to the client, or { request }.
  function checkRequest(params) {
    if (params.getAll('client_id').length !== 1 || !same(params.get('client_id'), clientId)) {
      return { page: [400, 'This sign-in request is for another app (unknown client_id). Check the console’s AUTH_CLIENT_ID.'] };
    }
    const redirectUri = params.getAll('redirect_uri').length === 1 ? params.get('redirect_uri') : '';
    if (!redirectUris.includes(redirectUri)) {
      return { page: [400, 'This sign-in request asks to go back to an address this forum doesn’t know (redirect_uri). Check oidc.redirectUris.'] };
    }
    const state = params.get('state');
    const no = (error, description) => ({ redirectUri, state, error, description });
    if (PARAMS.some(k => params.getAll(k).length > 1)) return no('invalid_request', 'a parameter is repeated');
    if (params.has('request') || params.has('request_uri')) return no('request_not_supported', 'request objects are not supported');
    if (params.get('response_type') !== 'code') return no('unsupported_response_type', 'only response_type=code');
    if (params.has('response_mode') && params.get('response_mode') !== 'query') return no('invalid_request', 'only response_mode=query');
    const asked = (params.get('scope') || '').split(' ').filter(Boolean);
    if (!asked.includes('openid')) return no('invalid_scope', 'the openid scope is required');
    const challenge = params.get('code_challenge') || '';
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return no('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    if (params.has('audience') && params.get('audience') !== audience) return no('invalid_request', 'unknown audience');
    const nonce = params.get('nonce');
    if ((state || '').length > 1024 || (nonce || '').length > 1024) return no('invalid_request', 'state or nonce too long');
    const prompt = (params.get('prompt') || '').split(' ').filter(Boolean);
    if (prompt.includes('none') && prompt.length > 1) return no('invalid_request', 'prompt=none goes alone');
    const maxAge = params.has('max_age') ? params.get('max_age') : null;
    if (maxAge !== null && !/^\d{1,9}$/.test(maxAge)) return no('invalid_request', 'max_age must be a number of seconds');
    return {
      request: {
        redirectUri, state, nonce, challenge, prompt, maxAge: maxAge === null ? null : Number(maxAge),
        scope: SCOPES.filter(sc => asked.includes(sc)).join(' '),
      },
    };
  }

  function currentSession(req) {
    const token = onlyCookie(req, 'forum_oidc');
    return token ? signIn.findSession(token, 'console', allowed) : null;
  }

  function pruneCodes() {
    const now = Date.now();
    for (const [k, c] of codes) if (now - c.created > CODE_TTL) codes.delete(k);
  }

  function issueCode(request, found) {
    pruneCodes();
    if (codes.size >= MAX_CODES) return null;
    const code = random();
    codes.set(hashHex(code), {
      redirectUri: request.redirectUri, challenge: request.challenge, nonce: request.nonce, scope: request.scope,
      email: found.session.email, authTime: found.session.created, sessionKey: found.key, sessionEnds: found.session.expires,
      created: Date.now(), used: false,
    });
    return code;
  }

  // The sign-in page. q: the authorization request as asked; note: HTML.
  function signInPage(res, status, q, bind, note, email = '', headers = {}) {
    return page(res, status, 'Sign in to the Polis console', `<div class="icon">🔑</div><h1>Sign in to the Polis console</h1>
<p>${note || 'Enter your admin email address. We’ll email you a link that signs you in.'}</p>
<form method="post" action="${PREFIX}/signin" style="margin-top:1.2rem;text-align:left">
<input type="hidden" name="csrf" value="${csrfFor(bind)}">
<input type="hidden" name="q" value="${hub.escHtml(q)}">
<label for="email" style="display:block;font-size:0.88rem;font-weight:600;margin-bottom:0.3rem">Email</label>
<input type="email" id="email" name="email" value="${hub.escHtml(email)}" required autocomplete="email" autofocus
 style="width:100%;padding:0.6rem 0.8rem;border:1.5px solid #c9c6bd;border-radius:10px;font:inherit;font-size:1rem;margin-bottom:0.6rem">
<button class="btn primary" type="submit">Email me a link</button>
</form>`, headers);
  }

  async function authorize(req, res, params) {
    const busy = limited(req, 'authorize');
    const c = checkRequest(params);
    if (c.page) return message(res, c.page[0], '⚠️', 'Can’t sign in', c.page[1]);
    if (c.error) return redirect(res, 302, back(c.redirectUri, { error: c.error, error_description: c.description, state: c.state }));
    const r = c.request;
    if (busy) return redirect(res, 302, back(r.redirectUri, { error: 'temporarily_unavailable', error_description: 'too many sign-in requests; wait a few minutes', state: r.state }));
    const found = currentSession(req);
    const fresh = found && !r.prompt.includes('login')
      && (r.maxAge === null || Date.now() - found.session.created <= r.maxAge * 1000)
      && found.session.expires - Date.now() > 60000;
    if (fresh) {
      const code = issueCode(r, found);
      return redirect(res, 302, back(r.redirectUri, code ? { code, state: r.state } : { error: 'temporarily_unavailable', state: r.state }));
    }
    if (r.prompt.includes('none')) return redirect(res, 302, back(r.redirectUri, { error: 'login_required', state: r.state }));
    // A random value that ties the emailed link to the browser that asked.
    let bind = onlyCookie(req, BIND);
    const headers = {};
    if (!bind || bind.length !== 43) {
      bind = random();
      headers['Set-Cookie'] = cookie(BIND, bind, 86400, '/');
    }
    return signInPage(res, 200, params.toString(), bind, null, '', headers);
  }

  // The sign-in page's form: email a link (the admin page's limits apply).
  async function postSignIn(req, res) {
    const raw = await hub.readRaw(req, 16384);
    if (raw.tooBig) return message(res, 413, '⚠️', 'Can’t sign in', 'That request was too large.');
    if (!signIn.sameSite(req)) return message(res, 403, '⚠️', 'Can’t sign in', 'This browser didn’t say where the request came from. Go back to the Polis console and sign in from there.');
    const form = new URLSearchParams(raw.body.toString('utf8'));
    const bind = onlyCookie(req, BIND);
    if (!bind || !same(form.get('csrf') || '', csrfFor(bind))) {
      return message(res, 403, '⌛', 'This page has expired', 'Go back to the Polis console and sign in again.');
    }
    const q = form.get('q') || '';
    const c = checkRequest(new URLSearchParams(q));
    if (!c.request) return message(res, 400, '⚠️', 'Can’t sign in', c.page ? c.page[1] : 'This sign-in request isn’t valid. Go back to the Polis console and sign in again.');
    const email = hub.cleanText(form.get('email'), 120, true).toLowerCase();
    if (!signIn.validEmail(email)) return signInPage(res, 400, q, bind, 'That doesn’t look like an email address. Check it for a typo.', email);
    // After the link, the request goes on as asked, minus what would ask for
    // a sign-in again (prompt=login, max_age).
    const resume = new URLSearchParams(q);
    resume.delete('prompt');
    resume.delete('max_age');
    const r = await signIn.sendLink(req, email, {
      purpose: 'console', allowed, path: `${PREFIX}/verify`,
      subject: `Sign in to the ${hub.BRAND_NAME} Polis console`, what: 'the Polis console',
      note: 'Open it in the browser where you asked for it.',
      data: { q: resume.toString(), bind: hashHex(bind) },
    });
    if (r.status === 403) {
      console.log('oidc: refused a link for an address that may not use the Polis console');
      return signInPage(res, 403, q, bind, `<b>${hub.escHtml(email)}</b> can’t sign in to the Polis console: only the forum’s admins can. Check it for a typo, or ask an owner of the forum to add you as an admin.`, email);
    }
    if (r.status !== 200) {
      if (r.status === 502) console.error('oidc: a sign-in email could not be sent');
      return signInPage(res, r.status, q, bind, hub.escHtml(r.error), email);
    }
    console.log('oidc: sign-in link sent');
    return message(res, 200, '📨', 'Check your email', `We sent a sign-in link to <b>${hub.escHtml(email)}</b>. Open it in this browser: it works once, for 15 minutes.`);
  }

  // The emailed link opens a page whose button signs in, as on the admin
  // page: mail scanners that open links first must not use it up.
  async function verify(req, res, url) {
    const t = url.searchParams.get('t') || '';
    const l = signIn.peekLink(t, 'console');
    if (!l || !allowed(l.email)) {
      if (l) signIn.takeLink(t, 'console');
      return message(res, 410, '⌛', 'This link has expired', 'Each link works once, for 15 minutes. Go back to the Polis console and sign in again for a new one.');
    }
    if (req.method === 'GET') {
      return page(res, 200, 'Sign in to the Polis console', `<div class="icon">🔑</div><h1>Sign in to the Polis console</h1><p>${hub.escHtml(l.email)}</p>
<form method="post" action="${PREFIX}/verify?t=${encodeURIComponent(t)}" style="margin-top:1.2rem"><button class="btn primary" type="submit">Sign in</button></form>
<p style="margin-top:1rem">Use the browser where you asked for this link.</p>`);
    }
    if (!signIn.sameSite(req)) return message(res, 403, '⚠️', 'Can’t sign in', 'This browser didn’t say where the sign-in came from. Open the link from your email in your usual browser.');
    // Only the browser that asked: otherwise someone could ask for a link to
    // their own address and get an admin to sign in as them. The link keeps
    // working in the browser that asked.
    const bind = onlyCookie(req, BIND);
    if (!bind || !same(hashHex(bind), l.data.bind)) {
      return message(res, 403, '🔗', 'Open this link where you asked for it',
        'This isn’t the browser where you asked for the link. Copy the link from your email into that browser’s address bar: it still works there, for 15 minutes after it was sent. Or open the Polis console in this browser and ask for a link here.');
    }
    signIn.takeLink(t, 'console');
    const session = cookie('forum_oidc', signIn.startSession(req, l.email, 'console'), signIn.SESSION_TTL / 1000);
    console.log('oidc: signed in to the Polis console');
    return redirect(res, 303, `${PREFIX}/authorize?${l.data.q}`, { 'Set-Cookie': session });
  }

  // --- Tokens ---

  async function token(req, res) {
    const bad = (status, error, description, headers) => json(res, status, { error, error_description: description }, { Pragma: 'no-cache', ...headers });
    if (req.method !== 'POST') return bad(405, 'invalid_request', 'use POST', { Allow: 'POST' });
    if (limited(req, 'token')) return bad(429, 'temporarily_unavailable', 'too many requests; wait a few minutes', { 'Retry-After': '60' });
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] || '')) return bad(400, 'invalid_request', 'send application/x-www-form-urlencoded');
    const raw = await hub.readRaw(req, 8192);
    if (raw.tooBig) return bad(400, 'invalid_request', 'too large');
    const form = new URLSearchParams(raw.body.toString('utf8'));
    if (['grant_type', 'code', 'redirect_uri', 'code_verifier', 'client_id'].some(k => form.getAll(k).length > 1)) return bad(400, 'invalid_request', 'a parameter is repeated');
    if (form.get('grant_type') !== 'authorization_code') return bad(400, 'unsupported_grant_type', 'only authorization_code');
    if (!same(form.get('client_id') || '', clientId)) return bad(401, 'invalid_client', 'unknown client_id');
    const codeKey = hashHex(form.get('code') || '');
    const c = codes.get(codeKey);
    if (!c) return bad(400, 'invalid_grant', 'unknown or expired code');
    if (c.used) {
      // Someone else may hold this code: end the sign-in it came from.
      codes.delete(codeKey);
      signIn.endSession(c.sessionKey);
      console.warn('oidc: a code was used twice; the sign-in session it came from is ended');
      return bad(400, 'invalid_grant', 'code already used');
    }
    c.used = true;
    if (Date.now() - c.created > CODE_TTL) return bad(400, 'invalid_grant', 'code expired');
    if (form.get('redirect_uri') !== c.redirectUri) return bad(400, 'invalid_grant', 'redirect_uri does not match');
    const verifier = form.get('code_verifier') || '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !same(sha256(verifier).toString('base64url'), c.challenge)) {
      return bad(400, 'invalid_grant', 'PKCE verification failed');
    }
    if (!allowed(c.email)) return bad(400, 'invalid_grant', 'this address may no longer sign in');
    // Its sign-in session must still be open: not signed out, and not ended
    // by a code used twice.
    if (!signIn.sessionByKey(c.sessionKey, 'console', allowed)) return bad(400, 'invalid_grant', 'the sign-in session has ended');
    const now = Math.floor(Date.now() / 1000);
    const exp = Math.min(now + TOKEN_TTL, Math.floor(c.sessionEnds / 1000));
    if (exp - now < 60) return bad(400, 'invalid_grant', 'the sign-in session has ended');
    const sub = subjectOf(c.email);
    const authTime = Math.floor(c.authTime / 1000);
    const accessToken = hub.signJwt({
      iss: issuer, sub, aud: audience, client_id: clientId, scope: c.scope,
      email: c.email, email_verified: true, auth_time: authTime, iat: now, exp, jti: random(16),
    }, key, { typ: 'at+jwt', kid: jwk.kid });
    const id = {
      iss: issuer, sub, aud: clientId, iat: now, exp, auth_time: authTime,
      at_hash: sha256(accessToken).subarray(0, 16).toString('base64url'),
    };
    if (c.nonce) id.nonce = c.nonce;
    if (c.scope.split(' ').includes('email')) Object.assign(id, { email: c.email, email_verified: true });
    console.log('oidc: tokens issued');
    return json(res, 200, {
      access_token: accessToken, token_type: 'Bearer', expires_in: exp - now,
      id_token: hub.signJwt(id, key, { kid: jwk.kid }), scope: c.scope,
    }, { Pragma: 'no-cache' });
  }

  // One of this hub's access tokens, checked: its claims, or null.
  function verifyAccess(t) {
    const parts = t.split('.');
    if (parts.length !== 3) return null;
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    } catch { return null; }
    const pub = header && header.alg === 'RS256' && header.typ === 'at+jwt' && verifyKeys.get(header.kid);
    if (!pub || !claims || !crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), pub, Buffer.from(parts[2], 'base64url'))) return null;
    if (claims.iss !== issuer || claims.aud !== audience || !(claims.exp > Date.now() / 1000)) return null;
    return claims;
  }

  function userinfo(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'invalid_request' }, { Allow: 'GET, POST' });
    if (limited(req, 'userinfo')) return json(res, 429, { error: 'temporarily_unavailable' }, { 'Retry-After': '60' });
    const m = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '');
    const claims = m && verifyAccess(m[1]);
    if (!claims || !allowed(claims.email)) return json(res, 401, { error: 'invalid_token' }, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    return json(res, 200, { sub: claims.sub, email: claims.email, email_verified: true });
  }

  // RP-initiated logout. The console calls it without id_token_hint, so
  // nothing but this browser's own cookie decides what ends.
  function logout(req, res, params) {
    const t = onlyCookie(req, 'forum_oidc');
    const headers = {};
    if (t) {
      const found = signIn.findSession(t, 'console', () => true);
      if (found) signIn.endSession(found.key);
      console.log('oidc: signed out of the Polis console');
    }
    if (/(?:^|;\s*)forum_oidc=/.test(req.headers.cookie || '')) headers['Set-Cookie'] = cookie('forum_oidc', '', 0);
    const to = params.get('post_logout_redirect_uri');
    const cid = params.get('client_id');
    if (to && params.getAll('post_logout_redirect_uri').length === 1 && logoutUris.includes(to) && (cid === null || same(cid, clientId))) {
      return redirect(res, 302, back(to, { state: params.get('state') }), headers);
    }
    return message(res, 200, '👋', 'Signed out', 'You’re signed out of the Polis console on this browser.', headers);
  }

  const discovery = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    userinfo_endpoint: `${issuer}/userinfo`,
    end_session_endpoint: `${issuer}/logout`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: SCOPES,
    claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'at_hash', 'email', 'email_verified'],
    prompt_values_supported: ['none', 'login'],
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
  };

  async function handle(req, res) {
    // The raw path decides, as in the hub's external-request gate, and every
    // path under it is answered here: one that only normalises to another
    // place (/oidc/%2e%2e/...) must not fall through to the hub's other routes.
    if (!(req.url || '').split('?')[0].startsWith(PREFIX + '/')) return false;
    const url = new URL(req.url, 'http://x');
    const route = url.pathname.startsWith(PREFIX + '/') ? url.pathname.slice(PREFIX.length) : null;
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (route === '/.well-known/openid-configuration' && get) return json(res, 200, discovery, { 'Cache-Control': 'public, max-age=300' });
    if (route === '/jwks' && get) return json(res, 200, jwks, { 'Cache-Control': 'public, max-age=300' });
    if (route === '/authorize' && req.method === 'GET') return authorize(req, res, url.searchParams);
    if (route === '/signin' && req.method === 'POST') return postSignIn(req, res);
    if (route === '/verify' && (req.method === 'GET' || req.method === 'POST')) return verify(req, res, url);
    if (route === '/token') return token(req, res);
    if (route === '/userinfo') return userinfo(req, res);
    if (route === '/logout' && req.method === 'GET') return logout(req, res, url.searchParams);
    return json(res, 404, { error: 'not found' });
  }

  setInterval(() => {
    pruneCodes();
    const now = Date.now();
    for (const [kind, log] of Object.entries(rate)) {
      for (const [k, ts] of Object.entries(log)) {
        const keep = ts.filter(t => now - t < LIMITS[kind][1]);
        if (keep.length) log[k] = keep; else delete log[k];
      }
    }
  }, 5 * 60000).unref();

  console.log(`oidc: Polis console sign-in on, issuer ${issuer}, ${extraEmails.size} extra address(es), key ${jwk.kid.slice(0, 8)}${prev ? ` (and the previous key ${prev.kid.slice(0, 8)})` : ''}`);
  return { handle, issuer };
}

module.exports = { load };
