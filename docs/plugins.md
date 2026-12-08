# Plug-ins: petitions and the calendar

The forum is the discussion site. Two separate projects add to it, each
optional, each its own repository:

| | Repository | Hub setting | Site config | nginx |
|---|---|---|---|---|
| Petitions | [community-petitions](https://github.com/keptlive/community-petitions) | `FORUM_PETITIONS` | `modules.petitions`, `petitions` | the PETITIONS block |
| Calendar | [community-calendar](https://github.com/keptlive/community-calendar) | `FORUM_CALENDAR` | `modules.calendar`, `paths.calendar` | see the calendar's docs |

Turn each on in all three places: the hub loads it, the pages link to it,
nginx routes to it. A plug-in that is on in the hub but cannot be loaded
stops the hub at start-up with a message saying so.

Both use the forum's accounts. A member signed in on the forum is signed in
on the petitions page and the calendar; forum admins (`POLIS_ADMIN_EMAILS`
and the admins they add) administer petitions and calendar events.

## Petitions

Community Petitions is a module with a host interface: accounts
(`getAccount`, `isAdmin`), email, and notes to organizers (`send`,
`announce`). `server/petitions-host.js` is the forum's side of it:

- accounts are the forum's (`webAccounts`, the `forum_acct` cookie);
- email goes through the hub's Mailgun sender in the forum's email design,
  with the forum's unsubscribe links;
- notes to an organizer go by email, WhatsApp (when the bridge is on) and
  Web Push to their devices, like the forum's own updates;
- a new petition is announced to accounts that follow everything new;
- the forum's switches (Settings on the admin page) turn petitions, signer
  comments, organizer emails and petition notifications on and off;
- administration (closing a petition, erasing a signature on request) is
  on the forum's admin page only, behind its emailed sign-in link and
  Strict cookie: the module's own `/public/petition-admin/*` routes are off
  (`adminRoutes: false`);
- data stays in `POLIS_PETITIONS_DIR` (default `server/petitions/`), its own
  private folder, never in the forum's state file.

The page (`petitions.html`) is built by `bin/build-web.js` from the
community-petitions template, in the forum's header and footer, and nginx
serves it: the hub answers `/petitions` and `/p/<slug>` with
`X-Accel-Redirect: /_petitions`.

Set up:

```sh
git clone https://github.com/keptlive/community-petitions /opt/community-petitions
cd /opt/community-petitions && npm install     # optional: QR codes on paper sheets
```

then `FORUM_PETITIONS=/opt/community-petitions` and
`FORUM_SITE_CONFIG=/etc/community-forum/site.json` for the hub,
`"modules": { "petitions": true }` and a `petitions` section (your place,
your legal notices) in the site config, rebuild the pages, and add the
PETITIONS block to nginx.

## Calendar

Community Calendar ships an adapter for this forum,
`integrations/community-forum.cjs`. Point `FORUM_CALENDAR` at it; the hub
calls its `initialize()` with the forum's accounts, admin check, email and
push, routes `/public/calendar/*` to it, and starts its collectors (unless
`FORUM_NO_TIMERS=1`). The calendar keeps its own data
(`FORUM_CALENDAR_DIR`) and serves its own page; see
[its host integration guide](https://github.com/keptlive/community-calendar/blob/main/docs/host-integration.md),
which also covers the calendar's site config (`signin.storage_key` must be
the forum's `<storagePrefix>-account`).

With `modules.calendar` on, the forum's home page shows the next events
from `/public/calendar/events` and links to `paths.calendar`.
