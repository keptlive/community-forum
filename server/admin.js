// The forum's admin page (web/admin.html, served at /admin) and its API under
// /public/admin/*.
//
// Who: owners are the addresses in POLIS_ADMIN_EMAILS, set on the server, so
// the page can never remove them. Owners add and remove other admins on the
// Admins tab (kept in the state file); admins can do everything else. All of
// them sign in with a link sent to their address (15 minutes, one use), which
// opens a 12-hour admin session held in an HttpOnly, SameSite=Strict cookie
// scoped to /public/admin — nothing a script on the page can read. Every
// change must also come from this site (Origin check). With no owners and no
// admins, nobody can sign in.
//
// What: the forum switches (what residents may do), topics and their
// statements (Polis moderation through the hub's own Polis login), people,
// announcements, petitions and bug reports.
//
// init(ctx) with the hub's helpers, then handle(req, res) for the routes.
// ctx.petitions is the Community Petitions module, or null when the forum runs
// without it (FORUM_PETITIONS unset): then the petition routes answer 404 and
// the overview counts none.

const crypto = require('crypto');

let ctx;
let OWNERS = [];
const MAX_ADMINS = 50;
const LINK_TTL = 15 * 60000;
const SESSION_TTL = 12 * 3600000;
const links = new Map();          // sha256(token) -> { email, created }
const loginLog = Object.create(null); // hashed IP -> [ts]
const linkLog = Object.create(null);  // admin address -> [ts of links sent]
const recentAnnouncements = new Map(); // what was sent -> ts (a retry must not send twice)

// Polis conversation settings shown under Advanced, with how to read a value
// from the page. Only these are ever sent to Polis: the ones this install acts
// on, both shown on Polis's own topic page (/alpha/<code>). The rest of what
// Polis's console offers is elsewhere on the admin page (open, wording, seed
// statements, comment form, review) or does nothing here: help_type,
// subscribe_type and link_url are read only by Polis's old client, which
// nothing links to; invite trees and XID allow lists would stop forum voters;
// xid_required is passed by adding ?xid= to the URL; topics_enabled and the
// profanity filter need Polis's Pro (Auth0 "delphi-enabled") account; nothing
// reads spam_filter.
const POLIS_FIELDS = {
  vis_type: 'int01',             // opinion map
  importance_enabled: 'bool',    // "this is important" button
};

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const isOwner = (email) => OWNERS.includes(email);
const isAdmin = (email) => isOwner(email) || Object.hasOwn(ctx.data.admins, email);

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
  return true;
}

function cookieOf(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`));
  return m ? m[1] : null;
}

function sessionOf(req) {
  const token = cookieOf(req, 'forum_admin');
  return token ? findSession(token, undefined, isAdmin)?.session || null : null;
}

// --- Sign-in by email: the admin page, and the Polis console (server/oidc.js) ---
// A link works once, for 15 minutes, and only for what it was sent for
// (purpose "admin" or "console"); it opens a 12-hour session of that kind.
// Both share the limits: a connection asks at most 10 times an hour, and an
// address gets at most 3 links an hour and 10 a day, unless it has signed in
// from this connection before (so someone else using up the allowance can't
// keep them out). These helpers log nothing: the callers say what happened.

// opts: { purpose, allowed(email), path (of the link), subject, what ("the
// forum admin"), note (an extra sentence, or ''), data (kept with the link) }.
// Answers { status: 200 }, { status: 403 } (not allowed), or { status, error }.
async function sendSignInLink(req, email, { purpose, allowed, path, subject, what, note = '', data = null }) {
  const ipKey = ctx.hashIp(ctx.clientIp(req));
  const hits = (loginLog[ipKey] || []).filter(t => Date.now() - t < 3600000);
  loginLog[ipKey] = hits;
  if (hits.length >= 10) return { status: 429, error: 'Too many tries — wait a little and try again.' };
  hits.push(Date.now());
  const sent = (linkLog[email] || []).filter(t => Date.now() - t < 24 * 3600000);
  const lastHour = sent.filter(t => Date.now() - t < 3600000).length;
  if (!allowed(email)) return { status: 403 };
  const known = (ctx.data.signIns[email]?.ips || []).includes(ipKey);
  if (!known && (lastHour >= 3 || sent.length >= 10)) {
    return { status: 429, error: 'Several sign-in links went to that address recently. Use the newest one, or try again later.' };
  }
  linkLog[email] = [...sent, Date.now()];
  const token = crypto.randomBytes(24).toString('base64url');
  links.set(sha(token), { email, created: Date.now(), purpose, data });
  const link = `${ctx.PUBLIC_URL}${path}?t=${token}`;
  const works = `${note ? note + ' ' : ''}It works once, for 15 minutes. If you didn't ask for it, ignore this email.`;
  const ok = await ctx.sendEmail(email, subject,
    `Open this link to sign in to ${what}:\n\n${link}\n\n${works}\n\n—\n${ctx.BRAND_NAME} · ${ctx.PUBLIC_URL}`,
    null, null,
    ctx.emailShell(`Sign in to ${what}`,
      ctx.emailButton('Sign in →', link)
      + `<p style="margin:16px 0 0;font-size:13px;color:#8a887f;">${ctx.escHtml(works)}</p>`));
  if (!ok) {
    links.delete(sha(token));
    return { status: 502, error: 'Couldn’t send the email just now — please try again shortly.' };
  }
  return { status: 200 };
}

