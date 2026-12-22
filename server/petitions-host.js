// Community Petitions inside the forum hub: an optional plug-in.
//
// FORUM_PETITIONS turns it on: "on" loads the installed community-petitions
// package, a path loads it from that folder
// (FORUM_PETITIONS=/opt/community-petitions). Unset or "off": no petitions,
// and the hub answers none of their routes.
//
// This file is the host side of the module's interface
// (community-petitions/docs/integration.md): the forum's accounts, its email
// design, Web Push and the optional WhatsApp bridge, its switches and its
// admins. Petition data stays where the forum always kept it:
// POLIS_PETITIONS_DIR, or petitions/ next to this file.
//
// Site words for the petitions (place, legal notices, examples) come from the
// "petitions" section of the forum's site config (FORUM_SITE_CONFIG, the same
// file bin/build-web.js reads). The page itself is built by bin/build-web.js
// and served by nginx: the hub answers page requests with X-Accel-Redirect
// to /_petitions.

const fs = require('fs');
const path = require('path');

function siteConfig() {
  const file = process.env.FORUM_SITE_CONFIG;
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Could not read FORUM_SITE_CONFIG (${file}): ${e.message}`);
  }
}

function load(hub) {
  const which = process.env.FORUM_PETITIONS || '';
  if (!which || which === 'off') return null;
  const name = which === 'on' ? 'community-petitions' : path.resolve(which);
  let createPetitions;
  try {
    ({ createPetitions } = require(name));
  } catch (e) {
    throw new Error(`FORUM_PETITIONS is set, but community-petitions could not be loaded from "${name}": ${e.message}`);
  }
  const site = siteConfig();
  const prefix = site.storagePrefix || 'forum';

  // One message, the way the forum delivers to one account: email in the
  // forum's design (with an unsubscribe footer unless the message is a
  // one-off note), then WhatsApp when the bridge is on, then the account's
  // devices unless the message is for email only.
  async function emailTo(accountId, acct, m) {
    // A one-off note about the member's own petition, or an update they can stop.
    const to = acct && (m.email && m.email.unsubscribe === false ? hub.acctEmail(acct) : hub.updatesEmail(acct));
    if (!m.email || !to) return false;
    const unsub = m.email.unsubscribe === false ? null : hub.unsubscribeLink(accountId, null);
    return hub.sendEmail(
      to,
      m.email.subject,
      `${m.email.text}\n\n—\n${hub.BRAND_NAME} · ${hub.PUBLIC_URL}` + (unsub ? `\nUnsubscribe from everything: ${unsub}` : ''),
      unsub,
      null,
      hub.emailShell(m.email.heading, m.email.html,
        unsub ? `<a href="${unsub}" style="color:#8a887f;">Unsubscribe from everything</a><br>` : ''),
    );
  }
  function chatTo(acct, m) {
    const phone = m.chat && hub.acctWhatsapp(acct);
    if (phone) hub.queueWa({ phone, text: m.chat });
  }
  async function pushTo(accountId, acct, m) {
    if (m.push === false || !hub.updatesPush(acct)) return 0;
    return hub.pushToAccount(accountId, acct, { title: m.title, body: m.body, url: m.url, tag: m.tag });
  }

  return createPetitions({
    dir: process.env.POLIS_PETITIONS_DIR || path.join(hub.DIR, 'petitions'),
    baseUrl: hub.PUBLIC_URL,
    site: {
      name: hub.BRAND_NAME,
      place: process.env.POLIS_PETITION_PLACE || site.place?.name || '',
      ...(site.petitions || {}),
      forum: true,
      // The forum's own localStorage keys and "who am I" route, so its
      // sign-in carries over to the petitions page.
      storageKey: `${prefix}-account`,
      storagePrefix: prefix,
      meUrl: '/public/me',
    },
    getAccount: hub.getAccount,
    isAdmin: hub.isAdmin,
    // Petition administration happens on the forum's own admin page (its
    // emailed sign-in link, Strict cookie and Origin check), not through the
    // module's token routes.
    adminRoutes: false,
    acctEmail: hub.acctEmail,
    // An organizer needs a confirmed way to be reached: email, or WhatsApp
    // while the bridge is on.
    isReachable: (id, acct) => !!(hub.acctEmail(acct) || hub.acctWhatsapp(acct)),
    accountCookie: 'forum_acct',
    // The hub's own: clientIp() already hashes, as it always has, so stored
    // hashes keep matching.
    clientIp: hub.clientIp,
    hashIp: hub.hashIp,
    linkSecret: hub.LINK_SECRET,
    setting: hub.setting,
    updateOn: hub.updateOn,
    pageShell: hub.pageShell,
    emailShell: hub.emailShell,
    emailButton: hub.emailButton,
    emailQuote: hub.emailQuote,
    sendEmail: ({ to, subject, text, html, unsubscribe, replyTo }) =>
      hub.sendEmail(to, subject, text, unsubscribe || null, replyTo || null, html || null),
    async send(accountId, m) {
      const acct = hub.getAccount(accountId);
      if (!acct) return false;
      await emailTo(accountId, acct, m);
      chatTo(acct, m);
      await pushTo(accountId, acct, m);
      return true;
    },
    // A new petition: the WhatsApp announcement group, then everyone who
    // follows everything new (not the organizer).
    async announce(m) {
      const group = hub.waAnnounceJid();
      if (group && m.chat) hub.queueWa({ phone: group, text: m.chat });
      for (const [accountId, acct] of Object.entries(hub.allAccounts())) {
        if (!acct.allTopics || acct.verified === false || accountId === m.exclude) continue;
        chatTo(acct, m);
        await pushTo(accountId, acct, m);
        await emailTo(accountId, acct, m);
      }
    },
    page: { accel: '/_petitions' },
  });
}

// siteConfig: also read by the hub for its "oidc" section (server/oidc.js).
module.exports = { load, siteConfig };
