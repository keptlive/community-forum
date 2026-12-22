// Accounts in Community Notify: an optional plug-in.
//
// FORUM_MEMBERS turns it on: "on" loads the installed community-notify
// package, a path loads it from that folder. The forum's accounts then live in
// Community Notify's store (FORUM_MEMBERS_DIR, default members/ next to the
// state file) instead of the hub's state file, and Community Notify answers
// its own routes under /public/members/: other parts of a site (a calendar, a
// directory, a news site) can use the same accounts. Unset or "off": accounts
// stay in the state file, as always. docs/members.md covers moving a forum.
//
// The hub reads and changes accounts as it always has, by account id and with
// its own field names. This file translates: `accounts` looks like the hub's
// plain map, and every read or write goes to the one record in the store, so
// a change made on Community Notify's side shows here at once.
//
//   hub field                       Community Notify record
//   name, created                   the same (created in milliseconds)
//   email + emailVerified           email, once confirmed
//   email, never confirmed          data.forum.unverifiedEmail
//   subs, allTopics                 topics "forum-<conversation id>", "forum-all"
//   devices, removedDevices         the same
//   anything else (xid, ...)        data.forum
//   channel, contact                worked out from the rest
//
// Lists read from an account are frozen: change one by assigning a new one.

const path = require('path');

const PREFIX = 'forum-';
const ALL = 'forum-all';

// The one channel older code and older browsers read.
function channelOf(a) {
  if (a.whatsappVerified && !a.emailVerified) return 'whatsapp';
  if (a.email) return 'email';
  if (a.whatsapp) return 'whatsapp';
  return (a.devices || []).length ? 'push' : 'email';
}
function contactOf(a) {
  const channel = channelOf(a);
  return channel === 'email' ? a.email || null : channel === 'whatsapp' ? a.whatsapp || null : null;
}

// The hub's view of one record.
function view(store, id, rec) {
  const own = () => rec.data.forum || {};
  const bag = () => (rec.data.forum ||= {});
  const get = {
    name: () => rec.name || '',
    created: () => new Date(rec.created).toISOString(),
    email: () => rec.email || own().unverifiedEmail || null,
    emailVerified: () => !!rec.emailVerified,
    emailOff: () => !!rec.emailOff,
    prefer: () => rec.prefer,
    verified: () => own().verified !== false,
    subs: () => Object.freeze(rec.topics.filter((t) => t.startsWith(PREFIX) && t !== ALL).map((t) => t.slice(PREFIX.length))),
    allTopics: () => rec.topics.includes(ALL),
    devices: () => Object.freeze(rec.devices.map((d) => Object.freeze({
      id: d.id, endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth, platform: d.platform, created: new Date(d.created).toISOString(),
    }))),
    removedDevices: () => Object.freeze([...(rec.removedDevices || [])]),
    channel: () => channelOf(account),
    contact: () => contactOf(account),
  };
  const set = {
    name: (v) => { rec.name = v || ''; },
    created: (v) => { rec.created = Date.parse(v) || rec.created; },
    email(v) {
      if (!v) {
        store.setEmail(id, null);
        delete bag().unverifiedEmail;
      } else if (rec.emailVerified) store.setEmail(id, v);
      else bag().unverifiedEmail = v;
    },
    emailVerified(v) {
      if (v && !rec.emailVerified && own().unverifiedEmail) {
        store.setEmail(id, own().unverifiedEmail);
        delete bag().unverifiedEmail;
      } else if (!v && rec.email) {
        bag().unverifiedEmail = rec.email;
        store.setEmail(id, null);
      }
    },
    subs: (list) => {
      const follows = [...new Set(list || [])].map((z) => PREFIX + z).filter((t) => t !== ALL && /^[A-Za-z0-9_.:-]{1,64}$/.test(t));
      rec.topics = [...rec.topics.filter((t) => !t.startsWith(PREFIX) || t === ALL), ...follows];
    },
    allTopics: (on) => {
      rec.topics = rec.topics.filter((t) => t !== ALL);
      if (on) rec.topics.push(ALL);
    },
    devices(list) {
      const keep = new Set((list || []).map((d) => d.endpoint));
      store.removeDevices(id, (d) => !keep.has(d.endpoint));
      for (const d of list || []) store.addDevice(id, { ...d, created: Date.parse(d.created) || Date.now() });
    },
    removedDevices: (list) => { rec.removedDevices = [...(list || [])]; },
    channel() {}, // worked out
    contact() {},
  };
  const account = new Proxy({}, {
    get: (_, k) => (typeof k !== 'string' ? undefined : Object.hasOwn(get, k) ? get[k]() : Object.hasOwn(own(), k) ? own()[k] : undefined),
    set(_, k, v) {
      if (Object.hasOwn(set, k)) set[k](v);
      else if (k === '__proto__') return false;
      else bag()[k] = v;
      rec.updated = Date.now();
      return true;
    },
    deleteProperty(_, k) { delete bag()[k]; return true; },
    has: (_, k) => Object.hasOwn(get, k) || Object.hasOwn(own(), k),
    ownKeys: () => [...new Set([...Object.keys(get), ...Object.keys(own()).filter((k) => k !== 'unverifiedEmail')])],
    getOwnPropertyDescriptor: (_, k) => (account_has(k) ? { value: account[k], enumerable: true, configurable: true, writable: true } : undefined),
  });
  const account_has = (k) => typeof k === 'string' && (Object.hasOwn(get, k) || Object.hasOwn(own(), k));
  return account;
}