// The link of this token, if it is unused, unexpired and for this purpose.
function peekLink(token, purpose) {
  const key = sha(token);
  const l = links.get(key);
  if (l && Date.now() - l.created > LINK_TTL) links.delete(key);
  else if (l && l.purpose === purpose) return l;
  return null;
}

function takeLink(token, purpose) {
  const l = peekLink(token, purpose);
  if (l) links.delete(sha(token));
  return l;
}

// A new session (kind: undefined for the admin page, "console" for the Polis
// console's sign-in). Answers the token for the cookie; only its hash is kept.
function startSession(req, email, kind) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  ctx.data.sessions[sha(token)] = { email, created: now, expires: now + SESSION_TTL, ...(kind ? { kind } : {}) };
  const ip = ctx.hashIp(ctx.clientIp(req));
  ctx.data.signIns[email] = { ts: now, ips: [ip, ...(ctx.data.signIns[email]?.ips || []).filter(k => k !== ip)].slice(0, 5) };
  ctx.saveState();
  return token;
}

// The session of this token: { key, session }, or null. One of another kind
// never counts; an expired one, or one whose address is no longer allowed,
// is removed.
function findSession(token, kind, allowed) {
  return sessionByKey(sha(token), kind, allowed);
}

// The same, by the stored key (the token's hash).
function sessionByKey(key, kind, allowed) {
  const s = Object.hasOwn(ctx.data.sessions, key) ? ctx.data.sessions[key] : null;
  if (!s || s.kind !== kind) return null;
  if (s.expires < Date.now() || !allowed(s.email)) {
    delete ctx.data.sessions[key];
    ctx.saveState();
    return null;
  }
  return { key, session: s };
}

function endSession(key) {
  if (!Object.hasOwn(ctx.data.sessions, key)) return;
  delete ctx.data.sessions[key];
  ctx.saveState();
}

function sameSite(req) {
  const origin = req.headers.origin;
  return !!origin && origin === new URL(ctx.PUBLIC_URL).origin;
}

function pruneSessions() {
  const now = Date.now();
  let changed = false;
  for (const [k, s] of Object.entries(ctx.data.sessions)) {
    if (s.expires < now) { delete ctx.data.sessions[k]; changed = true; }
  }
  for (const [k, l] of links) if (now - l.created > LINK_TTL) links.delete(k);
  for (const log of [loginLog, linkLog]) {
    for (const [k, ts] of Object.entries(log)) {
      log[k] = ts.filter(t => now - t < 24 * 3600000);
      if (!log[k].length) delete log[k];
    }
  }
  for (const [k, ts] of recentAnnouncements) if (now - ts > 10 * 60000) recentAnnouncements.delete(k);
  if (changed) ctx.saveState();
}

function cleanValue(kind, v) {
  return kind === 'int01' ? (v ? 1 : 0) : !!v;
}

// --- Polis, through the hub's own admin login ---

async function polis(method, path, body) {
  return ctx.polisRequest(method, path, body, ctx.adminToken());
}

// Titles the forum hides (ctx.hiddenTitle) would make a topic vanish from
// the forum and from this page.
const HIDDEN_TITLE = 'Titles starting with “Test”, or with a day of the week and a comma, are hidden from the forum. Choose another.';

let topicsCache = null; // { ts, list }

async function allTopics(fresh) {
  if (!fresh && topicsCache && Date.now() - topicsCache.ts < 15000) return topicsCache.list;
  const r = await polis('GET', '/api/v3/conversations?include_all_conversations_i_am_in=true');
  if (r.status !== 200 || !Array.isArray(r.data)) throw new Error(`conversations ${r.status}`);
  const convos = r.data.filter(c => c.conversation_id && c.topic && !ctx.hiddenTitle(c.topic));
  const list = await Promise.all(convos.map(async (c) => {
    const z = c.conversation_id;
    let statements = null, waiting = 0;
    const cr = await polis('GET', `/api/v3/comments?conversation_id=${encodeURIComponent(z)}&moderation=true`);
    if (cr.status === 200 && Array.isArray(cr.data)) {
      statements = cr.data.filter(x => x.mod !== -1).length;
      waiting = c.strict_moderation ? cr.data.filter(x => x.mod === 0).length : 0;
    }
    const ts = ctx.topicSettings()[z] || {};
    return {
      zinvite: z, topic: c.topic, description: c.description || '',
      open: !!c.is_active, review: !!c.strict_moderation, hidden: ts.hidden === true,
      statementsOpen: ts.statements !== false, results: ts.results !== false,
      participants: c.participant_count || 0, statements, waiting,
      followers: ctx.accountsFollowing(z).length,
      created: Number(c.created) || 0,
      url: ctx.topicUrl(z, c.topic),
      byResident: !!ctx.communityTopics()[z],
    };
  }));
  list.sort((a, b) => (b.open - a.open) || (b.created - a.created));
  topicsCache = { ts: Date.now(), list };
  return list;
}

