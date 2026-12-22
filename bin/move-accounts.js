#!/usr/bin/env node
// Moves a forum's data to the layout with accounts in Community Notify, and
// back (docs/members.md). Stop the hub first.
//
//   node bin/move-accounts.js plan     --state <voting-state.json> [--petitions <folder>] --notify <community-notify>
//   node bin/move-accounts.js apply    (the same) --to <new folder>
//   node bin/move-accounts.js check    --to <new folder>
//   node bin/move-accounts.js rollback --to <new folder> [--discard-new]
//   node bin/move-accounts.js export   --to <new folder> --out <another new folder>
//
// plan      a dry run: reads, counts, writes nothing.
// apply     makes the new folder: the state file without its accounts, a
//           members/ folder with them, and byte-for-byte copies of the push
//           key, the link key, the address salt, the Polis key and the
//           petitions. Every account is read back and compared with the
//           original before the folder gets its name; on any difference
//           nothing is left behind. Run again, it changes nothing.
// check     the counts of the old data and the new, side by side.
// rollback  checks that the old data is byte for byte what it was, and moves
//           the new folder aside. Refuses if the new data has changed since
//           (people signed up, signed, followed): export those first, or
//           pass --discard-new.
// export    the new folder's current data in the old layout, for going back
//           without losing anything.
//
// The old files are only ever read. Output is counts, never names or
// addresses. --details <file> writes the ids of accounts with a problem to a
// private file. Other options: --also <folder> (repeatable) copies another
// data folder along under its own name; --drop-bad-ids leaves out accounts
// whose id no browser could ever have used.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { accountsOf, toHubAccount } = require('../server/members');

const MANIFEST = '.move.json';
// Beside the state file. A forum without the first two has nobody to keep them for.
const SECRETS = ['vapid.json', 'link-secret', 'ip-salt', 'jwt-private.pem', 'oidc-key.pem', 'oidc-key.previous.pem', 'local-key'];

class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const len = (o) => (o && typeof o === 'object' ? Object.keys(o).length : 0);
const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return stop(`${f} could not be read (${e.code || 'not valid JSON'}).`); }
};

// Every file under a folder: relative path -> sha256.
function tree(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) tree(p, base, out);
    else if (e.isFile()) out[path.relative(base, p)] = sha(fs.readFileSync(p));
    else stop(`${path.relative(base, p)} is not an ordinary file.`);
  }
  return out;
}
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(path.join(from, e.name), path.join(to, e.name));
    else put(path.join(to, e.name), fs.readFileSync(path.join(from, e.name)));
  }
}
function put(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
}

function sourceOf(o) {
  if (!o.state) stop('Which state file? --state <voting-state.json>');
  const state = path.resolve(o.state);
  const dir = path.dirname(state);
  const folders = {};
  const petitions = o.petitions ? path.resolve(o.petitions) : path.join(dir, 'petitions');
  if (o.petitions && !fs.existsSync(petitions)) stop(`There is no ${petitions}.`);
  if (fs.existsSync(petitions)) folders.petitions = petitions;
  for (const f of o.also || []) {
    const name = path.basename(path.resolve(f));
    if (folders[name] || ['members', ...SECRETS].includes(name)) stop(`--also ${name}: that name is taken.`);
    if (!fs.existsSync(f)) stop(`There is no ${f}.`);
    folders[name] = path.resolve(f);
  }
  const secrets = {};
  const given = { 'vapid.json': o.vapid, 'link-secret': o['link-secret'], 'ip-salt': o['ip-salt'], 'jwt-private.pem': o['jwt-key'] };
  for (const name of SECRETS) {
    const f = given[name] ? path.resolve(given[name]) : path.join(dir, name);
    if (fs.existsSync(f)) secrets[name] = f;
    else if (given[name]) stop(`There is no ${f}.`);
  }
  return { state, secrets, folders };
}
// What the source is, byte for byte.
function fingerprint(src) {
  const out = { state: sha(fs.readFileSync(src.state)) };
  for (const [name, f] of Object.entries(src.secrets)) out[name] = sha(fs.readFileSync(f));
  for (const [name, d] of Object.entries(src.folders)) out[name + '/'] = tree(d);
  return out;
}

