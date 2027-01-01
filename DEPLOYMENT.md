# Deploying AgentSplit

AgentSplit runs at https://agentsplit.net on its own NixOS host: a small shared-core VM on GCE, behind a Cloudflare Tunnel, with the receipts in Cloudflare R2. `deploy-host` deploys it, and the operator's build host pulls its backups.

## Production data preservation

AgentSplit holds real household data. Never reset, truncate, reseed, destructively migrate or delete production records as part of development, deployment or testing. Ask the owner before every production write, deploy, or merge into `main`. Take a verified backup before each production step. Production checks write only in a dedicated test group, never in a real group.

Automated tests use disposable local databases and synthetic accounts. They never sign in with a real Google account.

## The host

The host is a small shared-core GCE VM (x86_64, 2 shared vCPUs at about a quarter of a core sustained, 1 GB of memory, a 30 GB standard persistent disk) that runs NixOS from this flake. The VM runs only AgentSplit, so a compromised or overloaded AgentSplit touches no other app. The same flake builds the host for EC2 (`agentsplit-ec2`, a small Graviton instance) and installs on any cloud VM, so a move to another provider is a reinstall and a restore (below).

A separate, private infrastructure repository creates the VM, its network, its tailnet access, the tunnel and the R2 bucket. This repository holds everything that runs on the host.

### What runs on the host

The host has no open inbound port. Cloudflare Tunnel brings the public traffic in, and Tailscale SSH is the only admin path. In the commands in this file, `<app host>` is the host's tailnet name.

| Unit | What it does |
| --- | --- |
| `agentsplit.service` | The server (`nix/package.nix`) on `127.0.0.1:3000`. It applies new migrations at start and runs the hourly job in-process at minute 7. A dynamic user `agentsplit`, a read-only file system, no capabilities, a pool of 5 database connections, 320 MB at most, 1.5 CPUs, 128 tasks. It restarts 5 seconds after every exit, without a limit. |
| `agentsplit-watchdog.service`, `agentsplit-tunnel-watchdog.service` | Restart the server or the connector when it runs but does not answer: `/api/health`, or `/ready` on the connector's metrics port, 3 times in a row. A unit has 90 seconds after its start. |
| `postgresql.service` | PostgreSQL 18 from nixpkgs, on the Unix socket `/run/postgresql` only. The role `agentsplit` owns the database `agentsplit` and signs in by peer authentication. Tuned for 1 GB: 64 MB of shared buffers, 16 connections, no parallel queries; 256 MB at most. |
| `agentsplit-db-dump.timer` | A `pg_dump` at minute 37 of each hour into `/var/backup/agentsplit/`, checked with `pg_restore --list`, kept 3 days. `latest.dump` links to the newest one. |
| `agentsplit-tunnel.service` | `cloudflared` for a remotely managed tunnel. Cloudflare holds the tunnel's routes. 128 MB at most. |
| `tailscaled.service` | Tailscale with Tailscale SSH. The tailnet policy decides who reaches the host. |
| `agentsplit-tailscale-join.service` | On GCE: the first join to the tailnet, with the auth key from the instance metadata ("First install"). It stops once the node is logged in. |

The host does not update itself. An evaluation of the flake needs about 600 MB, which 1 GB cannot spare, so the dev box builds every change ("Weekly update").

The files: `nix/package.nix` (the build), `nix/module.nix` (`services.agentsplit`), `nix/host/default.nix` (the host), `nix/host/gce.nix` (the GCE hardware, the first join and the image), `nix/host/ec2.nix` (the EC2 hardware), `nix/host/disk.nix` (the disk layout for nixos-anywhere installs), `nix/vm-test.nix` (the VM test) and `nix/deploy-host.sh` (the deploy command). `flake.nix` puts the host and one hardware profile together (`mkHost`): `nixosConfigurations.agentsplit` is the GCE host, and `nixosConfigurations.agentsplit-ec2` is the EC2 host.

### Memory budget

The VM has 1 GB, of which the kernel leaves about 940 MB. The VM test (`nix/vm-test.nix`) boots the host's modules in a VM of 1 GB and prints the use after the migrations, a dump and a restore.

| Part | Measured (VM test) | Limit |
| --- | --- | --- |
| `agentsplit.service` | 90 MiB, 134 MiB at its peak | 320 MB at most, 32 MB of swap |
| `postgresql.service` (with its page cache) | 115 MiB | 192 MB before reclaim, 256 MB at most |
| `systemd-journald.service` | 11 MiB | 16 MB kept from reclaim |
| `tailscaled.service` | 36 MiB (logged out) | 48 MB kept from reclaim |
| `agentsplit-tunnel.service` | not in the test (about 30 MB) | 128 MB at most |
| The whole VM | 307 MiB used, 631 MiB available of 939 MiB | |

The server has no soft limit (`MemoryHigh`). On 2026-11-24 a leak held it between its soft and its hard limit: the kernel took the pages of its own code, the server read them from the disk again and again, and it did not answer for 19 minutes. At the hard limit the kernel stops it, and systemd starts it again. `nix/vm-test.nix` proves that a leak, a frozen server, a crash loop, a clean exit and a killed or stopped database heal without a person. A `MemoryMin` works only up to the `MemoryMin` of its slice, so `system.slice` has one too.