async function topicDetail(z) {
  const r = await polis('GET', '/api/v3/conversations?include_all_conversations_i_am_in=true');
  const c = r.status === 200 && Array.isArray(r.data) ? r.data.find(x => x.conversation_id === z) : null;
  if (!c) return null;
  const cr = await polis('GET', `/api/v3/comments?conversation_id=${encodeURIComponent(z)}&moderation=true&include_voting_patterns=true`);
  const statements = (cr.status === 200 && Array.isArray(cr.data) ? cr.data : [])
    .filter(x => x.txt)
    .map(x => ({
      tid: x.tid, txt: x.txt, mod: x.mod, created: Number(x.created) || 0,
      agree: x.agree_count || 0, disagree: x.disagree_count || 0, pass: x.pass_count || 0,
    }))
    .sort((a, b) => b.created - a.created);
  const ts = ctx.topicSettings()[z] || {};
  const advanced = {};
  for (const k of Object.keys(POLIS_FIELDS)) advanced[k] = !!c[k];
  return {
    zinvite: z, topic: c.topic, description: c.description || '',
    open: !!c.is_active, review: !!c.strict_moderation,
    statementsOpen: ts.statements !== false, results: ts.results !== false,
    forumStatements: ctx.setting('statements'),
    alerts: { statements: ctx.updateOn('notifyStatements'), closed: ctx.updateOn('notifyClosed') },
    participants: c.participant_count || 0, followers: ctx.accountsFollowing(z).length,
    // Followers set aside when it closed; reopening brings them back.
    followersBack: Object.values(ctx.accounts()).filter(a => (a.closedFollows || []).includes(z)).length,
    url: ctx.topicUrl(z, c.topic), polisUrl: `${ctx.PUBLIC_URL}/m/${z}`, polisPage: `${ctx.PUBLIC_URL}/alpha/${z}`,
    statements, advanced,
  };
}

// --- Overview ---

async function overview() {
  const accounts = Object.values(ctx.accounts());
  const devices = { android: 0, iphone: 0, computer: 0 };
  let withEmail = 0, withDevice = 0, following = 0, newThisWeek = 0;
  const weekAgo = Date.now() - 7 * 24 * 3600000;
  for (const a of accounts) {
    if (ctx.acctEmail(a)) withEmail++;
    if ((a.devices || []).length) withDevice++;
    if (a.allTopics || (a.subs || []).length) following++;
    if (Date.parse(a.created || 0) > weekAgo) newThisWeek++;
    for (const d of a.devices || []) {
      if (d.platform === 'android') devices.android++;
      else if (d.platform === 'iphone') devices.iphone++;
      else devices.computer++;
    }
  }
  let topics = [];
  try { topics = await allTopics(); } catch (e) { console.error('admin overview topics:', e.message); }
  const days = [];
  const stats = ctx.deliveryStats();
  for (let i = 13; i >= 0; i--) {
    const day = new Date(Date.now() - i * 24 * 3600000).toISOString().slice(0, 10);
    days.push({ day, ...(stats[day] || {}) });
  }
  const petitions = ctx.petitions ? ctx.petitions.adminList() : [];
  return {
    topics: { open: topics.filter(t => t.open).length, closed: topics.filter(t => !t.open).length,
      waiting: topics.reduce((n, t) => n + t.waiting, 0),
      waitingTopics: topics.filter(t => t.waiting).map(t => ({ zinvite: t.zinvite, topic: t.topic, waiting: t.waiting })) },
    people: { accounts: accounts.length, withEmail, withDevice, following, newThisWeek, devices },
    delivery: days,
    reports: { open: ctx.bugReports().filter(r => !r.done).length },
    updatesPaused: !ctx.setting('notify'),
    petitions: { open: petitions.filter(p => p.status === 'open').length, signatures: petitions.reduce((n, p) => n + p.counts.total, 0) },
    modules: { petitions: !!ctx.petitions },
  };
}

// --- People ---