// --- Counting. The old side is counted here from the raw file, not by the
// import, so the two counts check each other. ---
function countAccounts(list) {
  const n = { accounts: 0, 'confirmed emails': 0, 'unconfirmed emails': 0, follows: 0, 'follow everything': 0, 'closed follows': 0, devices: 0, 'removed devices': 0, 'voting identities': 0, 'WhatsApp numbers': 0 };
  for (const raw of list) {
    const a = modern(raw);
    n.accounts++;
    if (a.email) n[a.emailVerified ? 'confirmed emails' : 'unconfirmed emails']++;
    n.follows += new Set(a.subs || []).size;
    if (a.allTopics) n['follow everything']++;
    n['closed follows'] += (a.closedFollows || []).length;
    n.devices += (a.devices || []).length;
    n['removed devices'] += (a.removedDevices || []).length;
    if (a.xid) n['voting identities']++;
    if (a.whatsapp) n['WhatsApp numbers']++;
  }
  return n;
}
// Accounts from before contacts were confirmed one by one, as the hub reads them.
function modern(a) {
  if (a.email !== undefined || a.emailVerified !== undefined) return a;
  const { channel, contact } = a, ok = a.verified !== false;
  return { ...a, email: channel === 'email' ? contact : null, emailVerified: channel === 'email' && !!contact && ok,
    ...(channel === 'whatsapp' && contact ? { whatsapp: contact, whatsappVerified: ok } : {}) };
}
function countState(s) {
  return {
    admins: len(s.admins), 'admin sign-ins': len(s.adminSessions), 'topics by residents': len(s.communityTopics), 'topic addresses': len(s.topicSlugs),
    'sign-ups waiting': len(s.pendingVerifications), 'device codes': len(s.deviceCodes), 'bug reports': len(s.bugReports),
  };
}
function countPetitions(dir) {
  const file = dir && path.join(dir, 'petitions.json');
  if (!file || !fs.existsSync(file)) return {};
  const p = readJson(file);
  const signatures = Object.values(p.signatures || {}).flat();
  return {
    petitions: len(p.petitions), signatures: signatures.length,
    'signatures with an email': signatures.filter((x) => x && x.email).length,
    'signature drawings and sheets': Object.keys(tree(dir)).length - 1,
  };
}

const loadStore = (notify, dir) => require(path.join(notify, 'lib/store.js')).createStore(dir);

// One account, old or new, in the same form.
function plain(account, normalEndpoint) {
  const { channel, contact, ...a } = modern(account);
  for (const k of Object.keys(a)) if (a[k] == null || a[k] === false || a[k] === '' || (Array.isArray(a[k]) && !a[k].length)) delete a[k];
  if (a.email) a.email = String(a.email).trim().toLowerCase();
  if (a.subs) a.subs = [...new Set(a.subs)].sort();
  if (a.verified === undefined && account.verified !== false) a.verified = true;
  if (a.devices) {
    a.devices = a.devices.map((d) => ({ endpoint: normalEndpoint(d.endpoint), p256dh: d.p256dh, auth: d.auth, platform: d.platform || 'other', created: d.created }))
      .sort((x, y) => (x.endpoint < y.endpoint ? -1 : 1));
  }
  return a;
}

