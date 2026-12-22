# Members

By default the hub keeps its accounts in its own state file. With
[Community Notify](https://github.com/keptlive/community-notify) beside it,
accounts, devices and confirmed addresses live in that project's store
instead. A site can then use one account for the forum and for its other
notifications.

## Turn it on

For a new forum:

```ini
Environment=FORUM_MEMBERS=/opt/community-notify
Environment=FORUM_MEMBERS_DIR=/var/lib/community-forum/members
```

`FORUM_MEMBERS=on` uses the installed npm package. The folder holds
`notify-state.json` and `vapid.json`; keep it private and back it up with the
state file. Don't run a second Community Notify process on the same folder.

What changes:

- `/public/members/` is Community Notify's account page: devices, topics,
  email on or off, one channel or both. The forum's own notification
  settings keep working on the same accounts.
- Each forum topic is the Community Notify topic `forum-<id>`; `forum-all` is
  every new topic.
- Someone who turns all email off there gets no updates from the forum by
  email. Sign-in links and codes still go out.

## Move an existing forum

Stop the hub, and back up its data. Then:

```sh
node bin/move-accounts.js plan  --state /opt/community-forum/server/voting-state.json \
  --petitions /var/lib/community-forum/petitions --notify /opt/community-notify
node bin/move-accounts.js apply --state ... --petitions ... --notify ... --to /var/lib/community-forum/next
node bin/move-accounts.js check --to /var/lib/community-forum/next
```

`plan` writes nothing. `apply` makes a new folder and only reads the old
data; it stops if an account, device, follow, address or signature would be
lost. The push key, link key and address salt come along, so subscriptions,
sign-ins and the links in old emails keep working.

Start the hub on the new folder:

```ini
Environment=STATE_FILE=/var/lib/community-forum/next/voting-state.json
Environment=POLIS_JWT_KEY=/var/lib/community-forum/next/jwt-private.pem
Environment=POLIS_PETITIONS_DIR=/var/lib/community-forum/next/petitions
Environment=FORUM_MEMBERS=/opt/community-notify
```

## Go back

Stop the hub and restore the old settings. `rollback --to <folder>` checks
that the old data is byte for byte what it was and moves the new folder
aside. If people have used the forum since the move, it refuses; use
`export --to <folder> --out <another>` to write the current data in the old
layout, and start the old hub on that.