function person(id, a) {
  const topics = ctx.knownActiveTopics();
  return {
    id, name: a.name || '', email: a.email || null, emailVerified: !!a.emailVerified,
    whatsapp: a.whatsapp ? `•••${String(a.whatsapp).slice(-4)}` : null,
    devices: (a.devices || []).map(d => ({ id: d.id, platform: d.platform, created: d.created })),
    following: (a.subs || []).map(z => topics[z] || null).filter(Boolean),
    allTopics: !!a.allTopics, created: a.created || null,
  };
}

// --- Announcements ---

function audienceOf(body) {
  if (body.audience === 'topic' && !body.zinvite) throw Object.assign(new Error('Which topic’s followers?'), { status: 400 });
  const accounts = ctx.accounts();
  const list = body.audience === 'topic' && body.zinvite
    ? ctx.accountsFollowing(body.zinvite)
    // Everyone still getting updates: someone who unsubscribed from
    // everything follows nothing and asked for no new topics.
    : Object.entries(accounts).filter(([, a]) => a.verified !== false && (a.allTopics || (a.subs || []).length));
  let devices = 0, emails = 0;
  for (const [, a] of list) {
    if (body.push !== false && ctx.setting('push') && ctx.updatesPush(a)) devices += (a.devices || []).length;
    if (body.email && ctx.updatesEmail(a)) emails++;
  }
  return { list, people: list.length, devices, emails };
}

async function announce(body, by) {
  const title = ctx.cleanText(body.title, 80, true);
  const text = ctx.cleanText(body.message, 300, false);
  if (title.length < 3) throw Object.assign(new Error('Give it a title.'), { status: 400 });
  let url = ctx.PUBLIC_URL;
  if (body.link === 'petitions' && ctx.petitions) url = `${ctx.PUBLIC_URL}/petitions`;
  else if (body.link && body.link !== 'home') {
    const t = ctx.knownActiveTopics()[body.link];
    if (t) url = ctx.topicUrl(body.link, t);
  }
  const aud = audienceOf(body);
  if (body.dryRun) return { people: aud.people, devices: aud.devices, emails: aud.emails, url };
  // A retry (a slow answer, a second tap) must not send it twice.
  const key = JSON.stringify([title, text, body.link, body.audience, body.zinvite, body.push !== false, !!body.email]);
  if (recentAnnouncements.has(key)) throw Object.assign(new Error('That announcement was just sent.'), { status: 409 });
  recentAnnouncements.set(key, Date.now());
  // Sent in the background: many recipients take longer than a request may.
  setImmediate(() => sendAnnouncement(aud.list, { title, text, url, body, by }).catch(e => console.error('admin: announcement failed:', e.message)));
  return { people: aud.people, devices: aud.devices, emails: aud.emails, sending: true };
}