function read(o) {
  if (!o.notify) stop('Where is community-notify? --notify <folder>');
  const notify = path.resolve(o.notify);
  const { fromForumState } = require(path.join(notify, 'lib/forum-import.js'));
  const { normalEndpoint } = require(path.join(notify, 'lib/push.js'));
  const { validToken } = require(path.join(notify, 'lib/util.js'));
  const src = sourceOf(o);
  const print = fingerprint(src);
  const state = readJson(src.state);
  if (state.accountsIn === 'members') stop('The accounts of this state file are in Community Notify already.');
  if (!state.webAccounts || typeof state.webAccounts !== 'object') stop('This file has no accounts (webAccounts). Is it the hub’s state file?');
  let entries = Object.entries(state.webAccounts);
  let left = 0;
  if (o['drop-bad-ids']) {
    const ok = entries.filter(([id]) => validToken(id));
    left = entries.length - ok.length;
    entries = ok;
  }
  // null prototype: an id like __proto__ stays an ordinary key.
  const webAccounts = Object.fromEntries(entries);
  const { accounts, report } = fromForumState({ webAccounts }, { keepEmpty: true, now: Math.floor(fs.statSync(src.state).mtimeMs) });
  const before = { ...countAccounts(entries.map(([, a]) => a)), ...countState(state), ...countPetitions(src.folders.petitions) };
  const problems = [];
  if (report.badIds) problems.push(`${report.badIds} account id(s) no browser can use (--drop-bad-ids leaves them out)`);
  if (report.duplicateEmails) problems.push(`${report.duplicateEmails} confirmed address(es) unusable or on a second account: delete or correct one on the admin page`);
  if (report.devicesDropped) problems.push(`${report.devicesDropped} device(s) malformed or on two accounts`);
  if (report.followsDropped) problems.push(`${report.followsDropped} follow(s) of a topic id that can’t exist`);
  if (before.devices && !src.secrets['vapid.json']) problems.push('devices, but no vapid.json (--vapid): every phone would stop getting notifications');
  if (!src.secrets['link-secret']) problems.push('no link-secret (--link-secret): links in emails already sent would stop working');
  if (!src.secrets['ip-salt']) problems.push('no ip-salt (--ip-salt): admins’ known connections and signers’ address hashes would no longer match');
  if (src.secrets['vapid.json']) {
    const k = readJson(src.secrets['vapid.json']);
    if (!k.publicKey || !k.privateKey) problems.push('vapid.json has no key pair');
  }
  if (problems.length && o.details) {
    const map = new Map(accounts);
    const ids = entries.filter(([id, a]) => {
      const n = map.get(id), m = modern(a || {});
      return !n || n.devices.length !== (m.devices || []).length || (m.email && m.emailVerified && !n.emailVerified);
    }).map(([id]) => id);
    fs.writeFileSync(o.details, ids.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  }
  return { src, print, state, entries, accounts, before, problems, left, notify, normalEndpoint };
}

function countNew(to, notify) {
  // A copy: opening a store may touch its file.
  const tmp = fs.mkdtempSync(path.join(path.dirname(to), '.move-read-'));
  try {
    fs.copyFileSync(path.join(to, 'members/notify-state.json'), path.join(tmp, 'notify-state.json'));
    const store = loadStore(notify, tmp);
    const map = accountsOf(store);
    const accounts = Object.entries(map).map(([id, a]) => [id, toHubAccount(a)]);
    const state = readJson(path.join(to, 'voting-state.json'));
    return { accounts, state, after: { ...countAccounts(accounts.map(([, a]) => a)), ...countState(state), ...countPetitions(path.join(to, 'petitions')) } };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function table(before, after) {
  const rows = [...new Set([...Object.keys(before), ...Object.keys(after || {})])];
  const w = Math.max(...rows.map((r) => r.length));
  const lines = rows.map((r) => `  ${r.padEnd(w)}  ${String(before[r] ?? 0).padStart(6)}${after ? `  ${String(after[r] ?? 0).padStart(6)}${(before[r] ?? 0) === (after[r] ?? 0) ? '' : '  <- differs'}` : ''}`);
  return [`  ${''.padEnd(w)}  ${'old'.padStart(6)}${after ? `  ${'new'.padStart(6)}` : ''}`, ...lines].join('\n');
}
const differ = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => (a[k] ?? 0) !== (b[k] ?? 0));

function plan(o) {
  const r = read(o);
  console.log(table(r.before));
  if (r.left) console.log(`  (${r.left} account(s) with an unusable id left out)`);
  console.log(`  secrets found: ${Object.keys(r.src.secrets).join(', ') || 'none'}`);
  if (r.problems.length) stop(`Not ready to move:\n- ${r.problems.join('\n- ')}`);
  console.log('Dry run: ready to move, nothing was written.');
  return r;
}

const manifestOf = (to) => {
  const f = path.join(to, MANIFEST);
  return fs.existsSync(f) ? readJson(f) : null;
};

function apply(o) {
  if (!o.to) stop('Where to? --to <new folder>');
  const to = path.resolve(o.to);
  const done = fs.existsSync(to) ? manifestOf(to) : null;
  if (fs.existsSync(to) && !done) stop(`${to} exists and was not made by this tool. Choose a new folder.`);
  if (done) {
    if (!isDeepStrictEqual(done.print, fingerprint(sourceOf(o)))) stop(`${to} was made from other data. Roll it back first, then apply again.`);
    console.log(`Already moved on ${done.moved}, from this same data. Nothing was changed.`);
    return;
  }
  const r = read(o);
  if (r.problems.length) {
    console.log(table(r.before));
    stop(`Nothing was moved:\n- ${r.problems.join('\n- ')}`);
  }
  for (const f of [r.src.state, ...Object.values(r.src.folders)]) {
    if (to === f || to.startsWith(f + path.sep)) stop('The new folder can’t be inside the old data.');
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const work = fs.mkdtempSync(to + '.partial-');
  try {
    const moved = new Date().toISOString();
    for (const [name, f] of Object.entries(r.src.secrets)) {
      if (name !== 'vapid.json') put(path.join(work, name), fs.readFileSync(f));
    }
    for (const [name, d] of Object.entries(r.src.folders)) copyTree(d, path.join(work, name));
    const store = loadStore(r.notify, path.join(work, 'members'));
    for (const [id, a] of r.accounts) store.put(id, a);
    store.save();
    store.flush();
    if (r.src.secrets['vapid.json']) put(path.join(work, 'members/vapid.json'), fs.readFileSync(r.src.secrets['vapid.json']));
    const { webAccounts, ...rest } = r.state;
    put(path.join(work, 'voting-state.json'), JSON.stringify({ ...rest, accountsIn: 'members', accountsMoved: moved }, null, 2));

    // Read back what was written, and compare.
    const { accounts, state, after } = countNew(work, r.notify);
    const wrong = differ(r.before, after);
    const got = new Map(accounts);
    const changed = r.entries.filter(([id, a]) => {
      const b = got.get(id);
      if (!b) return true;
      const x = plain(a, r.normalEndpoint), y = plain(b, r.normalEndpoint);
      if (!x.created) delete y.created;
      (x.devices || []).forEach((d, i) => { if (!d.created) { delete d.created; if (y.devices?.[i]) delete y.devices[i].created; } });
      return !isDeepStrictEqual(x, y);
    }).length;
    const { accountsIn, accountsMoved, ...stateBack } = state;
    const same = isDeepStrictEqual(stateBack, JSON.parse(JSON.stringify(rest)));
    const copies = Object.keys(r.src.folders).every((n) => isDeepStrictEqual(tree(path.join(work, n)), r.print[n + '/']));
    console.log(table(r.before, after));
    if (wrong.length || changed || !same || !copies) {
      stop(`Nothing was moved: ${[wrong.length && `counts differ (${wrong.join(', ')})`, changed && `${changed} account(s) differ`, !same && 'the state file differs', !copies && 'a copied folder differs'].filter(Boolean).join('; ')}.`);
    }
    if (!isDeepStrictEqual(r.print, fingerprint(r.src))) stop('Nothing was moved: the old data changed meanwhile. Is the hub still running?');
    put(path.join(work, MANIFEST), JSON.stringify({ version: 1, moved, source: r.src, notify: r.notify, print: r.print, counts: r.before, made: tree(work) }, null, 2));
    fs.renameSync(work, to);
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    throw e;
  }
  console.log(`Moved to ${to}. All accounts read back equal; the old data is unchanged.`);
}

function opened(o) {
  if (!o.to) stop('Which folder? --to <new folder>');
  const to = path.resolve(o.to);
  const m = fs.existsSync(to) && manifestOf(to);
  if (!m) stop(`${to} was not made by this tool.`);
  return { to, m, notify: path.resolve(o.notify || m.notify) };
}

function check(o) {
  const { to, m, notify } = opened(o);
  const { after } = countNew(to, notify);
  console.log(table(m.counts, after));
  const same = isDeepStrictEqual(m.print, fingerprint(m.source));
  console.log(same ? 'The old data is byte for byte what it was.' : 'The old data has CHANGED since the move.');
  const diff = differ(m.counts, after);
  if (diff.length || !same) stop(diff.length ? `Counts differ: ${diff.join(', ')}. (Expected once the new hub has been in use.)` : 'See above.');
  console.log('Counts are equal.');
}

function rollback(o) {
  const { to, m } = opened(o);
  if (!isDeepStrictEqual(m.print, fingerprint(m.source))) stop('The old data is not what it was at the move. Restore it from the backup, or use export. Nothing was changed.');
  const now = tree(to);
  delete now[MANIFEST];
  const touched = Object.keys({ ...now, ...m.made }).filter((f) => now[f] !== m.made[f] && f !== 'local-key');
  if (touched.length && !o['discard-new']) {
    stop(`The new data has changed since the move (${touched.length} file(s)). Going back now would lose that: use export and start the old hub on its result, or pass --discard-new. Nothing was changed.`);
  }
  const aside = `${to}.rolled-back-${new Date().toISOString().replace(/[:.]/g, '')}`;
  fs.renameSync(to, aside);
  console.log(`Rolled back. The old data is byte for byte what it was:\n  ${m.source.state}\nThe new folder is kept at ${aside}`);
}

function exportBack(o) {
  const { to, m, notify } = opened(o);
  if (!o.out) stop('Where to? --out <new folder>');
  const out = path.resolve(o.out);
  if (fs.existsSync(out)) stop(`${out} exists. Choose a new folder.`);
  const { accounts, state, after } = countNew(to, notify);
  const { accountsIn, accountsMoved, ...rest } = state;
  const work = fs.mkdtempSync(out + '.partial-');
  try {
    put(path.join(work, 'voting-state.json'), JSON.stringify({ ...rest, webAccounts: Object.fromEntries(accounts) }, null, 2));
    for (const name of SECRETS) {
      const f = path.join(to, name === 'vapid.json' ? 'members/vapid.json' : name);
      if (fs.existsSync(f)) put(path.join(work, name), fs.readFileSync(f));
    }
    for (const name of Object.keys(m.source.folders)) copyTree(path.join(to, name), path.join(work, name));
    const back = readJson(path.join(work, 'voting-state.json'));
    const counts = { ...countAccounts(Object.values(back.webAccounts)), ...countState(back), ...countPetitions(path.join(work, 'petitions')) };
    console.log(table(after, counts).replace('   old', '   new').replace(/ {2} {3}new\n/, '  export\n'));
    if (differ(after, counts).length) stop('Counts differ; nothing was exported.');
    fs.renameSync(work, out);
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    throw e;
  }
  console.log(`Exported to ${out}, in the old layout.`);
}

function parse(argv) {
  const o = {};
  const flags = ['drop-bad-ids', 'discard-new'];
  const values = ['state', 'petitions', 'to', 'notify', 'vapid', 'link-secret', 'ip-salt', 'jwt-key', 'details', 'out', 'also'];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (argv[i].startsWith('--') && flags.includes(name)) o[name] = true;
    else if (argv[i].startsWith('--') && values.includes(name) && argv[i + 1] !== undefined) {
      if (name === 'also') (o.also ||= []).push(argv[++i]);
      else o[name] = argv[++i];
    } else stop(`Unknown option: ${argv[i]}`);
  }
  return o;
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const run = { plan, apply, check, rollback, export: exportBack }[cmd];
  try {
    if (!run) stop('usage: move-accounts.js plan|apply|check|rollback|export (see the top of this file)');
    process.umask(0o077);
    run(parse(rest));
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { plan, apply, check, rollback, exportBack };
