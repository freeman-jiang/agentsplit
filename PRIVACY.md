# AgentSplit privacy profile

AgentSplit v2 runs a Bun server and PostgreSQL on the operator's own NixOS host, and keeps receipt images in Cloudflare R2. Google and Apple are used only for account sign-in: Google with `openid`, `email` and `profile`, Apple with `name` and `email`. Neither receives expense data through this integration.

The public pages `/privacy` and `/terms` are the short version for people. Keep them consistent with this file.

## Contact

The contact address is `freeman@agentsplit.net`.

## Processors

| Service | What it does with the data |
| --- | --- |
| Google Cloud | Runs the host and its database. |
| Cloudflare | Carries every request (Tunnel, TLS at its edge), stores the receipt images (R2), and forwards mail to `freeman@agentsplit.net`. |
| Google sign-in | Authenticates people with `openid`, `email` and `profile`. |
| Sign in with Apple | Authenticates people with `name` and `email`. AgentSplit asks it to revoke the sign-in when the account is deleted. |

Google Cloud and Cloudflare protect this data under their data processing terms.

## What is stored

| Data | Contents |
| --- | --- |
| Accounts | Name, email, verified-email status and profile image from Google; name and email from Apple, where the email can be a private relay address and the name can be missing; the Google and Apple account links, each with the provider's ID for the person; for Apple, a refresh token encrypted with `BETTER_AUTH_SECRET`, which deletion uses to revoke the sign-in; a Google refresh token only where an earlier Google sign-in left one, encrypted the same way and never used; no access or ID tokens; sessions, each with the IP address (for IPv6, its network prefix) and user agent of the request that started it, when available. |
| Groups | Name, slug, currency, participants, memberships with roles and participant bindings, and invitations (participant name, email, hashed token, expiry). |
| Expenses | Title, vendor, notes, amounts, payers, splits, category, dates, recurrence, and the receipt references. |
| Receipts | The JPEG, PNG, and PDF files that people and agents attach, with each file's size and the account that uploaded it. |
| Receipt deletions | For each receipt deleted for good: which receipt, the account that deleted it, and when. |
| Group deletions | For each deleted group: which group, the account that deleted it, and when. |
| Activity history | One immutable snapshot per expense revision, group changes, and the authenticated actor of each change: account, name, source (web or agent) and agent key or connection ID. |
| Agent connections | Hashed API keys; OAuth clients, consents, connections and hashed tokens; the JWT signing keys, encrypted with `BETTER_AUTH_SECRET`. |
| Rate-limit counters | Per account: the MCP request budget and the write budget. Per IP address (for IPv6, its network prefix) and route: Better Auth's counters for sign-in and client registration. |

## Where

- PostgreSQL 18 on the NixOS host holds everything except the receipt images. The host keeps hourly dumps for 3 days.
- Cloudflare R2 holds the receipt images, in the private bucket `agentsplit-receipts`.
- Every request reaches the host through Cloudflare (a Cloudflare Tunnel). Cloudflare ends TLS at its edge, so requests and responses pass through Cloudflare in transit. The edge caches only the static files of the app, and Cloudflare adds no scripts to the pages.
- The final database dumps and receipt objects of the previous hosting (2026-11-05 to 2026-11-08) are kept with the backups.
- The nightly backup copies a database dump and every receipt object to a machine outside the cloud provider, where restic backs it up (DEPLOYMENT.md).

## Who can see what

- Every group read and write requires active membership. The server checks it for the web app and for agents. A share URL alone grants no access.
- Members can see the group's ledger, receipts, activity history, and the other members' names and email addresses. Admins also see pending invitations and manage membership.
- An ungrouped expense is private to its original participants. Only they can see the expense, its receipts, its history and its repayments. It does not appear in the group list.
- Invitations are bound to an email that the sign-in provider verified, expire after 7 days, are single-use, and can be revoked. AgentSplit sends no email: admins copy invitation links and send them themselves.
- API keys are hashed, owned by users, and act with the owner's live memberships and roles. Keys cannot open browser sessions or create more keys.
- An OAuth connection gets only the scopes that the user allowed: `agentsplit:read` reads, `agentsplit:write` changes. The user can revoke a connection on `/settings/connections`.
- Web and agent writes record the authenticated actor, independent of the payer and of who the balance view is for.

## Receipts