The limits of the server, PostgreSQL and the connector add up to 704 MB, so the system, Tailscale, the page cache and a deploy keep at least 230 MB when all three are at their limits. zram adds compressed swap of up to half the memory for idle pages.

When memory runs out, the kernel stops processes in this order: a deploy's `nix-daemon` (`OOMScoreAdjust` 800), a dump (600), the server (500), the connector (300); then PostgreSQL (-500), `tailscaled` and `systemd-journald` (-900) last. systemd restarts the server and the connector. The server's pool of 5 connections, the dump, an admin session and PostgreSQL's 3 superuser slots fit in `max_connections` = 16; `nix/module.nix` refuses a pool that does not fit. Do not set `DATABASE_POOL_SIZE` in `agentsplit.env`: the module sets it.

### Secrets on the host

The secrets are root-only files in `/etc/agentsplit/`. They are never in the Nix store, in the image or in Git. systemd reads each file as root before it starts the service.

| File | Holds | Read by |
| --- | --- | --- |
| `agentsplit.env` | The server's settings ("Environment variables" below) | `agentsplit.service` |
| `cloudflared.env` | `TUNNEL_TOKEN=<the tunnel token>` | `agentsplit-tunnel.service` |
| `root-password-hash` | Optional. A `mkpasswd` hash for the provider's serial console, the way in when Tailscale fails | the root account |
| `tailscale-auth-key` | Only for a nixos-anywhere install (not GCE). A one-time auth key | `tailscaled-autoconnect.service`, only when the node is not logged in |

On GCE, the first join takes its auth key from the instance metadata, not from a file ("First install").

The source of each file is a sops file in the infrastructure repository, which the dev box decrypts. The copy goes over Tailscale SSH, through stdin. It takes the place of the old file only when it arrived whole, so a failed `sops` or a lost connection leaves the settings as they are:

| File on the host | Source in the infrastructure repository |
| --- | --- |
| `agentsplit.env` | `<app env file>` |
| `cloudflared.env` | `<tunnel env file>` |
| `root-password-hash` | the key `root_password_hash` in `<host secrets file>` |

```sh
# copy_secret <name on the host> <arguments of sops -d>
copy_secret() (
  file=$1 && shift && text=$(sops -d "$@") && [ -n "$text" ] || exit 1
  sum=$(printf '%s\n' "$text" | sha256sum | cut -d ' ' -f 1)
  printf '%s\n' "$text" | ssh root@<app host> "mkdir -p /etc/agentsplit && cd /etc/agentsplit &&
    install -m 0400 /dev/stdin $file.new && echo '$sum  $file.new' | sha256sum --check --quiet && mv $file.new $file"
)
copy_secret agentsplit.env <app env file> &&
  copy_secret cloudflared.env <tunnel env file> &&
  copy_secret root-password-hash --extract '["root_password_hash"]' <host secrets file> &&
  ssh root@<app host> systemctl restart agentsplit agentsplit-tunnel
ssh root@<app host> 'for i in $(seq 30); do curl -fsS -o /dev/null http://127.0.0.1:3000/api/health && exit 0; sleep 1; done; exit 1' &&
  sh nix/check-egress.sh root@<app host>
```

We chose a copied file over sops-nix. sops-nix needs a decryption key on the host, a recipient for each host in the infrastructure repository, and a new flake input. A copied file needs none of these, works on every provider, and has the same exposure on the host: a root-only file on its disk. To change a secret, change it in the infrastructure repository, copy the file again, and restart the service.

### Network, DNS and time on GCE

The infrastructure repository gives the VM its own VPC with no ingress rule. The VM has an internal IPv4 address and an external IPv6 address, so its egress is IPv6 only. cloudflared's edge, Tailscale, R2, Google sign-in and `cache.nixos.org` answer over IPv6, and `nix/host/gce.nix` sets cloudflared to IPv6. Sign in with Apple answers only over IPv4, so the host reaches it through a relay ("Sign in with Apple from an IPv6-only host"). `nix/check-egress.sh root@<app host>` checks from the host each outbound dependency that its settings turn on, and fails when one does not answer. `deploy-host` runs it before the new system becomes the boot default. Run it also after each change to the settings. Add each new outbound dependency to it. The host never fetches from GitHub, which has no IPv6 address: `deploy-host` copies the system from the dev box. The dev box has no IPv6 address, so Tailscale connects the two through a DERP relay. Egress is open only on TCP 443, TCP and UDP 7844 (cloudflared), UDP 3478 and UDP 41641 (Tailscale), with the same rules for IPv4 and IPv6. The GCE metadata server, `169.254.169.254`, is the DNS resolver that DHCP gives and the time server (`nix/host/gce.nix`); the VPC firewall does not filter traffic to it. The host keeps that resolver (`--accept-dns=false`): the firewall allows no DNS to the internet, so a resolver from the tailnet would break name lookups. The VM's service account has no roles: the host reads only its own metadata, which needs none. The instance metadata sets `serial-port-enable=TRUE` and `block-project-ssh-keys=TRUE`; the host runs no sshd and no guest agent, so no SSH key in the metadata opens a way in.

### Sign in with Apple from an IPv6-only host