async function sendAnnouncement(list, { title, text, url, body, by }) {
  const tag = `announce-${Date.now().toString(36)}`;
  let pushed = 0, emailed = 0;
  for (const [id, a] of list) {
    if (body.push !== false && ctx.updatesPush(a)) pushed += await ctx.pushToAccount(id, a, { title, body: text, url, tag });
    const em = body.email && ctx.updatesEmail(a);
    if (em) {
      const unsub = ctx.unsubscribeLink(id, null);
      const ok = await ctx.sendEmail(em, title,
        `${text ? text + '\n\n' : ''}${url}\n\n—\n${ctx.BRAND_NAME} · ${ctx.PUBLIC_URL}\nUnsubscribe from everything: ${unsub}`,
        unsub, null,
        ctx.emailShell(ctx.escHtml(title),
          (text ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#444;">${ctx.escHtml(text)}</p>` : '')
          + ctx.emailButton('Open the forum →', url),
          `<a href="${unsub}" style="color:#8a887f;">Unsubscribe from everything</a><br>`));
      if (ok) emailed++;
    }
  }
  console.log(`admin: announcement "${title}" by ${by} → ${pushed} device(s), ${emailed} email(s)`);
}

// --- Admins ---

// Plain addresses only: nothing a mail API could read as a second recipient.
function validEmail(s) {
  return /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 120;
}

function adminList(you) {
  const rows = [
    ...OWNERS.map(email => ({ email, owner: true, addedBy: null, added: null })),
    ...Object.entries(ctx.data.admins).filter(([email]) => !isOwner(email))
      .map(([email, a]) => ({ email, owner: false, addedBy: a.addedBy, added: a.added }))
      .sort((a, b) => b.added - a.added),
  ];
  return rows.map(r => ({ ...r, lastSignIn: ctx.data.signIns[r.email]?.ts || null, you: r.email === you }));
}

// Signed out everywhere at once, and any sign-in link not yet used stops working.
function endSessions(email) {
  for (const [k, s] of Object.entries(ctx.data.sessions)) if (s.email === email) delete ctx.data.sessions[k];
  for (const [k, l] of links) if (l.email === email) links.delete(k);
  delete ctx.data.signIns[email];
}

function invite(email, by) {
  const page = `${ctx.PUBLIC_URL}/admin`;
  ctx.sendEmail(email, `You’re an admin of the ${ctx.BRAND_NAME}`,
    `${by} added you as an admin of the ${ctx.BRAND_NAME}.\n\nTo sign in, open ${page} and enter this address. We’ll email you a link each time.\n\nIf you weren't expecting this, reply to let ${by} know.\n\n—\n${ctx.BRAND_NAME} · ${ctx.PUBLIC_URL}`,
    null, by,
    ctx.emailShell('You’re a forum admin',
      `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#444;">${ctx.escHtml(by)} added you as an admin of the ${ctx.escHtml(ctx.BRAND_NAME)}. To sign in, enter this address on the admin page. We’ll email you a link each time.</p>`
      + ctx.emailButton('Open the admin page →', page)
      + `<p style="margin:16px 0 0;font-size:13px;color:#8a887f;">If you weren't expecting this, reply to let ${ctx.escHtml(by)} know.</p>`))
    .then(ok => { if (!ok) console.error(`admin: invitation to ${email} failed`); });
}

// --- Routes ---

async function handle(req, res) {
  const urlPath = (req.url || '').split('?')[0];
  if (!urlPath.startsWith('/public/admin/')) return false;
  const q = new URL(req.url, 'http://x').searchParams;
  const route = urlPath.slice('/public/admin/'.length);

  // Sign-in: says what happened (a design choice: a typo must show,
  // even though that tells anyone whether an address is an admin's).
  if (req.method === 'POST' && route === 'login') {
    const body = await ctx.readBody(req);
    const email = ctx.cleanText(body.email, 120, true).toLowerCase();
    const r = await sendSignInLink(req, email, {
      purpose: 'admin', allowed: isAdmin, path: '/public/admin/verify',
      subject: `Sign in to the ${ctx.BRAND_NAME} admin`, what: 'the forum admin',
    });
    if (r.status === 403) {
      console.log(`admin: sign-in asked for a non-admin address ${email.replace(/^(.).*(@.*)$/, '$1…$2')}`);
      return json(res, 403, { error: `${email || 'That'} isn’t an admin address. Check it for a typo.` });
    }
    if (r.status === 502) console.error(`admin: sign-in email to ${email} failed`);
    if (r.status !== 200) return json(res, r.status, { error: r.error });
    console.log(`admin: sign-in link sent to ${email}`);
    return json(res, 200, { ok: true, email });
  }

  // The emailed link opens a page whose button signs in. Mail scanners that
  // open links before the reader does (Outlook Safe Links and the like)
  // would otherwise use up the one-time link, and be signed in themselves.
  if ((req.method === 'GET' || req.method === 'POST') && route === 'verify') {
    const t = q.get('t') || '';
    const l = peekLink(t, 'admin');
    if (!l || !isAdmin(l.email)) {
      if (l) takeLink(t, 'admin');
      res.writeHead(302, { Location: '/admin?link=expired' });
      res.end();
      return true;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
      res.end(ctx.pageShell('Admin sign-in', `<div class="icon">🔑</div><h1>Sign in to the admin</h1><p>${ctx.escHtml(l.email)}</p>
<form method="post" action="/public/admin/verify?t=${encodeURIComponent(t)}" style="margin-top:1.2rem"><button class="btn primary" type="submit">Sign in</button></form>`));
      return true;
    }
    if (!sameSite(req)) return json(res, 403, { error: 'This browser didn’t say where the sign-in came from. Open the link from your email in your usual browser.' });
    takeLink(t, 'admin');
    const token = startSession(req, l.email);
    console.log(`admin: ${l.email} signed in`);
    res.writeHead(303, {
      Location: '/admin',
      'Set-Cookie': `forum_admin=${token}; Path=/public/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`,
    });
    res.end();
    return true;
  }

  const session = sessionOf(req);
  if (!session) return json(res, 401, { error: 'Sign in first.' });
  if (req.method !== 'GET' && !sameSite(req)) return json(res, 403, { error: 'Changes must come from the admin page.' });
  const body = req.method === 'POST' ? await ctx.readBody(req) : {};

  try {
    if (req.method === 'GET' && route === 'me') return json(res, 200, { email: session.email, owner: isOwner(session.email) });

    if (req.method === 'POST' && route === 'logout') {
      endSession(sha(cookieOf(req, 'forum_admin')));
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'forum_admin=; Path=/public/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
    }

    if (req.method === 'GET' && route === 'overview') return json(res, 200, await overview());

    // Settings: the switches, and the Polis features new topics start with.
    if (route === 'settings') {
      if (req.method === 'POST') {
        const applied = { failed: 0, topics: 0 };
        for (const [k, v] of Object.entries(body)) {
          if (k === 'topicDefaults') {
            const d = {};
            for (const [f, val] of Object.entries(v || {})) {
              if (Object.hasOwn(POLIS_FIELDS, f)) d[f] = cleanValue(POLIS_FIELDS[f], val);
            }
            ctx.settings().topicDefaults = d;
          } else if (k in ctx.DEFAULT_SETTINGS && typeof ctx.DEFAULT_SETTINGS[k] === 'boolean') {
            ctx.settings()[k] = !!v;
            // Review first is a Polis setting on each topic: apply it to every
            // open topic now (new topics get it when they are made).
            if (k === 'review') {
              for (const t of (await allTopics(true)).filter(t => t.open)) {
                const r = await polis('PUT', '/api/v3/conversations', { conversation_id: t.zinvite, strict_moderation: !!v });
                if (r.status === 200) applied.topics++; else applied.failed++;
              }
              topicsCache = null;
            }
          }
        }
        ctx.saveState();
        console.log(`admin: settings changed by ${session.email}: ${Object.keys(body).join(', ')}`);
        return json(res, 200, { settings: currentSettings(), applied });
      }
      return json(res, 200, { settings: currentSettings() });
    }

    if (req.method === 'GET' && route === 'topics') return json(res, 200, { topics: await allTopics(q.get('fresh') === '1') });

    if (req.method === 'GET' && route === 'topic') {
      const t = await topicDetail(q.get('z') || '');
      return t ? json(res, 200, t) : json(res, 404, { error: 'No such topic.' });
    }

    // One topic's switches, words and Advanced (Polis) settings.
    if (req.method === 'POST' && route === 'topic') {
      const z = String(body.zinvite || '');
      if (!/^[0-9a-z]+$/i.test(z)) return json(res, 400, { error: 'Which topic?' });
      const fields = {};
      if (body.open !== undefined) fields.is_active = !!body.open;
      if (body.review !== undefined) fields.strict_moderation = !!body.review;
      if (body.statementsOpen !== undefined) fields.write_type = body.statementsOpen ? 1 : 0; // keeps Polis's console in step; the hub's gate enforces it
      if (body.topic !== undefined) {
        const t = ctx.cleanText(body.topic, 140, true);
        if (t.length < 8) return json(res, 400, { error: 'A title needs at least 8 characters.' });
        if (ctx.hiddenTitle(t)) return json(res, 400, { error: HIDDEN_TITLE });
        fields.topic = t;
      }
      if (body.description !== undefined) fields.description = ctx.cleanText(body.description, 600, false);
      for (const [k, v] of Object.entries(body.advanced || {})) {
        if (Object.hasOwn(POLIS_FIELDS, k)) fields[k] = cleanValue(POLIS_FIELDS[k], v);
      }
      if (Object.keys(fields).length) {
        const r = await polis('PUT', '/api/v3/conversations', { conversation_id: z, ...fields });
        if (r.status !== 200) {
          console.error(`admin: topic ${z} update → ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
          return json(res, 502, { error: r.status === 403 ? 'Polis says the forum isn’t a moderator of this topic. Change it in the Polis console.' : 'Polis didn’t accept the change. Try again.' });
        }
      }
      const ts = ctx.topicSettings();
      if (body.statementsOpen !== undefined || body.results !== undefined) {
        ts[z] = { ...(ts[z] || {}) };
        if (body.statementsOpen !== undefined) ts[z].statements = !!body.statementsOpen;
        if (body.results !== undefined) ts[z].results = !!body.results;
      }
      ctx.clearResults(z);
      topicsCache = null;
      ctx.saveState();
      console.log(`admin: topic ${z} changed by ${session.email}: ${Object.keys(body).filter(k => k !== 'zinvite').join(', ')}`);
      return json(res, 200, await topicDetail(z));
    }

    // Approve (mod 1) or hide (mod -1) a statement.
    if (req.method === 'POST' && route === 'statement') {
      const z = String(body.zinvite || '');
      const mod = body.mod === 1 ? 1 : body.mod === -1 ? -1 : null;
      if (!z || !Number.isInteger(body.tid) || mod === null) return json(res, 400, { error: 'Which statement?' });
      const r = await polis('PUT', '/api/v3/comments', { conversation_id: z, tid: body.tid, active: true, mod, is_meta: false, velocity: 1 });
      if (r.status !== 200) return json(res, 502, { error: r.status === 403 ? 'Polis says the forum isn’t a moderator of this topic.' : 'Polis didn’t accept that. Try again.' });
      ctx.clearResults(z);
      topicsCache = null;
      return json(res, 200, { ok: true, tid: body.tid, mod });
    }

    // Statements from the forum itself (Polis's seed statements): they show at
    // once, review or not, and work while residents can't add their own.
    if (req.method === 'POST' && route === 'statements-add') {
      const z = String(body.zinvite || '');
      if (!/^[0-9a-z]+$/i.test(z)) return json(res, 400, { error: 'Which topic?' });
      const list = (Array.isArray(body.statements) ? body.statements : []).filter(s => typeof s === 'string').map(s => ctx.cleanText(s, 1000, true)).filter(Boolean);
      if (!list.length) return json(res, 400, { error: 'Write at least one statement.' });
      if (list.length > 50) return json(res, 400, { error: 'At most 50 at a time.' });
      const long = list.findIndex(s => s.length > 140);
      if (long !== -1) return json(res, 400, { error: `Statement ${long + 1} is ${list[long].length} characters. Keep each to 140.` });
      if (list.some(s => s.length < 5)) return json(res, 400, { error: 'Each statement needs at least 5 characters.' });
      let added = 0, repeated = 0, closed = 0;
      for (const txt of list) {
        let r;
        try { r = await polis('POST', '/api/v3/comments', { conversation_id: z, txt, is_seed: true, vote: 0 }); }
        catch (e) { r = { status: 0, data: e.message }; }
        if (r.status === 200) added++;
        else if (r.status === 409) repeated++;
        else if (r.status === 403) closed++;
        else console.error(`admin: statement on ${z} → ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
      }
      if (closed === list.length) return json(res, 400, { error: 'The topic is closed. Reopen it to add statements.' });
      ctx.clearResults(z);
      topicsCache = null;
      console.log(`admin: ${added} statement(s) added to ${z} by ${session.email}`);
      return json(res, 200, { added, repeated, failed: list.length - added - repeated, topic: await topicDetail(z) });
    }

    if (req.method === 'POST' && route === 'topic-visibility') {
      const { zinvite: z, hidden } = body;
      if (typeof z !== 'string' || !/^[a-z0-9]+$/.test(z) || typeof hidden !== 'boolean') {
        return json(res, 400, { error: 'Choose a topic and whether to hide it.' });
      }
      const topics = await allTopics();
      if (!topics.some(t => t.zinvite === z)) return json(res, 404, { error: 'No such topic.' });
      const settings = ctx.topicSettings();
      const previous = settings[z];
      settings[z] = { ...previous, hidden };
      if (!ctx.saveState()) {
        if (previous) settings[z] = previous;
        else delete settings[z];
        return json(res, 500, { error: 'Visibility could not be saved. Try again.' });
      }
      topicsCache = null;
      return json(res, 200, { zinvite: z, hidden });
    }

    if (req.method === 'POST' && route === 'topic-create') {
      const topic = ctx.cleanText(body.topic, 140, true);
      if (topic.length < 8) return json(res, 400, { error: 'A title needs at least 8 characters.' });
      if (ctx.hiddenTitle(topic)) return json(res, 400, { error: HIDDEN_TITLE });
      const statements = (Array.isArray(body.statements) ? body.statements : [])
        .map(s => ctx.cleanText(s, 140, true)).filter(s => s.length >= 5).slice(0, 10);
      const polisFields = {};
      if (body.review !== undefined) polisFields.strict_moderation = !!body.review;
      if (body.statementsOpen === false) polisFields.write_type = 0;
      const created = await ctx.createTopic({
        topic, description: ctx.cleanText(body.description, 600, false), statements, by: 'admin',
        polisFields, hubFields: body.statementsOpen === false ? { statements: false } : null,
      });
      topicsCache = null;
      console.log(`admin: topic ${created.zinvite} created by ${session.email}`);
      return json(res, 200, created);
    }

    if (req.method === 'GET' && route === 'people') {
      const needle = (q.get('q') || '').toLowerCase();
      const list = Object.entries(ctx.accounts())
        .map(([id, a]) => person(id, a))
        .filter(p => !needle || `${p.name} ${p.email || ''}`.toLowerCase().includes(needle))
        .sort((a, b) => String(b.created).localeCompare(String(a.created)));
      return json(res, 200, { people: list.slice(0, 500), total: list.length });
    }

    if (req.method === 'POST' && route === 'person-device') {
      const a = ctx.accounts()[body.id || ''];
      if (!a) return json(res, 404, { error: 'No such person.' });
      // Remembered, so the browser's quiet re-send on its next visit doesn't
      // put it back. Turning notifications on there again still works.
      if (ctx.dropDevice(body.id, d => d.id === body.deviceId)) {
        a.removedDevices = [...(a.removedDevices || []), body.deviceId].slice(-20);
      }
      ctx.saveState();
      return json(res, 200, person(body.id, a));
    }

    // Delete on request (the privacy page promises it). Votes stay in Polis
    // under an anonymous id; petitions they organized stay up.
    if (req.method === 'POST' && route === 'person-delete') {
      if (!ctx.deleteAccount(body.id || '')) return json(res, 404, { error: 'No such person.' });
      console.log(`admin: account ${body.id} deleted by ${session.email}`);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && route === 'announce') {
      return json(res, 200, await announce(body, session.email));
    }

    if (route.startsWith('petition') && !ctx.petitions) return json(res, 404, { error: 'Petitions are not turned on.' });

    if (req.method === 'GET' && route === 'petitions') return json(res, 200, { petitions: ctx.petitions.adminList() });

    if (req.method === 'GET' && route === 'petition-signers') {
      const list = ctx.petitions.adminSignatures(q.get('id') || '');
      return list ? json(res, 200, { signers: list }) : json(res, 404, { error: 'No such petition.' });
    }

    if (req.method === 'POST' && route === 'petition') {
      const p = ctx.petitions.adminSetStatus(body.id || '', body.status);
      if (!p) return json(res, 400, { error: 'No such petition.' });
      console.log(`admin: petition ${body.id} ${body.status} by ${session.email}`);
      return json(res, 200, p);
    }

    if (req.method === 'POST' && route === 'petition-signature') {
      const counts = ctx.petitions.adminRemoveSignature(body.id || '', body.sigId || '', body.reason, `admin:${session.email}`);
      return counts ? json(res, 200, { counts }) : json(res, 404, { error: 'No such signature.' });
    }

    if (req.method === 'GET' && route === 'reports') return json(res, 200, { reports: ctx.bugReports() });

    if (req.method === 'POST' && route === 'report') {
      const r = ctx.bugReports().find(x => x.id === body.id);
      if (!r) return json(res, 404, { error: 'No such report.' });
      r.done = !!body.done;
      ctx.saveState();
      return json(res, 200, r);
    }

    if (req.method === 'GET' && route === 'admins') return json(res, 200, { admins: adminList(session.email), owner: isOwner(session.email) });

    if (req.method === 'POST' && (route === 'admin-add' || route === 'admin-remove')) {
      if (!isOwner(session.email)) return json(res, 403, { error: 'Only an owner can add or remove admins.' });
      const email = ctx.cleanText(body.email, 200, true).toLowerCase();
      if (route === 'admin-add') {
        if (!validEmail(email)) return json(res, 400, { error: 'That email address doesn’t look right.' });
        if (isAdmin(email)) return json(res, 409, { error: 'They’re already an admin.' });
        if (Object.keys(ctx.data.admins).length >= MAX_ADMINS) return json(res, 400, { error: `The forum can have at most ${MAX_ADMINS} admins.` });
        ctx.data.admins[email] = { addedBy: session.email, added: Date.now() };
        ctx.saveState();
        console.log(`admin: ${email} made an admin by ${session.email}`);
        invite(email, session.email);
      } else {
        if (isOwner(email)) return json(res, 400, { error: 'Owners are set on the server and can’t be removed here.' });
        if (!Object.hasOwn(ctx.data.admins, email)) return json(res, 404, { error: 'They’re not an admin.' });
        delete ctx.data.admins[email];
        endSessions(email);
        ctx.saveState();
        console.log(`admin: ${email} removed as an admin by ${session.email}`);
      }
      return json(res, 200, { admins: adminList(session.email), owner: true });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    console.error(`admin: ${route} failed:`, e.message);
    return json(res, 502, { error: 'Something went wrong talking to Polis. Try again.' });
  }
}

function currentSettings() {
  const out = {};
  for (const k of Object.keys(ctx.DEFAULT_SETTINGS)) out[k] = ctx.setting(k);
  return out;
}

function init(c) {
  ctx = c;
  OWNERS = (process.env.POLIS_ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  ctx.data.sessions = ctx.data.sessions || {};
  ctx.data.admins = ctx.data.admins || {};
  ctx.data.signIns = ctx.data.signIns || {};
  // Someone added here and later made an owner: if they're taken out of
  // POLIS_ADMIN_EMAILS, they stop being an admin too.
  const promoted = OWNERS.filter(email => Object.hasOwn(ctx.data.admins, email));
  for (const email of promoted) delete ctx.data.admins[email];
  // Defaults saved before a setting left POLIS_FIELDS are not sent again.
  const defaults = ctx.settings().topicDefaults || {};
  const dropped = Object.keys(defaults).filter(k => !Object.hasOwn(POLIS_FIELDS, k));
  for (const k of dropped) delete defaults[k];
  if (promoted.length || dropped.length) ctx.saveState();
  setInterval(pruneSessions, 10 * 60000).unref();
  console.log(`admin page: ${OWNERS.length} owner(s), ${Object.keys(ctx.data.admins).length} other admin(s)`);
  return module.exports;
}

module.exports = {
  init, handle, isAdmin: (email) => !!email && isAdmin(email),
  // For the Polis console's sign-in (server/oidc.js).
  signIn: { sendLink: sendSignInLink, peekLink, takeLink, startSession, findSession, sessionByKey, endSession, sameSite, cookieOf, validEmail, SESSION_TTL },
};