- The bucket is private: R2 has no public access. The old unauthenticated upload-signing endpoint (`/api/s3-upload`) answers 410.
- Receipts are served only through the authenticated `/api/receipts`. It checks membership before it reads storage, on every request. It accepts a browser session, an API key or an OAuth token. Where storage is Cloudflare R2, it then redirects to a storage link for that one image, which works for 5 minutes.
- Browsers upload through the authenticated app, from the app's own origin only.
- Agents upload through a single-use target URL on the app that expires after 300 seconds. The server checks the real image format and size before it attaches the image. No URL can write over a stored receipt.
- Storage credentials never reach the browser or the agent.
- Photos shrink in the browser before upload: at most 2000 pixels on the long side, as JPEG. Small images upload as they are.
- Each account has 500 MB of receipt storage, a fair-use limit. A receipt counts against the account that uploaded it until it is deleted for good. Settings, under Storage and limits, shows the use and lists the account's receipts.
- Members can download every receipt of a group as one ZIP file from the group's Export menu.

## Retention

- No expense is ever hard-deleted. A deleted expense leaves current views and balances, but its revisions and receipt references stay in the history.
- A receipt can be deleted for good by the account that uploaded it or by an admin of its group, in Settings or with the agent tool `delete_receipts`. The image is removed from storage at once; if storage fails, the hourly job removes it within an hour. Each current expense that shows it gets a new revision without it. The history keeps the receipt pointer, and every view of it shows "Receipt deleted by <name> on <date>" instead of the image. Downloads of it answer 410.
- Backups made before a receipt deletion still hold the image until they expire (below).
- The last remaining member of a named group can delete it on the web, and deleting an account also deletes any named group where that person was the last remaining active member. Deleting a group removes it from the app for good, frees its URL slug, revokes any pending invitations, and permanently deletes its receipt images from storage (retried by the hourly job if storage fails). The group's expenses and activity history stay in the database and backups.
- The activity history is append-only. Database triggers reject updates and deletes of it. They protect against ordinary application changes, not against a privileged database administrator or the loss of the host.
- Leaving or removing a member keeps their bookkeeping identity and history.
- A revoked API key is deleted. A revoked OAuth connection keeps a revoked marker; its tokens and consent are deleted.
- Unattached agent uploads are deleted after 25 hours.
- Account data is kept until the account is deleted.
- A person deletes their account on the Account page, under Delete account. A person who cannot sign in writes to `freeman@agentsplit.net` from the account's address, and the operator deletes the account within 30 days (DEPLOYMENT.md, Account deletion). Deletion refuses while the person is the only admin of a group with other members. The account keeps its row with the name "Deleted person"; its email, image, Google and Apple links, the encrypted Apple token, sessions, API keys, OAuth tokens and consents are removed, its OAuth connections keep a revoked marker, and its memberships end. After the deletion, AgentSplit asks Apple to revoke the Apple token. If Apple does not confirm, or the server never got a token, the person is told how to stop Sign in with Apple in their Apple Account settings. Expenses, payers, shares, receipts and the history stay, so the other members' balances do not change, and balances show the person as "Deleted person". The saved revision snapshots and activity rows keep the name that they recorded, so other members can still see the original name in some activity records and exports. To remove receipt images you uploaded, delete them under Storage and limits on the web Account page before you delete your account. A later sign-in with the same Google or Apple account creates a new, empty account.
- Invitations keep the name and email address supplied by the inviter. Group admins can see these details on pending invitations. Ungrouped expenses keep participant email addresses. A saved response to another member’s request can still include these details.
- People see and export their data with each group's CSV, JSON and receipt ZIP downloads, or ask the operator for a copy.
- Local backups are kept for 60 days. restic keeps hourly, daily, weekly and 3 monthly snapshots of them, so deleted data can stay in an encrypted backup for up to about five months.

## External services and browser

- v2 has no analytics, no exchange-rate lookups and no AI receipt or category features. Money stays in its own currency, with no conversion API. Better Auth telemetry is off.
- The CSP allows scripts, styles, connections and images only from the instance, plus `data:` and `blob:` images. Google and Apple sign-in use navigation to the provider; Apple returns with a form POST from its own origin.
- A session cookie keeps people signed in. Local browser storage holds display preferences.
- The service worker caches static application assets only, never private pages, API responses or receipts.
- Building the image needs access to package and image registries. This document describes the source and the configuration. It is not a packet-capture audit of every dependency.

## Limits

Connected agent providers process the data that a user authorizes them to read. A member's agent reads what that member can read in a group, including the other members' names and email addresses. Keep API keys in private client configuration, never in prompts or group notes. The operator, Google Cloud, Cloudflare, Google sign-in, Sign in with Apple and agent providers each have their own administrative access and privacy rules. See [AUTH.md](AUTH.md) for the account flow.