Sign in with Apple (`appleid.apple.com`) has IPv4 addresses only. A host without IPv4 egress cannot connect to it, and Better Auth's calls to Apple have no time limit of their own: each Apple sign-in hung for about two minutes and then failed. So the server gives each call to Apple's three server endpoints (`/auth/keys`, `/auth/token` and `/auth/revoke`) 10 seconds (`src/server/auth/apple-fetch.ts`), with or without a relay.

With `APPLE_PROXY_URL` and `APPLE_PROXY_SECRET` set, the server sends those three calls to the relay instead, with the secret in the `x-apple-relay-secret` header. The relay must:

- refuse a request without the secret (403), and never send it on to Apple;
- send exactly `GET /auth/keys`, `POST /auth/token` and `POST /auth/revoke` to `https://appleid.apple.com`, and refuse every other path and method;
- leave the secret header out of the request that it sends to Apple;
- follow no redirect, and answer within the server's 10 seconds.

The production relay is a Cloudflare Worker on a custom domain of the app's zone, which the infrastructure repository manages with the secret. The browser's own steps, such as the authorize page, go to Apple directly and need no relay. Without the two settings, the server calls Apple directly. `nix/check-egress.sh` asks Apple's keys from the host, through the relay when it is set, and says whether the relay is unreachable or refuses the secret.

### Receipts on R2

The host keeps the receipts in Cloudflare R2: off the VM, with 10 GB free and no charge for data out. Bun's S3 client signs with SigV4 and uses path-style URLs (`src/server/s3.ts`), which both R2 and the Garage of the end-to-end tests (`scripts/e2e.sh`) accept. Only the settings differ:

| Setting | R2 (the host) | Garage (end-to-end tests) |
| --- | --- | --- |
| `S3_UPLOAD_ENDPOINT` | `https://<account ID>.r2.cloudflarestorage.com` | `http://127.0.0.1:<E2E_PORT + 1>` |
| `S3_UPLOAD_REGION` | `auto` | `garage` |
| `S3_UPLOAD_BUCKET` | `agentsplit-receipts` | `agentsplit-receipts` |
| `S3_UPLOAD_KEY`, `S3_UPLOAD_SECRET` | An R2 API token with Object Read and Write on this bucket only | The Garage key |
| `RECEIPT_DOWNLOADS` | `redirect` | `redirect` |

With `redirect`, the app checks access and then sends the reader to a presigned R2 URL that works for 5 minutes, so the receipt bytes do not leave the VM, where data out over 1 GB a month is billed. The bucket needs no public access and no CORS rule: browsers load receipts only through `<img>` and links, which follow the redirect. The group ZIP download still streams through the server, and so does the web preview of a PDF (`&stream=1`, at most 5 MiB): a script reads the file to draw it, and the page's policy lets scripts read only the app's origin. A preview loads when its receipt comes into view, and the page keeps the last 8 open. `scripts/copy-receipts.ts` copies the objects between two buckets with their content types.

## Environment variables

On the host, these settings are in `/etc/agentsplit/agentsplit.env` ("Secrets on the host"). Never commit, print or paste their values. `agentsplit.env.example` lists them with comments.

| Variable | Purpose |
| --- | --- |
| `BASE_URL` | The public origin. OAuth issuers, cookies and upload targets use it. |
| `BETTER_AUTH_SECRET` | Signs session cookies, decrypts the imported signing keys and encrypts the stored provider refresh tokens. It must stay the production value (AUTH.md). `BETTER_AUTH_SECRETS` is refused. It must have at least 32 characters, or the server does not start. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The Google sign-in client. |
| `GOOGLE_IOS_CLIENT_ID` | Optional. The iPhone app's Google client (AUTH.md). Unset, the iPhone app cannot sign in. |
| `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_SERVICES_ID`, `APPLE_APP_BUNDLE_ID` | Optional. Sign in with Apple (AUTH.md): the team, the Sign in with Apple key and its PEM text (a secret; write each line break as `\n`, and put the value in double quotes: systemd drops the backslash of an unquoted `\n`, and the start refuses a key that does not parse), the web client's Services ID and the iPhone app's bundle ID. Set all five or none: one without the others stops the start. Unset, the app has no Apple sign-in. |
| `APPLE_PROXY_URL`, `APPLE_PROXY_SECRET` | Optional. The https origin of a relay to Apple's server endpoints (a DNS name, an optional port and nothing else), and its secret (at least 32 printable ASCII characters, without spaces), for a host that cannot reach Apple ("Sign in with Apple from an IPv6-only host"). Set both or neither, and only with the Apple settings, or the start stops. Unset, the server calls Apple directly. |
| `S3_UPLOAD_ENDPOINT`, `S3_UPLOAD_REGION`, `S3_UPLOAD_BUCKET` | The receipt bucket ("Receipts on R2"). |
| `S3_UPLOAD_KEY`, `S3_UPLOAD_SECRET` | The bucket's access key and secret. |
| `AUTH_BOOTSTRAP_EMAIL` | Optional. The owner email for the one-time bootstrap (AUTH.md). |
| `REVIEWER_LOGIN_EMAIL`, `REVIEWER_LOGIN_PASSWORD_HASH` | Optional. Off-by-default directory review sign-in ("Directory review sign-in" below). Unset, partially set, or malformed, both `/reviewer-sign-in` and `/api/auth/reviewer-sign-in` answer 404. |
| `AGENTSPLIT_MAINTENANCE` | Optional. The maintenance switch (below): `1`, `true`, `yes` or `on` turns it on. Empty in normal operation. |
| `RECEIPT_DOWNLOADS` | Optional. `stream` (the default when empty) sends each receipt image through the app. `redirect` checks access the same way, then answers 307 to a presigned GET URL on storage that works for 5 minutes, so the image does not pass through the server. The page then allows images from the origin of `S3_UPLOAD_ENDPOINT`. The web preview of a PDF streams in both modes. The host sets `redirect`. |
| `OPENAI_APPS_CHALLENGE` | Optional. Plain-text verification token served at `/.well-known/openai-apps-challenge` for OpenAI Plugins Directory domain verification. Unset, that path answers 404. |

