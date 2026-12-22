# Configuration

A forum has two kinds of settings:

- **The site config** (JSON, `config/site.example.json`): the words, links
  and plug-ins of the public pages. `bin/build-web.js` reads it to build the
  pages; the hub reads parts of it (`storagePrefix`, `paths.discussions`, `petitions`, `oidc`) when
  `FORUM_SITE_CONFIG` points at it.
- **The hub's environment** (`deploy/community-forum.service.example`):
  addresses, keys, email, plug-ins.

## The site config

| Setting | Default | What it is |
|---|---|---|
| `name` | `"Community Forum"` | The full name: page titles, the app name, emails. |
| `shortName` | `"Forum"` | The Home Screen app name, and the name in notification help ("Settings → Notifications → Riverton Forum"). |
| `brand` | `{ "lead": "", "em": "Community Forum" }` | The page heading: "Riverton *Community Forum*". |
| `wordmark` | from `brand` | The header's wordmark: `{ "lead": "riverton.", "em": "forum", "label": "Riverton Forum home" }`. |
| `tagline` | | Under the heading. |
| `description` | | The app manifest's description. |
| `place` | | `{ "name": "Riverton", "full": "the Town of Riverton", "kind": "town" }`. `name` in running text ("Coming up in Riverton"), `full` on the mission page, `kind` (town, village, city, neighborhood) in a few sentences. |
| `homeUrl` | `"/"` | Where the wordmark and "Home" links go. |
| `timeZone` | `"UTC"` | The IANA time zone of the calendar preview on the home page, e.g. `"America/Chicago"`. |
| `storagePrefix` | `"forum"` | The prefix of the page's `localStorage` keys (`forum-account`, `forum-xid`, …). Pick it once: changing it later signs every browser out and gives it a new voting identity. |
| `sourceUrl` | `https://github.com/keptlive/polis/tree/keptlive` | The "Source" link in every footer. The topic pages run a modified Polis (AGPL-3.0), whose section 13 asks that its users be offered the source: point this at the fork you build from. Empty: no link. |
| `bugEmail` | `""` | An address shown under "Report a bug". Empty: none shown (reports still reach the admin page). |
| `policyUpdated` | the build date | "Last updated …" on the privacy policy and terms. |
| `whatsappHistory` | `false` | `true` if the forum once sent updates over WhatsApp: the privacy policy then says what happens to those numbers. |
| `paths` | see below | Where each page lives. |
| `modules` | all off but mission | `{ "calendar": false, "petitions": false, "mission": true }`: which plug-ins and pages the site has. Must match the hub (`FORUM_PETITIONS`, `FORUM_CALENDAR`) and nginx. |
| `examples` | town examples | Placeholder text: `topic`, `statement`, and the admin page's `announcement` `{ title, body }`. |
| `hero` | | The home page's opening: `kicker` (a line above the title; default `place.full`) and `deck` (HTML). |
| `disclaimer` | generic | HTML at the end of the mission page: who runs the site, and that it is not an official government site. |
| `legal.petitionsTerms` | generic | HTML: the terms' paragraph on what petitions here are not. Name the laws and the clerk of your place. |
| `petitions` | `{}` | Community Petitions' own site settings ([its configuration](https://github.com/keptlive/community-petitions/blob/main/docs/configuration.md)): `place`, `authority`, `examples`, `legal`. The forum fills in the name, header, links and sign-in. |
| `petitionsModule` | the npm package | The community-petitions folder, for building `petitions.html` (or `--petitions` on the command line). |
| `oidc` | off | The hub as the Polis console's sign-in provider: `{ "enabled": true, "clientId", "audience", "redirectUris", "postLogoutRedirectUris", "extraEmails" }`. Read by the hub only. Every setting, and the Polis side: [self-hosted sign-in](self-hosted-sign-in.md). |

`paths` (defaults): `discussions` `/`, `calendar` `/calendar`, `petitions`
`/petitions`, `mission` `/mission`, `privacy` `/privacy`, `tos` `/tos`. The
header shows Calendar, Discussions, Petitions and Mission, for the ones that
are on. nginx must serve each page at its path
(`deploy/nginx-vhost.conf.example`).

Build:

```sh
node bin/build-web.js --config /etc/community-forum/site.json --out /var/www/forum \
  --petitions /opt/community-petitions
```

Run it again after changing the config or updating the code. The templates
in `web/` use `{{name}}`-style placeholders (`lib/template.js`); a typo or a
missing setting stops the build instead of showing "undefined".

## The hub's environment