// The store as the hub's map of accounts: account id -> account.
function accountsOf(store) {
  const views = new WeakMap(); // record -> its view
  const find = (id) => {
    const rec = typeof id === 'string' ? store.get(id) : null;
    if (!rec) return undefined;
    if (!views.has(rec)) views.set(rec, view(store, id, rec));
    return views.get(rec);
  };
  return new Proxy(Object.create(null), {
    get: (_, id) => find(id),
    has: (_, id) => !!find(id),
    set(_, id, fields) {
      if (store.get(id)) store.remove(id);
      // data.forum marks an account the hub made: Community Notify's clean-up
      // of empty device-only accounts leaves those alone, as the hub does.
      store.put(id, { name: fields.name || '', topics: [], created: Date.parse(fields.created) || Date.now(), data: { forum: {} } });
      const account = find(id);
      for (const [k, v] of Object.entries(fields)) if (k !== 'name' && k !== 'created') account[k] = v;
      return true;
    },
    deleteProperty(_, id) { store.remove(id); return true; },
    ownKeys: () => [...store.entries()].map(([id]) => id),
    getOwnPropertyDescriptor(_, id) {
      const value = find(id);
      return value && { value, enumerable: true, configurable: true, writable: true };
    },
  });
}

// An account as the hub's state file holds it (to move back: docs/members.md).
function toHubAccount(account) {
  const out = {};
  for (const k of Object.keys(account)) out[k] = account[k];
  delete out.prefer;
  delete out.emailOff;
  return JSON.parse(JSON.stringify(out));
}

function load(hub) {
  const which = process.env.FORUM_MEMBERS || '';
  if (!which || which === 'off') return null;
  const name = which === 'on' ? 'community-notify' : path.resolve(which);
  let createNotify;
  try {
    ({ createNotify } = require(name));
  } catch (e) {
    throw new Error(`FORUM_MEMBERS is set, but community-notify could not be loaded from "${name}": ${e.message}`);
  }
  const env = process.env;
  const domain = env.MAILGUN_DOMAIN || '';
  const site = hub.siteConfig();
  const mailOutbox = env.POLIS_MAIL_TEST_OUTBOX || '';
  const notify = createNotify({
    dir: env.FORUM_MEMBERS_DIR || path.join(hub.STATE_DIR, 'members'),
    baseUrl: hub.PUBLIC_URL,
    siteName: hub.BRAND_NAME,
    prefix: '/public/members/',
    storageKey: `${site.storagePrefix || 'forum'}-account`,
    serviceWorker: { url: '/sw.js', scope: '/' },
    manifest: '/manifest.webmanifest',
    icon: '/icon-192.png',
    push: { subject: env.POLIS_VAPID_SUBJECT || hub.PUBLIC_URL },
    signups: () => hub.setting('signups'),
    clientIp: hub.clientIp,
    mail: env.MAILGUN_API_KEY && domain
      ? { mailgun: { apiKey: env.MAILGUN_API_KEY, domain, from: env.EMAIL_FROM || `${hub.BRAND_NAME} <forum@${domain}>` } }
      : undefined,
    outbox: { mail: mailOutbox || undefined, push: env.POLIS_PUSH_TEST_OUTBOX || undefined },
    // Forum administration stays on the forum's own admin page: no admins here.
  });
  const { store } = notify;
  return {
    accounts: accountsOf(store),
    size: () => store.size(),
    vapidFile: path.join(notify.dir, 'vapid.json'),
    publicKey: notify.publicKey,
    // Everything left on `drop` (its other topics, other apps' data, sends
    // still waiting) goes to `keep`, then `drop` is gone.
    merge: (keep, drop) => store.merge(keep, drop),
    // On disk when this returns, like the hub's own state file.
    save() { store.save(); store.flush(); },
    async handle(req, res) {
      const url = req.url || '';
      // The forum's "Phone notifications" switch counts here too.
      if (req.method === 'POST' && url.split('?')[0] === '/public/members/api/push' && !hub.setting('push')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Phone notifications are off right now. Use email instead.' }));
        return true;
      }
      return notify.handle(req, res);
    },
    start: notify.start,
    stop: notify.stop,
  };
}

module.exports = { load, accountsOf, toHubAccount, channelOf, contactOf };