Do not set `DATABASE_URL`, `DATABASE_POOL_SIZE`, `HOST` or `PORT` in `agentsplit.env`: `nix/module.nix` sets them, and the file would override them. The package sets `CLIENT_DIR` and `MIGRATIONS_DIR`. `PERF_INSTRUMENTATION` is optional: `1`, `true`, `yes` or `on` adds the `x-perf-db-queries` and `server-timing` headers to every response (P-PWA-49); leave it empty in production. Outside the module, `DATABASE_POOL_SIZE` defaults to 10 and `HOST` to `0.0.0.0`. The server reads and checks every setting once at start (`src/server/core/config.ts`). A missing or malformed setting stops the start with its name, as does a `CLIENT_DIR` without a client build. At start the server also writes `BASE_URL`'s origin into the SPA page's `og:image`, `og:url` and `twitter:image`, which link previews need as absolute URLs.

## Optional decoy responses

The default is off. To enable them, set `AGENTSPLIT_DECOYS=1`, `DECOY_LISTEN_IP` and `DECOY_READER_IP` in the optional root-owned file `/etc/agentsplit/decoys.env`. Restart the app. Use two distinct IPv4 addresses on an authenticated private overlay in 100.64.0.0/10. Limit access to TCP port 18443 to the reader. Do not proxy it. Only a direct connection from the reader can get `/v1/summary`. The response contains a log generation, lifetime counts and the last marker's sequence, time and path. No raw events leave through this route.

The app answers GET and HEAD on `/.env`, `/.git/config` and `/.aws/credentials` with fixed examples. It never opens a requested file. It returns 404 after 30 responses per process per UTC minute (a restart resets the count), for other methods or if the write fails. It keeps at most 64 writes in flight. A write that takes over two seconds can finish after the 404. Check the service journal for log failures. Maintenance takes precedence. Other routes never wait on the log.

The service stores up to 10,000 events in `decoy.sqlite` under its private systemd state directory. It removes events aged seven days on open, write and summary reads. Each event records the time, path, unverified source address (the connecting IP header or socket peer), filtered user agent, request flags and marker match. Treat all source data as untrusted. The app compares the example only on these three routes, in a Bearer header or X-API-Key. Anyone can copy the public example. A match does not prove access to an account or use at another service. The app takes no action on a match.

To disable the feature, set `AGENTSPLIT_DECOYS=0` and restart the app. This stops the listener and restores normal routing. The previous release ignores the separate settings file. The log has no dependency on the application database.

## Deploy

1. Get the owner's approval for the deploy.
2. Take a verified backup ("Backups" below).
3. If the deploy adds migrations, rehearse them on the backup: restore its dump into a throwaway PostgreSQL 18 database on the dev box, run `DATABASE_URL=<throwaway database> bun db/migrate.ts`, check that it ends with `Migrations applied`, and drop the database. This is the only use of a production backup outside a restore. Restore and migrate as a role that is not a superuser, connected as that role: `createuser rehearse`, `createdb --owner=rehearse <throwaway database>`, then `pg_restore --username=rehearse --no-owner --no-acl --exit-on-error --dbname=<throwaway database> agentsplit.dump` ("Dumps are untrusted", below).
4. Merge the change into `main` and push it.
5. In a clean checkout of `main` on the dev box, run `direnv exec . deploy-host root@<app host>`. The command has no default host: give it as the argument, or set `AGENTSPLIT_DEPLOY_TARGET`.

`deploy-host` refuses a tree with uncommitted changes and a commit that is not on GitHub: the host records the deployed commit, and the weekly update rebuilds it. It builds the host on the dev box with `nixpkgs-host` at the head of `nixos-26.11`, copies it over Tailscale SSH, and activates it without making it the boot default. The host fetches what it can from the NixOS binary cache. When `agentsplit.service` runs and `/api/health` answers, it makes the new system the boot default. If the health check fails, a reboot or this command returns to the previous system:

```sh
ssh root@<app host> /nix/var/nix/profiles/system/bin/switch-to-configuration switch
```

To go back after a completed deploy, use `nix-env --profile /nix/var/nix/profiles/system --rollback`, then the same command. A rollback does not undo migrations.

