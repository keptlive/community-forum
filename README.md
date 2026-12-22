# Community Forum

A community discussion site built on [Polis](https://github.com/compdemocracy/polis).
Residents browse topics, vote agree / disagree / pass on short statements,
write their own and start new topics, all from one lightweight page with no
login. Polis maps where people agree. Optional passwordless accounts get
updates on the topics they follow, as a notification on their phone or
computer (Web Push, no app) or by email, and can vote from the email itself.

Three optional plug-ins, each its own project:

- **Members** ([community-notify](https://github.com/keptlive/community-notify)):
  the accounts and their devices in a store other parts of the site can use too
  ([members](docs/members.md)). Without it, the hub keeps them itself.
- **Petitions** ([community-petitions](https://github.com/keptlive/community-petitions)):
  attributed public petitions, signed online or on paper.
- **Calendar** ([community-calendar](https://github.com/keptlive/community-calendar)):
  a community events calendar.

Polis itself runs with a few changes, kept in a fork (Polis is AGPL; this
repository is MIT): **[keptlive/polis, branch `keptlive`](https://github.com/keptlive/polis/tree/keptlive)**
(see `patches/README.md`). Every page's footer links there ("Source",
the `sourceUrl` setting), as the AGPL asks of a modified Polis. The stock Polis admin console
stays available (behind its own login) for moderation, next to the forum's
own admin page. Its login can be an outside OpenID Connect provider such as
Auth0, or the hub itself: the forum's admins then sign in to the console
with an emailed link, and no login company is needed
([self-hosted sign-in](docs/self-hosted-sign-in.md)).

## What is here

| Path | What it is |
|---|---|
| `server/polis-server.js` | The hub: a Node service (no dependencies) that proxies the Polis REST API with a self-signed admin JWT, exposes a small public API, keeps accounts, and sends notifications (Web Push and Mailgun email) |
| `server/admin.js` | The admin page's API (`/public/admin/*`): switches, topics and moderation, people, announcements, petitions, bug reports |
| `server/oidc.js` | Optional: the hub as the Polis console's OpenID Connect provider (`/oidc/*`), signing the forum's admins in with the admin page's emailed link |
| `server/push.js` | Web Push with Node's `crypto`: VAPID (RFC 8292), payload encryption (RFC 8291), push-service allowlist |
| `server/petitions-host.js` | Loads Community Petitions when `FORUM_PETITIONS` is set, and connects it to the forum's accounts, email, push and settings |
| `server/whatsapp.js` | WhatsApp voting bridge, loaded only with `POLIS_WHATSAPP=on` |
| `web/` | The pages as templates: the forum (`landing.html`), the admin page, privacy policy, terms, mission (an example to rewrite), service worker, app manifest, icons, fonts, and `forum-alpha.js` for Polis's own topic page |
| `bin/build-web.js` | Builds the site from `web/` and a site config, for nginx to serve |
| `config/site.example.json` | Every site setting, for the made-up town of Riverton |
| `deploy/` | nginx vhost, rate limits, systemd unit, Polis compose override |
| `docs/` | [Configuration](docs/configuration.md), [plug-ins](docs/plugins.md), [hub API](docs/api.md), [self-hosted sign-in for the Polis console](docs/self-hosted-sign-in.md), [WhatsApp bridge](docs/whatsapp-bridge.md) |
| `patches/README.md` | Where the Polis changes are: the fork |
| `test/` | `node --test test/*.test.cjs`; `test/browser/e2e.cjs` drives the page in Chromium (needs `playwright-core`) |

## How it fits together

```
internet ── nginx (TLS)
   ├── /, /admin, /privacy, …  → the built pages        (bin/build-web.js output)
   ├── /public/…               → hub :9876              (public API, rate-limited)
   ├── /<topic-slug>, /t/…     → hub → the page or Polis (X-Accel-Redirect)
   ├── /petitions, /p/…        → hub → Community Petitions   (plug-in)
   ├── /oidc/…                 → hub: the Polis console's sign-in (optional)
   ├── /alpha/, /_astro/       → Polis participation client (topic pages)
   └── everything else         → Polis server :5000     (REST API, admin console)

WhatsApp ── your bot ── hub :9876 /wa/*   (loopback only; only with POLIS_WHATSAPP=on)
```

The browser votes **directly against the Polis API** (same origin) with an
anonymous per-browser id; the hub is not in the voting path. The hub's
public surface is `/public/*` and the slug routes: topic list, topic
creation (validated, honeypot, per-address rate limits), sign-in by email,
notifications on a device, follow / unfollow, closing your own topic, and
results.

## Setup

1. **Polis.** Build and run Polis from the fork (branch `keptlive`) with
   Docker Compose, adding `deploy/docker-compose.override.yml` (loopback-only
   ports). In Polis's `.env`, set `BRAND_LEAD` and `BRAND_NAME` (the topic
   page's header), `BRAND_SHORT` (the Polis admin console's header),
   `STORAGE_PREFIX` (the same as `storagePrefix` in your site config) and
   `SOURCE_URL` (the fork you build from); see the fork's `FORK.md`.
2. **Keys.** Generate an RS256 key pair; give Polis the public key
   (`server/keys/`, per the Polis docs) and the hub the private key
   (`jwt-private.pem` next to `polis-server.js`, mode 600). The hub signs its
   own admin JWT with it. Set `POLIS_JWT_ISS` to Polis's issuer.
3. **The hub.** Copy this repository to `/opt/community-forum`, install the
   systemd unit from `deploy/community-forum.service.example`, and set at
   least `POLIS_PUBLIC_URL`, `BRAND_NAME`, `POLIS_ADMIN_EMAILS` and (for
   email) the Mailgun variables. Every setting:
   [docs/configuration.md](docs/configuration.md).
4. **The pages.** Copy `config/site.example.json`, make it yours (name,
   place, links, examples, legal wording, plug-ins), and build:
   `node bin/build-web.js --config site.json --out /var/www/forum`. Rewrite
   `web/mission.html` for your site, or turn it off (`modules.mission`).
5. **nginx.** Install `deploy/nginx-vhost.conf.example` and
   `deploy/ratelimit.conf`, point DNS, get a certificate.
6. **Plug-ins (optional).** Petitions and the calendar:
   [docs/plugins.md](docs/plugins.md). WhatsApp:
   [docs/whatsapp-bridge.md](docs/whatsapp-bridge.md).
7. **The Polis console's sign-in.** Point Polis's `AUTH_*` settings at an
   OIDC provider such as Auth0, or turn on the hub's own
   ([docs/self-hosted-sign-in.md](docs/self-hosted-sign-in.md), which also
   covers moving a site over from Auth0).

The hub makes its VAPID key pair (`vapid.json`), address salt (`ip-salt`)
and link key (`link-secret`) next to the state file on first start, and,
with the Polis console's sign-in on, its signing key (`oidc-key.pem`).

## Security notes

- The hub binds `127.0.0.1` only. nginx marks every request it passes with
  `X-External-Request: 1`. The `/wa/*` and local admin routes handle phone
  numbers and act without a sign-in: the hub answers them only to a caller on
  the same machine that sends the key in `local-key`, so a proxy that forgets
  the mark exposes nothing.
- `voting-state.json` (accounts, contacts, devices, creator keys),
  `jwt-private.pem`, `oidc-key.pem` (the console's sign-in, when on),
  `vapid.json`, `ip-salt`, `link-secret`, `local-key`, and the petitions and
  members folders are
  runtime secrets or private data: all gitignored; never commit them. Back up `vapid.json`: browsers bind every subscription
  to that key, so losing it silently ends them all.
- Visitors' IP addresses are reduced to salted hashes on arrival.
- Push subscriptions are accepted only for the browsers' own push services
  (Google, Apple, Mozilla, Microsoft), so the hub can't be pointed at other
  hosts.
- Topic creation is rate-limited (per address per hour, and per day),
  length-capped and honeypot-trapped. Emails carry per-topic and global
  unsubscribe links.

## Tests

```sh
node --test --test-concurrency=1 test/*.test.cjs
```

The tests start the real hub against a fake Polis. With
`FORUM_TEST_MEMBERS=1` they run with the accounts in Community Notify
(`../community-notify`, or `FORUM_TEST_NOTIFY`). The petitions tests run
when `../community-petitions` is next to this repository, and are skipped
otherwise (with `FORUM_TEST_REQUIRE_PETITIONS=1`, as in CI, they fail
instead). `FORBIDDEN_WORDS="one,two"` also checks that no built page carries
those words (for example the names of the site you adapted it from). `test/browser/e2e.cjs` drives the built page in Chromium as an
Android phone, an iPhone, a Home Screen app and an in-app browser:
`PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node test/browser/e2e.cjs`.
`test/browser/oidc-e2e.cjs` signs in to a stand-in for the Polis console
with the real oidc-client-ts (`OIDC_CLIENT_TS=/path/to/oidc-client-ts/dist/browser/oidc-client-ts.min.js`).

## License

[MIT](LICENSE). The fonts in `web/fonts/` are under the SIL Open Font
License 1.1 (license files next to them). Polis, and the fork with the
forum's changes to it, are under the AGPL.
