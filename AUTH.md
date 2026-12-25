# Accounts, API keys and OAuth

AgentSplit v2 uses self-hosted Better Auth with Google as its identity provider, and Sign in with Apple when the Apple settings are set. PostgreSQL (`db2`) stores accounts, sessions, memberships, invitations, hashed API keys and OAuth data. No hosted auth vendor or email service is used. Better Auth telemetry is off. The code is in `src/server/auth/` (sign-in, linking, Sign in with Apple, sessions, API keys, OAuth and agent connections) and `src/server/account.ts` (the Settings screens). The owner bootstrap is `src/server/auth/owner-bootstrap.ts`.

## Google sign-in

- Google sign-in asks only for `openid`, `email` and `profile`. "Linking" below says when it joins an existing account.
- The Google client is a Google Auth Platform **Web application** client. Its redirect URI is `https://<app host>/api/auth/callback/google`, now `https://agentsplit.net/api/auth/callback/google` (DEPLOYMENT.md, "Domain").
- The server needs `BASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `BETTER_AUTH_SECRET` (at least 32 characters). Without them, the server does not start. Set them only in the production host's settings file (DEPLOYMENT.md).
- The iPhone app signs in with its own Google Auth Platform **iOS** client (bundle ID `net.agentsplit.ios`). It gets a Google ID token with PKCE and posts it to `/api/auth/sign-in/social`. The server accepts ID tokens whose audience is `GOOGLE_CLIENT_ID` or `GOOGLE_IOS_CLIENT_ID`. The app then sends the session cookie that it gets back, with the app's `Origin`, like the web client (ios/README.md).
- Only a verified email gives access. A session of an unverified account is refused.
- The sign-in page keeps the requested page in `next`. The server accepts only same-origin callback paths, so a link such as `/\evil.example` is refused.
- Better Auth rate-limits its own routes, with the counters in PostgreSQL.
- New accounts have no daily cap. Better Auth's per-address rate limits above still apply.

## Sign in with Apple

Apple sign-in exists only when all five `APPLE_*` settings are set (DEPLOYMENT.md). Without them the server runs as before: no client shows an Apple button, and linking stays off. The reference data (`reference.get`, which needs no session) lists the providers in `signInProviders`, and the web and the iPhone app show a button only for those. `src/server/auth/apple.ts` holds what Better Auth's Apple provider does not do.

- Sign in with Apple asks for the name and the email. The person can hide the email behind an Apple relay address, and can share no name. An account without a name sees a prompt for one on the dashboard.
- **Clients.** The web flow uses the Services ID (`APPLE_SERVICES_ID`). Its return URL is `<BASE_URL>/api/auth/callback/apple`, which Apple calls with a form POST, so `https://appleid.apple.com` is a trusted origin. The iPhone app signs in natively and posts Apple's ID token, with its nonce and the first-time name, to `/api/auth/sign-in/social`. The server accepts Apple ID tokens whose audience is the Services ID or the bundle ID (`APPLE_APP_BUNDLE_ID`). An Apple ID token needs the raw nonce whose SHA-256 is its nonce claim, so a copied token signs nobody in. The first-time name is cut to the name limit, because it comes from the client unsigned.
- **Client secrets.** Each call to Apple carries a client secret: an ES256 JWT that the Sign in with Apple key signs, for the client that makes the call. The server signs the web client's secret at start, for 180 days, so each deploy renews it. A key that cannot sign stops the start. The hourly job logs an error when the secret is 150 days old.
- **The app's tokens.** After a native sign-in, the app posts its authorization code to `/api/auth/apple/authorization-code`, with the session. The server exchanges the code at Apple as the app's client, checks that the code belongs to the caller's own Apple sign-in, and keeps the refresh token, encrypted, on that sign-in.
- **Account deletion.** After the deletion commits, the server asks Apple to revoke the account's Apple refresh tokens (Apple's TN3194). Each token row records the client that issued it (`apple_token_client`: `web` for the Services ID, `app` for the bundle ID), and the revoke goes to that client only. A row from before this column has none, and neither has a token that Better Auth writes outside the web callback (such as `/link-social` with an ID token). Such a token goes to both clients, and it counts as revoked only when one answers 200 and no request times out, fails on the network, or gets a 5xx, 408 or 429 answer. Apple can answer 200 for a token that the client does not own (RFC 7009), so a 200 alone proves nothing. Settings and the operator command `agentsplit-delete-account` use the same code. A failed revoke is logged and does not undo the deletion. When Apple does not confirm, or the server never got a token (the app's code exchange failed), the person is told to stop Sign in with Apple in their Apple Account settings.
- **Notifications.** Apple posts signed notifications to `<BASE_URL>/api/auth/apple/notifications`. The server checks the signature with Apple's keys, the issuer and the audience (the bundle ID, or the Services ID for a person who signed in on the web only). It keeps Apple's keys for 30 seconds, here and for sign-ins, so a new key of Apple works after 30 seconds at the latest (`src/server/auth/apple-fetch.ts`). A notification has no expiry, so the server refuses one issued more than 48 hours ago, and an event removes only a sign-in made before the event's time. Revoked consent and a deleted Apple Account remove the Apple sign-in. If the account has no other sign-in left, its sessions end too. The email events change nothing: AgentSplit sends no mail.
- **Missing email.** A token without an email never makes an account, and the server never invents an address. A returning person whose token has no email is refused too, because Better Auth asks for the email before it looks up the sign-in. Apple puts the email in each ID token once the person has shared it.

## Linking

`src/server/auth/linking.ts` holds these rules.

- Without Apple, linking is off, as before Apple: a second identity with the email of an existing account is refused, and Settings offers nothing to link.
- With Apple, at sign-in, a provider email that the provider marks verified, and that equals the email of an existing verified account, links to that account. An Apple relay address matches no existing account, so it makes a new one.
- No provider is trusted by name. An unverified provider email never links, so it cannot take over an account. It never makes a new account either, so it cannot hold an address before its owner signs in.
- Only the Better Auth routes that AgentSplit uses are reachable (`ALLOWED_AUTH_PATHS` in `src/server/auth/auth.ts`). Unused built-in and plugin routes, including token and unlink endpoints, answer 404. Authenticated auth writes share the account write budget, and auth request bodies are capped at 16 KiB.
- On `/settings`, under Sign-in methods, a signed-in person can link the other provider, also with another email (Better Auth `/link-social`, which needs the session).
- A link never changes the account's name or email. Invitations check that email.

## Sessions

- A session lasts 7 days and is refreshed once a day. The cookie is `__Secure-better-auth.session_token` on HTTPS, signed with `BETTER_AUTH_SECRET`.
- The RPC, export and receipt routes check the signed cookie and read the session in one query (`auth/session.ts`). Better Auth refreshes the session through `/api/auth/get-session`, which the web app calls on a signed-in load, at most once an hour in each browser. A browser without storage calls it on every signed-in load.
- An RPC `POST` or a receipt upload from another origin, or without an `Origin` header, gets 403 (`auth/origin.ts`). The session cookie alone never authorizes a write.
- Sign-out deletes the session row.

## Owner bootstrap

`AUTH_BOOTSTRAP_EMAIL` names the verified Google email that may claim the groups created before accounts existed (`legacy_group_claims`). When that person signs in, the server makes them admin of those groups, once. The `auth_bootstrap` row stops a second run, also after memberships are removed later. A bootstrap failure is logged and does not block sign-in.

Production ran the bootstrap in the old app. The import copied the `auth_bootstrap` row and the API keys that the old bootstrap made from `MCP_ACCESS_GRANTS`, so v2 does not run it again. v2 does not read `MCP_ACCESS_GRANTS` or `AUTH_BOOTSTRAP_LEGACY_USER_ID`.

## Groups and invitations

- The creator of a group becomes its admin and a participant with their account name.
- An admin invites a person by email for an existing participant. The link is single-use, expires after 7 days, and is stored as a hash. Only a session of the account with that verified email can accept it. Another signed-in account sees only that the invitation does not work. One switch in `src/server/groups.ts` (`OPEN_INVITATION_FOR_ANOTHER_EMAIL`) can show it the invited address instead; it stays off until the owner decides. AgentSplit sends no email; the admin sends the link.
- Members read and change expenses and record payments. Admins also edit group settings, invite, revoke invitations, remove members and change roles.
- Each member is bound to one participant per group. Personal balances come from that binding. An admin binds an existing unbound member once, explicitly; names never decide a binding.
- A group URL alone grants no access. The server checks membership on every read and write, for the web app and for agents.

## API keys

- A signed-in user creates and revokes keys on `/settings` (Account). The key starts with `agentsplit_`, has no expiry, and is shown once. The database stores only its hash.
- A key acts as its owner, with the owner's current memberships and roles. Removing a membership affects every key at once.
- A key cannot create another key and cannot open a browser session.
- A key allows 120 requests in 60 seconds. Over it, MCP, receipt downloads and exports answer 429 with `Retry-After`. MCP also applies a per-user limit (MCP.md).
- A user can revoke only their own keys. A revoked key gets 401 at once.
- An account can have at most 10 keys, a fair-use limit. Revoke one to create another.

## OAuth for agents

Better Auth's OAuth provider issues tokens for the MCP endpoint (`/mcp`, with `/api/mcp` kept for backwards compatibility). The issuer is `<BASE_URL>/api/auth`.

- **Discovery.** `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) give the protected-resource metadata for `/mcp`, and `/.well-known/oauth-protected-resource/api/mcp` gives it for `/api/mcp`, each with `scopes_supported` `agentsplit:read agentsplit:write offline_access`. Better Auth serves the authorization-server metadata.
- **Client registration.** A client registers through its Client ID Metadata Document (CIMD), as Claude Code and ChatGPT do. The server fetches the document only from public addresses, refuses redirects, and limits it to 5 KiB and 5 seconds (Better Auth's own limits). Older clients can use dynamic client registration, without an account, at most 20 times per IP address per hour. Registration alone grants no access.
- **Authorization.** Authorization code with PKCE and refresh tokens. The consent page (`/settings/connections/consent`) shows the client and the scopes. Clearing **Allow changes** grants `agentsplit:read` only.
- **Tokens.** Access tokens are signed JWTs that live 300 seconds. With `offline_access`, the client gets a refresh token that lives 30 days and rotates. The database stores every token as `base64url(sha256(token))`. A token can be bound to a DPoP key; a DPoP proof works once and must match the request URL.
- **Connections.** Each authorization creates one connection, and each access token names it. Every request checks that the connection, the account, the client and the consent are still live. Every write checks the connection again inside its transaction. `auth/oauth-connections.ts` owns these rules.
- **Revocation.** `/settings/connections` lists the connected apps. Revoking one marks its connections revoked and deletes its access tokens, refresh tokens and consent. Old access tokens and racing refreshes then fail, and the client must connect again. API keys are not affected.

## Tokens issued before the cutover

The import copied users, Google accounts, sessions, hashed API keys, OAuth clients, consents, refresh tokens, connections and the `jwks` signing keys. The `jwks` keys are encrypted with `BETTER_AUTH_SECRET`, and v2 uses the same production secret. So session cookies, API keys and OAuth tokens issued before the cutover keep working, and agents did not need to connect again.

If `BETTER_AUTH_SECRET` changes, every session cookie and every issued token stops working, and the signing keys must be generated again.

## Stored provider tokens

`src/server/auth/stored-tokens.ts` holds these rules. The app reads one provider token only: an Apple refresh token, which deletion revokes. So the `account` table keeps the refresh token, encrypted with XChaCha20-Poly1305 under a key from `BETTER_AUTH_SECRET` (Better Auth's `encryptOAuthTokens`), and no access or ID token. A database hook clears those on every write.

Rows from before this rule hold plain tokens. A sign-in reads none of them, so they never fail a sign-in. The operator command `agentsplit-protect-oauth-tokens` encrypts their refresh tokens and clears their other tokens, once, after a backup (DEPLOYMENT.md). A second run changes nothing.

If `BETTER_AUTH_SECRET` changes, the stored refresh tokens no longer decrypt: deletion then cannot revoke them and tells the person to stop the sign-in themselves. `BETTER_AUTH_SECRETS` (Better Auth's key rotation) is refused at start, because the app's own token code uses `BETTER_AUTH_SECRET`.

## Limits

Google and Apple sign-in prove control of a Google account or an Apple Account, not a legal identity. The operator has administrative access to the database and the receipts (PRIVACY.md).
