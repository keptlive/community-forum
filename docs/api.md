# Hub API

The hub (`server/polis-server.js`) listens on 127.0.0.1. nginx passes only
`/public/*`, `/t/*`, `/p/*`, single-segment paths and the statement gate to
it, and marks each request with `X-External-Request: 1`. The hub refuses
every other route, marked or not, unless the caller sends the local key
(below).

"Account" below is the account id: the bearer credential a browser keeps
in `localStorage` (and, after an email link, in the HttpOnly `forum_acct`
cookie).

## Public (`/public/*`)

Topics and voting:

- `GET /public/topics` — active topics, safe fields only, sorted by
  engagement.
- `POST /public/create` — `{ topic, description?, statements?: string[≤5],
  accountId?, website }` (`website` is a honeypot). Rate-limited per address
  and per day. Answers the topic and a creator key.
- `POST /public/close` — `{ zinvite, key }`: the creator closes their own
  topic.
- `POST /public/topic-remove` — `{ accountId, zinvite }`: a creator removes
  their topic within an hour, or while nobody else has voted.
- `GET /public/results?z=` — live per-statement tallies and the parts of the
  opinion map the page shows (unless results are hidden for the topic).
- `GET /public/topic-switches?z=` — one topic's results switch, for Polis's
  own page (`web/forum-alpha.js`).
- `GET /public/settings` — the forum's switches the pages follow, and
  `modules: { petitions, calendar }`.
- `GET /public/stats?account=`, `GET /public/my-activity?account=` — the
  member's own votes, statements and topics.
- `POST /public/account-xid` — `{ accountId, xid }`: a browser with vote
  history gives its voting identity to an account that has none.
- `POST /public/bug` — a bug report from the page footer: kept for the admin
  page, and emailed to `POLIS_BUG_EMAIL` when set.

Accounts and sign-in (no passwords):

- `POST /public/signin` — `{ email }`: emails a sign-in link and a 6-digit
  code. An address without an account gets one when the link or code is
  used.
- `POST /public/signin-complete` — `{ token }` (the link) or `{ id, code }`
  (typed), plus `previousAccountId` and `xid` to fold this browser's
  device-only account in.
- `GET /public/me` — the account of this browser's `forum_acct` cookie.
- `POST /public/signout` — forgets the cookie.
- `GET /public/account?account=` — fresh account state (name, follows,
  devices) for re-syncing on page load.
- `POST /public/account` — older sign-up form: name and email, confirmed by
  a link (`GET /public/verify?token=`), collected with
  `GET /public/claim?claim=`.

Notifications:

- `GET /public/push-key` — the VAPID public key browsers subscribe with.
- `POST /public/push` — `{ subscription, accountId?, name?, zinvite?,
  allTopics?, xid? }`: notifications on this device in one tap. Adds the
  subscription to the account, or makes a device-only account.
- `POST /public/push-remove` — `{ accountId, endpoint }` or
  `{ accountId, deviceId }`.
- `POST /public/device-code` — `{ accountId }` → `{ code }`, and
  `POST /public/device-redeem` — `{ code }` → the account. A one-time code
  (30 minutes) that signs an iPhone's Home Screen app in.
- `POST /public/subscribe` / `POST /public/unsubscribe` —
  `{ accountId, zinvite }` (or `{ accountId, all: true }`).
- `GET /public/unsubscribe?account=ID&z=ZINVITE|all=1` — the unsubscribe
  page for email footer links.

Voting by email:

- `GET /public/email-vote`, `POST /public/email-vote-submit` — signed vote
  links in notification emails, chained through the remaining statements.
- `POST /public/email-reply` — Mailgun forwards replies here ("agree",
  "a d p"); they become votes, and a receipt goes back.

The admin page (`/admin`, `web/admin.html`) uses `/public/admin/*`; see the
comment at the top of `server/admin.js`. Sign-in is by an emailed link for
the addresses in `POLIS_ADMIN_EMAILS` and the admins they add.

