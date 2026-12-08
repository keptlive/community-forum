# Self-hosted sign-in for the Polis console

The Polis admin console (moderation, conversation settings, reports) signs
in through an OpenID Connect provider. Out of the box that is an outside
company, such as Auth0. The hub can be the provider instead: the people who
can sign in to the forum's `/admin` page sign in to the Polis console the
same way, with a link emailed to them. No outside login company, no
passwords.

Auth0, or any other OIDC provider, stays a supported choice: Polis only
needs an issuer, a client ID, an audience and a JWKS address, and those can
point at either.

## How it works

1. An admin opens the Polis console. It sends the browser to the hub's
   sign-in page (`/oidc/authorize`).
2. They enter their address. The hub emails a link (the admin page's own
   kind: one use, 15 minutes, the same limits).
3. The link opens a page with a **Sign in** button. Pressed in the
   browser that asked for the link, it opens a 12-hour sign-in session at
   the hub and sends the browser back to the console with a one-time code.
   In any other browser it signs nothing in and says to open the link where
   it was asked for (it still works there).
4. The console trades the code for tokens (with PKCE). The access token is
   signed by the hub and carries the admin's address, marked verified.
   Polis checks it against the hub's public key and finds (or makes) the
   admin's Polis account by that address.
5. Every hour the console gets a new token in a hidden frame, without
   another email, until the 12-hour session ends. Signing out of the
   console ends the session.

Who may sign in: the owners (`POLIS_ADMIN_EMAILS`), the admins added on the
admin page, and any address in `oidc.extraEmails`. Anyone else is told that
only the forum's admins can sign in, and gets no email. Removing an admin
on the admin page ends their console session too.

## 1. The hub

