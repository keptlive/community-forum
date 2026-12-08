# Polis changes

The forum runs on [Polis](https://github.com/compdemocracy/polis) with a
few changes to Polis itself:

- the topic page in the forum's name and colors, with a "Source" link;
- the topic page's email box signs up through the forum's notifications;
- readable topic URLs, keeping a device's own participant token, and
  reviewing your own votes and the results;
- the topic page's server-side rendering behind a TLS proxy;
- the Polis server's admin sign-in reading a verified email from the
  identity provider's userinfo endpoint when the access token has none.
- no third-party analytics (upstream's Simple Analytics) and no Google
  Fonts on the pages Polis serves.

Polis is under the AGPL, so those changes live in a fork, not in this MIT
repository:

**https://github.com/keptlive/polis/tree/keptlive** (branch `keptlive`; a
fork's default branch is upstream's). Each change is its own commit on top
of the Polis commit the deployment started from; `FORK.md` in the fork lists
them and explains the build settings in Polis's `.env`: `BRAND_LEAD`,
`BRAND_NAME`, `BRAND_SHORT`, `STORAGE_PREFIX` (must equal this forum's
`storagePrefix`) and `SOURCE_URL`.

Build Polis from that branch with its own docker compose files, adding
`deploy/docker-compose.override.yml` from this repository.

This folder used to hold `alpha-client.patch`. It was replaced by the fork,
which is easier to keep up to date with Polis.