## Plug-ins

- **Petitions** (`FORUM_PETITIONS`): `/petitions`, `/p/*` and
  `/public/petition*`, answered by Community Petitions. Its routes are in
  [community-petitions/docs/api.md](https://github.com/keptlive/community-petitions/blob/main/docs/api.md).
- **Members** (`FORUM_MEMBERS`): `/public/members/*`, answered by Community
  Notify ([members](members.md)).
- **Calendar** (`FORUM_CALENDAR`): `/public/calendar/*`, answered by
  Community Calendar
  ([its docs](https://github.com/keptlive/community-calendar/blob/main/docs/host-integration.md)).

## The Polis console's sign-in (`/oidc/*`, optional)

With the site config's `oidc` section on, the hub is an OpenID Connect
provider for the Polis admin console, under the issuer
`<POLIS_PUBLIC_URL origin>/oidc`: discovery
(`/oidc/.well-known/openid-configuration`), `/oidc/jwks`,
`/oidc/authorize` (code flow, PKCE S256), `/oidc/signin` and
`/oidc/verify` (the emailed link), `/oidc/token`, `/oidc/userinfo` and
`/oidc/logout`. nginx passes `/oidc/` to the hub like `/public/`. Off,
every `/oidc/` address answers 404. Details:
[self-hosted sign-in](self-hosted-sign-in.md#endpoints).

## Local programs only (never expose)

For programs on the same machine. Each request needs the header
`X-Forum-Local-Key` with the contents of `local-key`, a file (mode 600) the
hub makes next to its state file on first start; without it these routes
answer 404. A request marked `X-External-Request` is refused even with it.

```sh
curl -H "X-Forum-Local-Key: $(cat /opt/community-forum/server/local-key)" \
  http://127.0.0.1:9876/conversations
```

The `/wa/*` routes exist only with `POLIS_WHATSAPP=on`.

- `POST /create`, `POST /seed`, `POST /seed-bulk`, `GET /info/:zinvite` —
  unrestricted admin conversation management (used by trusted local bots).
- `POST /admin/close` — `{ zinvite }`: close any topic.
- `GET /conversations` — active topic list.
- `POST /wa/group`, `POST /wa/dm` — WhatsApp voting state machine
  (`{ phone, name, text }` → `{ responses: [{ text, dmPhone? }] }`).
- `GET /wa/pending-notifications` — drain queued outbound DMs (poll this from
  the component that can actually send WhatsApp messages).
- `POST /wa/notify` — `{ phone, text }` queue an outbound DM.
- `GET /wa/state/:phone` — a user's voting-session state.

## Voting from the browser

The frontend talks straight to Polis (same origin), not through the hub:

1. `GET /api/v3/participationInit?conversation_id=Z&xid=web:<uuid>` →
   `auth.token` (Bearer) + `nextComment`
2. `POST /api/v3/votes` `{ conversation_id, tid, vote: -1|0|1 }`
3. `POST /api/v3/comments` `{ conversation_id, txt }`

The `xid` is a random per-browser ID kept in localStorage — the same
mechanism the WhatsApp flow uses with phone numbers.

## Notifications

A 5-minute checker diffs each conversation's statement count. When new
statements appear, each follower of that topic is notified, at most once an
hour per topic: every device on the account gets a push notification that
opens the topic; a confirmed email gets a Mailgun message with vote links and
unsubscribe links; with the WhatsApp bridge on, a WhatsApp contact gets a
queued DM. Followers also hear when a topic closes, and get a weekly reminder
of statements they haven't voted on. Accounts with `allTopics` hear about
every new topic (and every new petition, with the petitions plug-in).

Push payloads are encrypted to the device (RFC 8291) and signed with the
hub's VAPID key (RFC 8292). A device whose push service answers 404 or 410
is removed. (A brand-new subscription can be answered 410 for a few
seconds by Google's push service; the hub drops such a device too. Community
Notify waits before believing an early "gone"; the hub does not yet.)