| Variable | Default | What it is |
|---|---|---|
| `POLIS_PUBLIC_URL` | `https://forum.example.org` | The public origin, for links in emails and notifications. |
| `POLIS_API_URL` | `http://127.0.0.1:5000` | The Polis server's API. |
| `POLIS_JWT_ISS` | `POLIS_PUBLIC_URL` + `/` | Must equal Polis's `POLIS_JWT_ISSUER`. |
| `POLIS_JWT_KEY` | `jwt-private.pem` next to the hub | The RS256 private key the hub signs its Polis admin token with. |
| `POLIS_ADMIN_UID` | `2` | The Polis user the hub acts as. |
| `PORT` | `9876` | Loopback port. |
| `STATE_FILE` | `voting-state.json` next to the hub | Accounts, follows, devices, settings. The salt (`ip-salt`), link key (`link-secret`) and VAPID keys (`vapid.json`) are made next to it on first start. |
| `IP_SALT_FILE`, `LINK_SECRET_FILE` | `ip-salt`, `link-secret` next to the state file | The salt for hashing visitors' addresses, and the key for signed links (unsubscribe, email votes). Keep them with the state. |
| `BRAND_NAME` | `Community Forum` | The name in emails and notifications. |
| `BRAND_LEAD`, `BRAND_EM` | `""`, `Community Forum` | The email header, "Riverton *Community Forum*". Without `BRAND_LEAD`: `BRAND_NAME`. |
| `POLIS_ADMIN_EMAILS` | none | The admin page's owners, comma-separated. |
| `MAILGUN_API_KEY`, `MAILGUN_DOMAIN` | none | Email. Without them no email is sent. |
| `EMAIL_FROM` | `BRAND_NAME <forum@MAILGUN_DOMAIN>` | The sender. |
| `POLIS_BUG_EMAIL` | none | Where bug reports are also emailed. |
| `POLIS_VAPID_FILE`, `POLIS_VAPID_SUBJECT` | `vapid.json` next to the state file (in `FORUM_MEMBERS_DIR` with `FORUM_MEMBERS`), `POLIS_PUBLIC_URL` | Web Push keys and contact. |
| `FORUM_LOCAL_KEY_FILE` | `local-key` next to the state file | The key programs on this machine send to use the hub's local routes ([API](api.md#local-programs-only-never-expose)). Made on first start. |
| `FORUM_MEMBERS` | off | `on` (the npm package) or the community-notify folder: keep the accounts in Community Notify ([members](members.md)). |
| `FORUM_MEMBERS_DIR` | `members/` next to the state file | Community Notify's private data folder. |
| `FORUM_PETITIONS` | off | `on` (the npm package) or the community-petitions folder. |
| `POLIS_PETITIONS_DIR` | `petitions/` next to the hub | The petitions' private data folder. |
| `POLIS_PETITION_PLACE` | none | The place petitions default to, if the site config's `petitions.place` is not set. |
| `FORUM_SITE_CONFIG` | none | The site config file; the hub uses its `storagePrefix`, `paths.discussions` (where sign-in links open), `petitions` and `oidc` sections. |
| `FORUM_OIDC_KEY` | `oidc-key.pem` next to the state file | With `oidc` on: the private key the hub signs the Polis console's tokens with, made on first start (mode 600). Never the participant key (`POLIS_JWT_KEY`). A file named like it with `.previous.pem` (`oidc-key.previous.pem`) is published too, for a key rotation ([self-hosted sign-in](self-hosted-sign-in.md)). |
| `FORUM_OIDC_DEV_HTTP` | off | `1`: allow an `http://` issuer and redirect addresses for the console's sign-in. Local tests only. |
| `FORUM_CALENDAR` | off | Community Calendar's forum adapter, e.g. `/opt/community-calendar/integrations/community-forum.cjs`. |
| `FORUM_CALENDAR_DIR` | the calendar's own default | The calendar's data folder. |
| `POLIS_WHATSAPP` | off | `on` brings back the WhatsApp bridge (`docs/whatsapp-bridge.md`). |
| `FORUM_NO_TIMERS` | off | `1`: no background work (statement checks, reminders, the calendar's collectors). For a copy that must send nothing. The hub refuses to start if the old names `NEWS_MIGRATION_STAGING` or `NEWS_MIGRATION_READONLY` are set. |
| `FORUM_READONLY` | off | `1`: every change is refused with 503, during a move. |
| `POLIS_MAIL_TEST_OUTBOX`, `POLIS_PUSH_TEST_OUTBOX` | none | Tests only: write emails and pushes to a file instead of sending them. |
| `FORUM_OIDC_TEST_CODE_TTL_MS` | 60000 | Tests only: how long a console sign-in code works. |