The GCE host is x86_64 and the dev box is aarch64. Nix builds the host under emulation (`boot.binfmt.emulatedSystems` in the dev box's configuration), and most paths come from the binary cache; the app's build is the slow part. Without emulation, `deploy-host` stops at once with the message `this machine cannot build x86_64-linux`. A new kernel takes effect only at the next boot, and `deploy-host` says so ("Reboot for a new kernel", below).

At each start, the server applies the new SQL migrations from `MIGRATIONS_DIR` before it takes requests, all of them in one transaction: a deploy that adds several migrations applies all or none, and holds their table locks until the commit. A failed migration stops the start, and so does a migration that waits more than 5 seconds for a lock (`lock_timeout`): stop the query that holds it, then start again. Then the health check (`/api/health`, which runs `SELECT 1`) must pass. `/api/health/liveness` answers without the database.

On SIGTERM, the server stops taking connections, lets running requests and the hourly job finish, and exits within 25 seconds. The hourly job runs at minute 7 of each hour: it creates due recurring expenses, deletes stale receipt uploads, removes from storage the receipts that were deleted for good when that failed at once, and deletes expired DPoP replay rows.

Every limit, the fair-use limits included, is a constant in `src/shared/limits.ts`, with no setting.

Better Auth limits sign-in and client registration per IP address from `X-Forwarded-For`. It uses the address only when the header holds exactly one, as a proxy sends it when it does not trust incoming forwarding headers. With more than one address, Better Auth counts all such requests together, so the limits still hold, for everyone at once.

### Receipt sizes before migration 0012

Migration 0012 adds `receipts.bytes`. The receipts stored before it keep 0, so they count against no quota. The receipts trigger refuses every change to a receipt row, so their sizes are not filled in later.

## Maintenance switch

With `AGENTSPLIT_MAINTENANCE=1`, the server answers 503 with `Retry-After: 300` to every request except the health checks (`/api/health`, `/api/health/readiness` and `/api/health/liveness`): a maintenance page for browsers, a JSON error for other clients. The hourly job pauses. The server still starts, migrates and passes its health check, so nothing writes to the database.

1. Set `AGENTSPLIT_MAINTENANCE=1` in the host's `agentsplit.env` ("Secrets on the host").
2. Run `ssh root@<app host> systemctl restart agentsplit`. The tunnel and the health checks stay up.
3. Do the work.
4. Clear `AGENTSPLIT_MAINTENANCE`, and restart the server again.

The variable is read at start, so each change needs a restart.

## Weekly update

The host's operating system follows `nixos-26.11`, a release branch that gets only backports and security fixes. The dev box updates it once a week:

```sh
direnv exec . deploy-host --update root@<app host>
```

`--update` reads the commit that the host runs (`nixos-version --configuration-revision`), and builds that commit with `nixpkgs-host` at the head of `nixos-26.11`. The app, its Bun (`nix/bun.nix`) and its dependencies come from the deployed commit and its locked `nixpkgs` input, so they stay as deployed, and a commit on `main` that is not deployed does not go live. The update needs no approval, because it changes no app code. It activates the new system and checks the health as a deploy does. It never reboots the host. A new kernel becomes the boot default and waits for a planned reboot ("Reboot for a new kernel", below); the run's log says so. The server, the tunnel and PostgreSQL restart only when their units changed, and after the activation, not stopped before it (`stopIfChanged = false`). If nothing changed, it stops.

A systemd timer on the dev box runs it once a week at a quiet time, in a checkout of this repository, and reports a failure. The checkout's own state does not matter: `--update` builds from Git.

NixOS 26.11 ends its support on 2027-06-30. Before then, move `hostNixpkgs` in `flake.nix` and the `nixpkgs-host` input to the next release, run the VM test, and deploy. The move is a deploy, not a weekly update: a release can remove options, so the deployed commit may not build on the next release. The move to 26.11 removed `services.journald.extraConfig`, so `--update` from a checkout with the move fails on an older deployed commit until the move is deployed.

A release with a new glibc changes the collation version of PostgreSQL's `en_US.UTF-8`, and `createdb` then fails with "collation version mismatch". Right after the deploy, run `REINDEX DATABASE agentsplit`, then `ALTER DATABASE <name> REFRESH COLLATION VERSION` for `agentsplit`, `postgres` and `template1`, as `postgres` on the host. A rollback to the older release needs the same refresh again.

## Reboot for a new kernel

Neither a deploy nor the weekly update reboots the host. A new kernel waits as the boot default until a planned reboot. A reboot is a production step, so ask the owner first, and choose a quiet hour. The reboot on 2026-12-23 took the site down for 46 seconds.

1. Take a verified backup ("Backups", below).
2. List the systems and their kernels:

   ```sh
   ssh root@<app host> 'for s in /nix/var/nix/profiles/system-*-link; do echo "$s $(readlink -f "$s/kernel")"; done'
   ```

   Note the newest system with the running kernel (`uname -r`). It is the way back. If its app is older, check that the migrations since then do not break that app.
3. Check that no request is in progress. This command prints 0:

   ```sh
   ssh root@<app host> 'journalctl -u agentsplit --since "-45 sec" -o cat | grep -c http.url'
   ```

4. Run `ssh root@<app host> systemctl reboot`.
5. When `/api/health` answers, check that `uname -r` shows the new kernel and that `systemctl is-system-running` prints `running`. Then run `sh nix/check-egress.sh root@<app host>`.
6. If the host is not healthy on the new kernel, run `<way back>/bin/switch-to-configuration boot` on the host and reboot it. Then run `/nix/var/nix/profiles/system/bin/switch-to-configuration test`. The current app now runs on the old kernel.
7. If the host does not answer after 10 minutes, open the provider's serial console. Its boot menu lists the earlier systems.

## Backups

The host dumps the database every hour into `/var/backup/agentsplit/` and keeps 3 days. The user `agentsplit-backup` can read the dumps and nothing else: it has no database role. It pulls the newest dump this way:

```sh
ssh agentsplit-backup@<app host> agentsplit-latest-dump > agentsplit.dump
```

`agentsplit-latest-dump` fails when the newest dump is older than 150 minutes, so a stopped timer fails the pull.

A nightly job on the dev box, from the infrastructure repository, makes the backup. It pulls the newest dump from the host as `agentsplit-backup`, reads every receipt object from R2 with its own read-only R2 token, and writes both to `<backup folder>/<UTC date>/`. It checks the dump in the dev box's restore sandbox: a unit with no network, no home folder and no credentials restores it as a role that is not a superuser and checks the ledger. The job keeps 60 days. restic copies the home folder hourly. A failure writes an error to the backup's log, and an alert watches it. A failed unit on the host writes a warning to the same log.

### Dumps are untrusted

The host serves the internet, so treat every dump as hostile. A dump can hold a function that runs during the restore, for example in a `CHECK` constraint. In a restore as a superuser, that function can run commands with `COPY ... TO PROGRAM` as the operating system user of PostgreSQL. The server's own role can plant such a function, so a flaw in the app is enough. Restore a dump only as a role that is not a superuser, connected as that role. Do not connect as `postgres` with `--role`: a crafted dump can `RESET ROLE` back to the superuser. On the dev box, restore a dump only in the restore sandbox or as described in "Deploy", never as a superuser.

### Restore a dump on the host

1. Turn on the maintenance switch on the host.
2. Stop the server: `ssh root@<app host> systemctl stop agentsplit`.
3. Make an empty database: `ssh root@<app host> 'sudo -u postgres dropdb agentsplit && sudo -u postgres createdb --owner=agentsplit agentsplit'`. This deletes the host's data, so do it only with the owner's approval and a verified backup.
4. Restore the dump into it as the server's role, connected as that role, as `agentsplit-delete-account` does ("Dumps are untrusted"):

   ```sh
   ssh root@<app host> 'systemd-run --quiet --wait --pipe --collect --property=DynamicUser=yes --property=User=agentsplit "$(command -v pg_restore)" --no-owner --no-acl --exit-on-error --dbname="postgresql://agentsplit@/agentsplit?host=/run/postgresql"' < <backup folder>/<UTC date>/agentsplit.dump
   ```

5. Compare the counts of `groups`, `expenses`, `activities` and `expense_payers` on the host with the backup's log line.
6. Clear the maintenance switch, and start the server: `ssh root@<app host> systemctl start agentsplit`.
7. Check `/api/health`, the home page, a sign-in, an old receipt, and an MCP write in a dedicated test group.

A dump made before an account deletion still holds that account. Before step 3, if the old database still answers, save the deleted accounts: `ssh root@<app host> 'sudo -u postgres psql -At agentsplit -c "SELECT user_id FROM deleted_accounts"' > deleted.txt`. After step 6, delete each of them again with `agentsplit-delete-account <user ID>` (below). An account that is already deleted in the dump gives "This account is already deleted."; that is correct.

## Account deletion

A person deletes their own account in Settings, under Delete account. A person who cannot sign in writes to `freeman@agentsplit.net`. Both ways run the same code (`deleteAccount` in `src/server/account.ts`). PRIVACY.md says what deletion removes and what stays.

To delete an account on request:

1. Check that the mail comes from the email address of the account. If it does not, ask the person to write from that address or to sign in and use Settings. Do not delete an account on another person's request.
2. Take a backup (Backups, above). Deletion cannot be undone in the app.
3. Delete the account:

   ```sh
   ssh root@<app host> agentsplit-delete-account <email>
   ```

   The command runs as the server's database role, with the server's settings file for `BETTER_AUTH_SECRET` and the `APPLE_*` settings. It prints `Deleted account <user ID>. It left <n> group(s).` and exits 0. It also takes a user ID in place of the email. For an account with Sign in with Apple, it then asks Apple to revoke the sign-in, as Settings does, and prints `Apple revoked the Sign in with Apple tokens.` When Apple does not confirm, it prints why and the text to send to the person, and the deletion stays.
4. If it prints "You are the only admin of “<group>”. Make another member an admin first.", nothing changed. Ask the person to make another member an admin, or to remove the other members. Then run the command again.
5. Reply to the person yourself, within 30 days of the request. AgentSplit sends no mail. Say that backups keep the deleted data for up to 60 days, and encrypted copies of them for up to about five months.

The command exits 1 with "No single account has the email or ID <value>. Nothing changed." when no account, or more than one, matches.

## Directory review sign-in

Directory reviews that cannot use a personal Google or Apple account use a temporary, off-by-default sign-in path locked to one synthetic user (`reviewer-demo-account`) with a seeded `Demo Trip` group. Both `/reviewer-sign-in` and `POST /api/auth/reviewer-sign-in` answer `404` (`Cache-Control: no-store`) unless both `REVIEWER_LOGIN_EMAIL` and `REVIEWER_LOGIN_PASSWORD_HASH` are set and valid.

### Enable for a review

1. Hash a strong random passphrase from stdin (never pass a password as a command-line argument):

   ```sh
   printf '%s' "$REVIEWER_PASSWORD" | bun scripts/hash-reviewer-password.ts
   ```

2. Set `REVIEWER_LOGIN_EMAIL` (using a dedicated synthetic address) and `REVIEWER_LOGIN_PASSWORD_HASH` (the `scrypt$<saltHex>$<hashHex>` output) in the host's `agentsplit.env`, and copy it to `/etc/agentsplit/agentsplit.env` ("Secrets on the host").
3. Seed the synthetic account and `Demo Trip` group idempotently:

   ```sh
   ssh root@<app host> agentsplit-seed-reviewer
   ```

4. Restart the server:

   ```sh
   ssh root@<app host> systemctl restart agentsplit
   ```

### Remove after a review

1. Remove `REVIEWER_LOGIN_EMAIL` and `REVIEWER_LOGIN_PASSWORD_HASH` from the host's `agentsplit.env`, and copy the updated file to `/etc/agentsplit/agentsplit.env` ("Secrets on the host").
2. Delete the synthetic reviewer account, which revokes its sessions and OAuth connections and tombstones its orphaned demo group:

   ```sh
   ssh root@<app host> agentsplit-delete-account <reviewer-email>
   ```

3. Restart the server:

   ```sh
   ssh root@<app host> systemctl restart agentsplit
   ```

4. Verify that both endpoints return `404` with `Cache-Control: no-store`:

   ```sh
   curl -i https://agentsplit.net/reviewer-sign-in
   curl -i -X POST https://agentsplit.net/api/auth/reviewer-sign-in \
     -H 'Content-Type: application/json' \
     -H 'Origin: https://agentsplit.net' \
     -d '{}'
   ```

## Stored OAuth tokens

The server encrypts each provider refresh token that it stores and keeps no access or ID token (AUTH.md, Stored provider tokens). Rows written before that rule hold plain tokens. Run this once on each instance, after the deploy that adds the rule:

1. Get the owner's approval for this run.
2. Take a backup (Backups, above).
3. Run the command:

   ```sh
   ssh root@<app host> agentsplit-protect-oauth-tokens
   ```

   It prints `Encrypted <n> refresh token(s). Cleared the access and ID tokens of <m> row(s).` and exits 0. It runs in one transaction, so a failure changes nothing. A second run prints zeros.
4. If it also prints that some refresh tokens do not decrypt with `BETTER_AUTH_SECRET`, it exits 1. Those rows were encrypted with another secret, and their revocation will fail. Nothing else needs to change.

## First install

On GCE, the VM boots the host directly from an image of this flake, so nothing installs on the 1 GB machine. The image mounts the file systems by the labels `nixos` and `ESP`, as `nix/host/default.nix` does, and grows the root to the size of the boot disk at its first boot.

1. On the dev box, in a clean checkout of a pushed commit, build the image. The dev box needs x86_64 emulation. The build VM runs the dev box's own QEMU (`agentsplit.imageBuildPackages` in `flake.nix`), so the image builds only on aarch64-linux, in about 3 minutes.

   ```sh
   direnv exec . nix build .#packages.x86_64-linux.agentsplit-gce-image
   ```

   The image is `result/agentsplit-gce.raw.tar.gz`: one sparse `disk.raw` of 8 GiB in a gzip tar, the form that `google_compute_image` (`raw_disk`) takes. It holds no secret.
2. The infrastructure repository uploads the file to a temporary GCS bucket, makes a custom image with the guest OS feature `UEFI_COMPATIBLE`, and creates the VM from it: a 30 GB standard persistent boot disk, Shielded VM with Secure Boot off (the GRUB of NixOS is not signed) and vTPM and integrity monitoring on, the network above, and a service account with no roles.
3. The infrastructure repository sets the instance metadata attribute `tailscale-auth-key` to a single-use auth key that is valid for ten minutes. Never put the key in OpenTofu, its state or a file.
4. At boot, `agentsplit-tailscale-join.service` sees that Tailscale needs a login, and reads `http://metadata.google.internal/computeMetadata/v1/instance/attributes/tailscale-auth-key` with the header `Metadata-Flavor: Google`. It polls with a growing pause up to 60 seconds until the attribute exists. Then it runs `tailscale up --auth-key=file:/dev/stdin --ssh --hostname=agentsplit --advertise-tags=tag:app --accept-dns=false` with the key on stdin. The key never goes to the disk or the journal. The unit stops once the node is logged in.
5. Under Tailnet Lock, sign the new node key on the dev box: `sudo tailscale lock sign nodekey:<key>`.
6. The infrastructure repository removes the `tailscale-auth-key` attribute. If the key expired before the join, set a new one; the unit still polls.
7. Check the access and record the host key once: `ssh -o StrictHostKeyChecking=accept-new root@<app host> true`. Tailscale has already authenticated the machine, so the first key is safe to accept.
8. Copy `agentsplit.env`, `cloudflared.env` and `root-password-hash` ("Secrets on the host"). Set `AGENTSPLIT_MAINTENANCE=1` until the data is in. Then run `ssh root@<app host> systemctl reset-failed agentsplit` and `ssh root@<app host> systemctl restart agentsplit agentsplit-tunnel`. Without the files, the server failed five times at boot and hit its start limit (ten starts in ten minutes). The limit stays on purpose: it stops a crash loop on a quarter of a core and leaves a failed unit for the backup's check to report.
9. Run `direnv exec . deploy-host root@<app host>` ("Deploy"). It moves the host to the newest `nixos-26.11` and makes the commit the boot default.
10. Check that no unit failed: `ssh root@<app host> systemctl --failed`.

If the join fails, read the boot on the serial port (`gcloud compute instances get-serial-port-output`). Before step 8 root has no password, so the interactive serial console does not log in; delete the VM and create it again from the image, because it holds no data yet. After step 8, the way in when Tailscale fails is the serial console, as root with the password from `<host secrets file>`.

On EC2 (`nixosConfigurations.agentsplit-ec2`, aarch64):

1. Create the instance from the official NixOS 26.11 aarch64 image, which writes the same labels, with no inbound rule, IMDSv2 only, and a 20 GB gp3 volume.
2. Join it to the tailnet as `agentsplit` with `--advertise-tags=tag:app --hostname=agentsplit --ssh --accept-dns=false`.
3. Copy the files (above), and run `HOST_CONFIG=agentsplit-ec2 direnv exec . deploy-host root@<app host>`. The first deploy stops the image's sshd, SSM agent and user-data service. The EC2 serial console is then the way in when Tailscale fails. The security group allows the same egress as on GCE; DNS goes to the VPC resolver and time to `169.254.169.123` (`nix/host/ec2.nix`).

On another provider:

1. Write a hardware profile for the provider (a copy of `nix/host/gce.nix` or `nix/host/ec2.nix` with its disk and network drivers and its console), and add a configuration with it to `flake.nix` (`mkHost`). If its disk is not `/dev/nvme0n1`, set `disko.devices.disk.main.device` in the profile.
2. Create a VM with UEFI, at least 1 GB of memory and a 20 GB disk, with any Linux and root SSH access from the dev box for the install only. nixos-anywhere boots an installer with kexec, which needs about 1 GB free; on a smaller VM, use the provider's image path as on GCE.
3. Put the secret files in a local folder at `etc/agentsplit/`, with a one-time Tailscale auth key as `tailscale-auth-key`.
4. Run `nix run --inputs-from . nixpkgs#nixos-anywhere -- --flake .#<configuration> --extra-files <folder> root@<address>`.
5. Under Tailnet Lock, sign the new node key on the dev box: `sudo tailscale lock sign nodekey:<key>`.
6. Close the temporary SSH access, and delete `/etc/agentsplit/tailscale-auth-key` on the host.
7. Check that the modes of the files in `/etc/agentsplit/` are `0400`.

## Move to another cloud

R2 holds the receipts, and the tunnel does not depend on an address, so a move copies only the database. It takes about an hour. EC2 is the documented alternative (`agentsplit-ec2`, "First install"). Keep `BASE_URL` at `https://agentsplit.net`: the OAuth issuer, every agent's tokens, the session cookies and the Google redirect URI depend on it. A change of domain is a separate step with its own plan, because every agent must connect again and every person must sign in again.

## Domain

`BASE_URL` is `https://agentsplit.net` since 2026-11-09. Before that it was a subdomain of a personal domain, which now answers a 308 to the same path on agentsplit.net, and `www.agentsplit.net` answers a 301 to the apex. The change made every person sign in again, because session cookies belong to one host, and every OAuth agent connect again, because the token audience is `<BASE_URL>/api/mcp`. API keys kept working once the agent used the new URL. The tunnel, DNS and redirect rules are in the infrastructure repository.

1. Install the new VM as in "First install", with `AGENTSPLIT_MAINTENANCE=1`. Tailscale gives it a second name while the old host exists (`<new host>` here), so give that name to each command, for example `HOST_CONFIG=agentsplit-ec2 deploy-host root@<new host>`.
2. Get the owner's approval, and turn on the maintenance switch on the old host.
3. Run `systemctl start agentsplit-db-dump` on the old host, and pull the dump.
4. Restore it on the new host, as in steps 2 to 5 of "Restore a dump on the host".
5. Stop the tunnel on the old host: `systemctl stop agentsplit-tunnel`. Two connectors of one tunnel share the traffic, so both hosts must never serve at the same time.
6. Clear the maintenance switch on the new host, and start its server.
7. Check the app as in step 7 of "Restore a dump on the host".
8. Delete the old VM after the owner's approval, and give the new node the old host's name in Tailscale.

## Preview

There is no preview deployment. Review changes on a local dev server with synthetic data ("Dev server" in [docs/BUILDING.md](docs/BUILDING.md)).