Add an `oidc` section to the site config (the file `FORUM_SITE_CONFIG`
points at; set that variable if it isn't yet):

```json
"oidc": {
  "enabled": true,
  "clientId": "polis-admin",
  "audience": "polis",
  "redirectUris": ["https://forum.example.org"],
  "postLogoutRedirectUris": ["https://forum.example.org/home2"],
  "extraEmails": []
}
```

| Setting | Default | What it is |
|---|---|---|
| `enabled` | `false` | `true` turns the provider on. Off, every `/oidc/` address answers 404. |
| `clientId` | `"polis-admin"` | The console's client ID: Polis's `AUTH_CLIENT_ID`. Not `dev-client-id` (the console's sign-out skips the provider for that value). |
| `audience` | `"polis"` | The access token's audience: Polis's `AUTH_AUDIENCE`. Must differ from `clientId`. |
| `redirectUris` | required | Where the console may be sent back to, matched exactly. Polis's console uses the site's origin with no trailing slash: `https://forum.example.org`. |
| `postLogoutRedirectUris` | none | Where sign-out may send the browser, matched exactly. The console asks for `<origin>/home2`. Not listed: sign-out ends on the hub's own "Signed out" page. |
| `extraEmails` | none | Addresses that may sign in to the Polis console without being admins of the forum (they don't get the admin page). |

The issuer is the origin of `POLIS_PUBLIC_URL` plus `/oidc`, for example
`https://forum.example.org/oidc`, and must be https.

Restart the hub. On first start it makes its signing key,
`oidc-key.pem` next to the state file (mode 600; `FORUM_OIDC_KEY` to put
it elsewhere). It is not the key the hub signs Polis participant tokens
with (`jwt-private.pem`), and the hub refuses to start if it (or the
previous key) is, or if `POLIS_JWT_ISS` equals the issuer. The log
says:

```
oidc: Polis console sign-in on, issuer https://forum.example.org/oidc, 0 extra address(es), key 1a2b3c4d
```

## 2. nginx

The provider lives under `/oidc/`. Add this to the site, next to the
`/public/` location (it is in `deploy/nginx-vhost.conf.example`, marked
OIDC):

```nginx
location /oidc/ {
    limit_req zone=polis_public burst=15 nodelay;
    proxy_pass http://127.0.0.1:9876;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Host $host;
    proxy_set_header X-External-Request 1;
}
```

Reload nginx and check that both answer:

```sh
curl https://forum.example.org/oidc/.well-known/openid-configuration
curl https://forum.example.org/oidc/jwks
```

The Polis server reads the JWKS from inside its container. Check that it
can reach it there too:

```sh
docker compose exec server node -e "fetch('https://forum.example.org/oidc/jwks').then(r => r.text()).then(console.log)"
```

The console and the hub must share an origin (they do with the example
nginx site): the hub sends no CORS headers.

## 3. The Polis server

In Polis's `.env`:

```sh
AUTH_ISSUER=https://forum.example.org/oidc        # exactly the hub's issuer: no trailing slash
AUTH_AUDIENCE=polis                                # oidc.audience
AUTH_CLIENT_ID=polis-admin                         # oidc.clientId
JWKS_URI=https://forum.example.org/oidc/jwks
```

The server compares the token's `iss` and `aud` with `AUTH_ISSUER` and
`AUTH_AUDIENCE` exactly, so a trailing slash on one side is enough to
refuse every sign-in. Leave the other settings (`AUTH_NAMESPACE`,
`POLIS_JWT_ISSUER`, ...) as they are. `POLIS_JWT_ISSUER` (the hub's
`POLIS_JWT_ISS`) must not equal `AUTH_ISSUER`; with the defaults they
differ (`https://forum.example.org/` and `https://forum.example.org/oidc`).

## 4. The console (build settings)

The file-server image builds the console with the same `.env` values:
`AUTH_ISSUER`, `AUTH_CLIENT_ID` and `AUTH_AUDIENCE` are build arguments
(see `docker-compose.yml`), so the image must be rebuilt after they change:

```sh
docker compose build file-server
docker compose up -d server file-server
```

The console sends the browser back to the site's origin
(`https://forum.example.org/?code=...`). The forum's home page passes
`?code=` and `?error=` on to the console at `/home2`; keep that script at
the top of `web/landing.html`. The console renews its token in a hidden
frame on the same pages, so don't send `X-Frame-Options: DENY` for `/` or
`/home2` (`SAMEORIGIN` is fine).

## Moving a site from Auth0

Do the hub and nginx steps (1 and 2) first; they change nothing for Polis
until its settings point at the hub. Then:

1. **Check who signs in to the console.** Everyone who uses it must be an
   owner, an admin on the admin page, or listed in `oidc.extraEmails`,
   under the address they want to use.
2. **Check the addresses in Polis.** Polis finds an account by its email,
   compared exactly, and the hub sends addresses in lower case. In Polis's
   database:

   ```sql
   SELECT uid, email FROM users WHERE email <> lower(email);
   ```

   Lower-case those that belong to admins
   (`UPDATE users SET email = lower(email) WHERE uid = ...;`). If a
   lower-case copy already exists, that is two accounts: decide which one
   keeps the conversations first.
3. **Switch Polis** (steps 3 and 4), and sign in to the console. Your
   conversations should all be there.
4. **Keep the Auth0 tenant** until every admin has signed in once, then
   delete the Auth0 application.

What happens to the admins' existing logins:

- Polis remembers each login as a row in `oidc_user_mappings`: the
  provider's subject (`auth0|...`, `email|...`, `google-oauth2|...`) and
  the Polis account it opens. The hub's logins have subjects of their own
  (`forum|...`, a keyed hash of the address, never the address).
- On an admin's first sign-in through the hub, Polis has no row for the new
  subject. It looks the account up by the address (verified, as the hub's
  token says) and, since that account is linked to the old Auth0 subject,
  moves the link to the new one ("the new login wins", in Polis's
  `create-user.ts`). It is the same Polis account: same conversations,
  same moderator rights. Nothing else changes in Polis.
- An admin who signed in to Auth0 with a different address (a Google login
  with a personal address, say) gets a new, empty Polis account under the
  hub's address. Either sign in with the address that owns the
  conversations (make it an admin, or list it in `oidc.extraEmails`), or
  add the new account as a moderator of each conversation from the old
  one before switching.
- People who aren't admins and aren't listed can no longer sign in to the
  console. Their Polis accounts and conversations stay.
- Browsers keep the old Auth0 session under a different key and ignore it:
  everyone signs in once more.
- The hub's own Polis login (the admin token it signs for
  `POLIS_ADMIN_UID`) is not affected.

To go back to Auth0, restore the four settings and rebuild the console.
Each admin's first Auth0 sign-in moves their link back the same way. With
the Polis fork, a new login whose email Auth0 reports as unverified is
refused, so check that Auth0 has the addresses verified.

## Rotating the signing key

Tokens last at most an hour, and the hub publishes the previous key next to
the current one, so a rotation signs nobody out:

```sh
cd /opt/community-forum/server            # where the state file is
mv oidc-key.pem oidc-key.previous.pem
systemctl restart community-forum         # makes a new oidc-key.pem; both keys are in /oidc/jwks
# an hour or more later:
rm oidc-key.previous.pem
systemctl restart community-forum
```

Polis fetches the JWKS again when a token names a key it hasn't seen.

If the key may have leaked, delete it instead of keeping it as the previous
key, restart the hub, and restart the Polis server (it caches the keys it
has fetched). Admins sign in again. Losing the key does no other harm: the
hub makes a new one.

## Security

- **Code flow with PKCE only.** `S256` is required; `plain` and requests
  without a challenge are refused. Redirect addresses must match the list
  exactly, and nothing else is ever redirected to. Codes are random 256-bit
  values, work once, for 60 seconds, and are held in memory only (a hub
  restart in the middle of a sign-in means one more click). Code, client ID
  and PKCE checks are constant-time. A code presented twice ends the
  sign-in session it came from.
- **The emailed link.** One use, 15 minutes, opened through a page whose
  button signs in (mail scanners that open links first don't use it up).
  The sign-in page's form and the button need this site's `Origin`, and the
  form carries a token tied to the browser. The button works only in the
  browser that asked for the link (a `__Host-` cookie, which other
  subdomains of the site's domain can't set): someone who asks for a link
  to their own address and gets an admin to press it signs nobody in.
- **The session.** A random token in an HttpOnly, Secure, SameSite=Strict
  cookie scoped to `/oidc`, 12 hours; the state file keeps only its hash,
  next to the admin page's sessions. It is not an admin page session, and
  an admin page session doesn't open the console. A code is refused once
  its session has ended (signed out, or a code presented twice). If a
  browser sends two session cookies (one planted by another subdomain of
  the site's domain), neither counts. Such a subdomain can still keep an
  admin from signing in that way, but not sign them in as someone else;
  host the forum on a domain whose subdomains you control, as for the
  admin page.
- **No refresh tokens.** The console renews in a hidden frame with that
  cookie (`prompt=none`), so no long-lived credential sits in the
  browser's storage. The access token lasts an hour (less if the session
  ends sooner). A token already issued can't be withdrawn from Polis
  before it expires: removing an admin stops new tokens and the hub's
  `/oidc/userinfo` refuses at once, but Polis accepts the last token for
  up to an hour (rotate the key and restart Polis to cut that short).
- **Limits** per connection: 60 authorization requests and 30 token
  requests per 10 minutes, and the admin page's link limits (10 requests
  an hour from one connection; 3 links an hour and 10 a day to one
  address, unless it has signed in from that connection before). nginx's
  `polis_public` zone sits in front.
- **What the hub logs** about the console's sign-in names no address, code
  or token. (The admin page's own log lines name admin addresses, as
  before.) nginx's access log does record the emailed link's address,
  `/oidc/verify?t=...`, as it does the admin page's links: anyone who can
  read that log while a link is unused (up to 15 minutes) could use it, in
  the browser that asked for it only. To keep link tokens out, log those
  paths without the query string: in nginx's `http` block,
  `log_format noquery '$remote_addr [$time_local] "$request_method $uri" $status';`,
  and inside `location /oidc/`,
  `access_log /var/log/nginx/access.log noquery;`. The hub's pages send `Referrer-Policy: strict-origin`,
  so the link never leaves in a `Referer`.
- **Who is an admin is visible:** the sign-in page says when an address
  can't sign in, as the admin page does, so a typo shows.
- **The subject** is an HMAC of the address with the hub's `link-secret`.
  If that file is replaced, subjects change and Polis moves each link to
  the new subject by address on the next sign-in.
- During `FORUM_READONLY`, new console sign-ins and renewals wait (every
  POST is refused); a console already signed in keeps working until its
  token expires.

## Endpoints

Under the issuer, `https://forum.example.org/oidc`:

| Address | What it is |
|---|---|
| `GET /.well-known/openid-configuration` | Discovery. |
| `GET /jwks` | The public signing keys (current, and the previous one during a rotation). |
| `GET /authorize` | Authorization code flow. `response_type=code`, `scope` with `openid`, `code_challenge` + `code_challenge_method=S256`, `state` and `nonce` passed through, `prompt=none` or `login`, `max_age`, `audience` (must equal `oidc.audience` when sent). |
| `POST /signin` | The sign-in page's form. |
| `GET`, `POST /verify?t=` | The emailed link's page and its button. |
| `POST /token` | `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`, `client_id` (form-encoded). Answers `access_token`, `id_token`, `token_type`, `expires_in`, `scope`. |
| `GET`, `POST /userinfo` | `Authorization: Bearer <access token>` → `{ sub, email, email_verified }`. |
| `GET /logout` | Ends this browser's session. `post_logout_redirect_uri` (listed ones only), `state`, `client_id`. |

The access token (`typ: at+jwt`, RS256, `kid`): `iss`, `sub`, `aud`
(`oidc.audience`), `client_id`, `scope`, `email`, `email_verified: true`,
`auth_time`, `iat`, `exp`, `jti`. The ID token: `iss`, `sub`, `aud`
(`oidc.clientId`), `iat`, `exp`, `auth_time`, `at_hash`, `nonce` when one
was sent, and `email`, `email_verified` with the `email` scope.

## When it doesn't work

| What you see | Likely cause |
|---|---|
| "unknown client_id" on the hub's page | `AUTH_CLIENT_ID` in the console's build differs from `oidc.clientId`. |
| "an address this forum doesn't know (redirect_uri)" | The console's origin is not in `oidc.redirectUris` exactly (scheme, host, no trailing slash). |
| The console loops back to sign-in, or says "Invalid authentication token" | `AUTH_ISSUER` or `AUTH_AUDIENCE` on the Polis server differs from the hub's (a trailing slash is enough), or the server can't fetch `JWKS_URI`. The server log says which. |
| After the link, the forum's home page shows instead of the console | The `?code=` forwarding script was removed from `web/landing.html`. |
| "Open this link where you asked for it" | The link was opened in another browser than the one that asked (a phone's mail app often uses its own). Copy the link into the browser that asked; it still works there. Or open the console in this browser and ask again. |
| "This browser didn't say where the request came from" | The browser or an extension strips the `Origin` header. Use another browser. |
| A new admin gets an empty console | Their address differs from the one on their Polis account (see "Moving a site from Auth0"). |
