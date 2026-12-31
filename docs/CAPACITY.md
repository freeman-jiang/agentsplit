# Capacity

This document states how many monthly active people one small VM can host, and how to measure it again. `scripts/capacity.ts` makes the measurement. The target is the production host of [DEPLOYMENT.md](../DEPLOYMENT.md): a small shared-core GCE VM with 2 shared vCPUs at about a quarter of a core sustained, 1 GB of memory, a 30 GB standard persistent disk, and 1 GB of free data out each month.

## Latest results

The runs of 2026-12-19 on `d22fc277` (the commit line shows the base) with Brotli dynamic compression (256 B threshold with a no-inflation guard) and pre-compressed Brotli-11 and gzip-9 static MCP answers, keeping `index.html` at `no-cache` (ETag 304 revalidation at the origin), with the production host's calibration score of 1855, and the free tier alone: no backups are counted (the default).

| Limit, monthly active people | Typical (`--profile typical`) | Heavy (`--profile heavy`) |
| --- | ---: | ---: |
| Sustained CPU, a quarter of a core, busiest hour 3 × the average | **188,640** | 46,705 |
| Disk, 20 GB, after a year of data | 246,221 | **39,705** |
| Page cache, 400 MB | 768,000 | 768,000 |
| Free data out, 1 GB a month | 8,647 | 2,039 |

- **Typical person**: 8 app opens, 3 new expenses (1 in the web form, 2 by an agent), and 2 agent sessions with 6 reads, each month.
- **Heavy person**: 30 app opens, 15 new expenses (5 in the web form, 10 by an agent), and 10 agent sessions with 30 reads, each month.
- **Free data out capacity rose by 25% over the prior baseline** (`6,921` typical / `1,625` heavy on `89e4a97` with gzip-only compression above 1,024 B): typical origin egress fell from `151.5 KB` to `121.3 KB` per person-month (`8,647` people per free GB), and heavy origin egress fell from `645.1 KB` to `514.1 KB` per person-month (`2,039` people per free GB). The SPA shell (`index.html`) stays `no-cache` so deploys take effect immediately without chunk-version skew.
- **CPU numbers are not directly comparable across runtime and calibration changes:** these runs use Bun 1.4.4 and PostgreSQL 18.7 (calibration scales `2.81` and `3.40` against target score `1855`), whereas the `89e4a97` baseline ran on Bun 1.3.13 and PostgreSQL 18.6 (scales `2.54` and `2.58`). Do not attribute the higher CPU capacity figures to compression alone.
- **Receipts bypass the VM:** production runs `RECEIPT_DOWNLOADS=redirect`, so authorized receipt downloads redirect (`307`) directly to presigned object storage URLs and never consume VM egress.
- **The VM's own limit** is CPU for typical people (`188,640`) and disk after one year for heavy people (`39,705`). The page cache does not bind: balances read `balance_totals`, which grows with people and currencies, not with expenses (migration 0020).
- **Idempotency keys** expire after 7 days (`IDEMPOTENCY_KEY_DAYS`), so the disk line counts 7 days of them, not a year. Before the expiry, the disk limit was 201,649 typical and 33,956 heavy people.
- **Data out past the free 1 GB is cheap:** about $0.12 per GB ($0.02/month for 10,000 typical people; $0.47/month for 10,000 heavy people).
- **Backups:** to count the production host's backups, pass `--backup-pulls 30 --dumps-kept 72 --dumps-per-month 720`.
- **Before the capacity PRs #23–#26** (`f03236d`), the page cache bound first: at about 8,500 typical or 1,800 heavy people after a year of data.

### The compiled server

Production runs the server compiled ahead of time (`bun run compile`) instead of its bundle. Four runs on 2026-12-24 on Bun 1.5.0 compared the two (`--users 12 --concurrency 4 --idle-settle 10 --idle-seconds 20`, two runs each, in turns, on a busy dev box):

| Server | Peak memory of the server | CPU of the server per heavy person-month |
| --- | ---: | ---: |
| Bundle | 200 MB, 207 MB | 828 ms, 788 ms |
| Compiled | 106 MB, 80 MB | 565 ms, 559 ms |

The results above are of the bundle on Bun 1.4.4. PostgreSQL's share does not change, so the CPU limit rises by less than the server's saving. The disk and data out limits stay the same.

### By expenses per person per day

Each expense costs about the same, so the heavy run's measured costs give the limits for other rates. An agent's new expense costs 18.7 ms of target CPU and 2.9 KB of permanent disk (the expense, its payers and shares, and its history row with the snapshot). The rows below are the heavy month with more agent expenses; they are computed from the measurements, not measured as runs.

| New expenses per person | CPU limit | Disk limit, after one year |
| --- | ---: | ---: |
| 15 a month (heavy) | 47,000 | 40,000 |
| 1 a day | 44,000 | 20,000 |
| 5 a day | 30,000 | 4,000 |
| 10 a day | 21,000 | 2,000 |

Past about one expense a day, disk binds, and it binds harder each year, because the ledger keeps every expense and its history. The history snapshot is the largest part (about 1.7 KB of the 2.9 KB).

The exact output, typical profile (`bun scripts/capacity.ts --profile typical --target-score 1855`):

```text
direnv: loading <repo>/.envrc
direnv: using flake
direnv: nix-direnv: Using cached dev shell
[capacity] Calibrating this machine
[capacity] Reading the production host settings from the flake
[capacity] Building (bun run build)
[capacity] Starting PostgreSQL 18.7 settings in /tmp/agentsplit-capacity-yzTZf3
[capacity] Seeding 60 people
[capacity] Starting the server (bun --no-install dist/server/server.js)
[capacity] Warming up
[capacity] Letting the server settle for 30 s
[capacity] Measuring 60 s of idle time
[capacity] Phase "app open": 420 units
[capacity] Phase "app open + new expense": 60 units
[capacity] Phase "agent connect": 120 units
[capacity] Phase "agent read": 360 units
[capacity] Phase "agent new expense": 120 units
[capacity] Waiting for the background work to finish
AgentSplit capacity benchmark, 2026-12-19T01:19Z, commit d22fc277
People: 60 in 16 groups (4 6 4 3 2 5 2 6 5 6 2 2 4 2 4 6 people); seeded expenses per group: 468 11 32 14 27 39 51 47 38 16 387 33 48 35 51 51
Seeded data: 5.3 MB in tables, 89.9 KB per person
Server: the production build on Bun 1.4.4, pool 5; PostgreSQL 18.7 with the host's settings (shared_buffers 64MB, fsync on)
Clients: 6 at a time; Chromium for app opens, fetch for MCP. Static files come from the edge stand-in, as from Cloudflare's cache.

This machine: 5205 units/s (best of 7 rounds)
Rounds: 2865 3957 2937 3546 3896 3931 5205
Machine: arm64, 0xd4f, Bun 1.4.4
CPU scale: 2.81 = 5205 here / 1855 on the target

The month of one person, profile "typical" (assumed; flags change it):
  8 app opens (dashboard, Groups, the group's expenses), 1 of them add an expense in the form
  2 agent sessions (initialize, initialized, GET stream, tools/list), 6 reads (list_groups, get_group, list_expenses, get_balances in turn), 2 create_expense
  3 new expenses, text notes only, no receipts

Measured cost of each unit (CPU on this machine, bytes leaving the origin with headers):
Unit                    Units  Requests/unit  Bun ms/unit  PG ms/unit  KB/unit  Per month
----------------------  -----  -------------  -----------  ----------  -------  ---------
app open                  420            7.3         21.9        19.1     8.82          7
app open + new expense     60           11.2         32.7        29.5    14.18          1
agent connect             120            4.0          2.6         1.8    12.63          2
agent read                360            1.0          1.8         1.5     0.98          6
agent new expense         120            1.0          3.8         5.9     0.54          2

Each request at the origin (Accept-Encoding: br, gzip; bytes include the status line and headers):
Request                                   Count  Status  Headers B  Body B  Decoded B      Enc  p50 ms
----------------------------------------  -----  ------  ---------  ------  ---------  -------  ------
auth get-session                            480     200        299     230        468  br 100%      14
mcp GET                                     120     405        278      83         83       0%       2
mcp initialize                              120     200        330   1,676      4,639  br 100%       2
mcp notifications/initialized               120     202        208       0          0       0%       3
mcp tools/call create_expense               120     200        329     221        422  br 100%      24
mcp tools/call get_balances                  60     200        329     376      1,363  br 100%       6
mcp tools/call get_group                    120     200        329     724      3,277  br 100%       6
mcp tools/call list_expenses                 60     200        330   1,586     21,597  br 100%      10
mcp tools/call list_groups                  120     200        329     313        657  br 100%       6
mcp tools/list                              120     200        331  10,024     94,489  br 100%       3
page (SPA document)                         480     304        671       0          0       0%       1
rpc balances.list+expenses.list             480     200        343   2,040     21,592  br 100%      11
rpc expenses.create                          60     200        342     368        852  br 100%      14
rpc expenses.list                            60     200        343   1,989     21,603  br 100%       6
rpc feed.balances+feed.options+feed.list    603     200        343   2,776     40,373  br 100%      31
rpc groups.directory                        480     200        342     195        290  br 100%       7
rpc groups.get                              480     200        342     215        517  br 100%       7
rpc groups.get+balances.list                 60     200        342     380      1,208  br 100%       4
rpc reference.get                            60     200        343   1,402      5,087  br 100%       5
rpc session.me                              480     200        297     137        137       0%       6

Per person-month (measured):
  Requests at the origin: 78
  CPU on this machine: 397 ms (Bun 210, PostgreSQL 188, background after the run 0)
  CPU on the target (x2.81): 1,115 ms
  Bytes from the origin: 108.1 KB; with 64 B per packet (assumed): 121.3 KB
  Database growth, live rows: 8.7 KB (2.9 KB per new expense; expenses, payers and shares 2.5 KB); before VACUUM FULL: 18.8 KB
  Commits 213, WAL 35.0 KB, WAL fsyncs 46, data page writes 17, buffer reads 16,724 (3 from the OS)
  Growth by table: activities 4.5 KB, idempotency_keys 1.6 KB, expense_shares 1.5 KB, expenses 1.2 KB
  Dump (pg_dump -Fc): 5% of the table bytes; 111 ms CPU for 5.8 MB of tables (85 ms for an empty database)
  Idle: Bun 0.33 ms/s, PostgreSQL 2.00 ms/s on this machine

Capacity in monthly active people:
Limit                             People                                                                                                                                Basis
-------------------------------  -------  -----------------------------------------------------------------------------------------------------------------------------------
Sustained CPU                    188,640               0.25 cores; 1,115 ms per person-month x peak factor 3 (assumed); idle 6.5 ms/s; hourly dumps of a year of data take 0%
Free data out                      8,647                                1 GB/month; 121.3 KB of traffic + 0.0 KB of backup pulls (0 dumps/month of a year of data) per person
Disk, after one year             246,221                       20 GB usable (assumed); 85.2 KB of data (idempotency keys for 7 days only) + 0 dumps (5% each) per person-year
Page cache, after one year       768,000  400 MB (assumed); 0.5 KB per person of balance_totals, which every balance reads; it grows with people and currencies, not expenses
Disk writes                      620,260                                                                     45 IOPS; 63 WAL fsyncs and page writes per person-month x peak 3
Disk reads, cache empty (floor)    1,136                                     22 IOPS if every buffer read missed the cache; does not bind while the page cache holds the data

Binding limit: Free data out, at about 8,647 monthly active people.
Binding limit of the VM itself (data out paid past the free allowance): Sustained CPU, at about 188,640.
Backups: none counted (the default). Pass the host schedule to count them: --backup-pulls 30 --dumps-kept 72 --dumps-per-month 720.
Paid data out at $0.12/GB above 1 GB: $0.02/month for 10,000 people, $1.27/month for 100,000.
Memory at 6 parallel clients: Bun peak RSS 221.4 MB (MemoryMax 320M); PostgreSQL peak Pss 90.7 MB (MemoryHigh 192M, MemoryMax 256M); 1024 MB in the VM. JavaScriptCore sizes its heap from this machine's memory, so the server's peak here does not predict its peak on the target.
Rate limits: every person stayed under 60 writes/min, 120 MCP requests/min and 120 requests/min per API key; a 429 stops the run.
Not counted: cloudflared's and Tailscale's CPU and keepalive traffic, the kernel, and journald.
Run time: 168 s for 4683 requests.
```

The exact output, heavy profile (`bun scripts/capacity.ts --profile heavy --target-score 1855`):

```text
direnv: loading <repo>/.envrc
direnv: using flake
direnv: nix-direnv: Using cached dev shell
[capacity] Calibrating this machine
[capacity] Reading the production host settings from the flake
[capacity] Building (bun run build)
[capacity] Starting PostgreSQL 18.7 settings in /tmp/agentsplit-capacity-jFmSgz
[capacity] Seeding 60 people
[capacity] Starting the server (bun --no-install dist/server/server.js)
[capacity] Warming up
[capacity] Letting the server settle for 30 s
[capacity] Measuring 60 s of idle time
[capacity] Phase "app open": 1500 units
[capacity] Phase "app open + new expense": 300 units
[capacity] Phase "agent connect": 600 units
[capacity] Phase "agent read": 1800 units
[capacity] Phase "agent new expense": 600 units
[capacity] Waiting for the background work to finish
AgentSplit capacity benchmark, 2026-12-19T01:25Z, commit d22fc277
People: 60 in 16 groups (4 6 4 3 2 5 2 6 5 6 2 2 4 2 4 6 people); seeded expenses per group: 468 11 32 14 27 39 51 47 38 16 387 33 48 35 51 51
Seeded data: 5.3 MB in tables, 89.9 KB per person
Server: the production build on Bun 1.4.4, pool 5; PostgreSQL 18.7 with the host's settings (shared_buffers 64MB, fsync on)
Clients: 6 at a time; Chromium for app opens, fetch for MCP. Static files come from the edge stand-in, as from Cloudflare's cache.

This machine: 6311 units/s (best of 7 rounds)
Rounds: 6073 6311 6225 6274 6182 6256 6219
Machine: arm64, 0xd4f, Bun 1.4.4
CPU scale: 3.40 = 6311 here / 1855 on the target

The month of one person, profile "heavy" (assumed; flags change it):
  30 app opens (dashboard, Groups, the group's expenses), 5 of them add an expense in the form
  10 agent sessions (initialize, initialized, GET stream, tools/list), 30 reads (list_groups, get_group, list_expenses, get_balances in turn), 10 create_expense
  15 new expenses, text notes only, no receipts

Measured cost of each unit (CPU on this machine, bytes leaving the origin with headers):
Unit                    Units  Requests/unit  Bun ms/unit  PG ms/unit  KB/unit  Per month
----------------------  -----  -------------  -----------  ----------  -------  ---------
app open                 1500            7.3         17.6        17.1     8.87         25
app open + new expense    300           11.2         26.3        26.6    14.99          5
agent connect             600            4.0          2.1         1.6    12.63         10
agent read               1800            1.0          1.2         1.6     1.04         30
agent new expense         600            1.0          2.0         3.5     0.54         10

Each request at the origin (Accept-Encoding: br, gzip; bytes include the status line and headers):
Request                                   Count  Status  Headers B  Body B  Decoded B      Enc  p50 ms
----------------------------------------  -----  ------  ---------  ------  ---------  -------  ------
auth get-session                           1800     200        299     228        468  br 100%       4
mcp GET                                     600     405        278      83         83       0%       2
mcp initialize                              600     200        330   1,677      4,640  br 100%       2
mcp notifications/initialized               600     202        208       0          0       0%       2
mcp tools/call create_expense               600     200        329     221        422  br 100%      10
mcp tools/call get_balances                 420     200        329     374      1,366  br 100%       5
mcp tools/call get_group                    480     200        329     725      3,278  br 100%       5
mcp tools/call list_expenses                420     200        330   1,573     21,619  br 100%       8
mcp tools/call list_groups                  480     200        329     314        658  br 100%       5
mcp tools/list                              600     200        331  10,025     94,490  br 100%       3
page (SPA document)                        1800     304        671       0          0       0%       0
rpc balances.list+expenses.list            1800     200        343   2,079     21,854  br 100%       5
rpc expenses.create                         300     200        342     368        852  br 100%       7
rpc expenses.list                           300     200        343   2,197     22,908  br 100%       4
rpc feed.balances+feed.options+feed.list   2297     200        343   2,814     40,746  br 100%      14
rpc groups.directory                       1800     200        342     195        290  br 100%       3
rpc groups.get                             1800     200        342     215        517  br 100%       3
rpc groups.get+balances.list                300     200        342     380      1,210  br 100%       3
rpc reference.get                           300     200        343   1,402      5,087  br 100%       2
rpc session.me                             1800     200        297     137        137       0%       2

Per person-month (measured):
  Requests at the origin: 318
  CPU on this machine: 1,310 ms (Bun 648, PostgreSQL 660, background after the run 3)
  CPU on the target (x3.40): 4,457 ms
  Bytes from the origin: 459.5 KB; with 64 B per packet (assumed): 514.1 KB
  Database growth, live rows: 51.5 KB (3.4 KB per new expense; expenses, payers and shares 18.5 KB); before VACUUM FULL: 71.1 KB
  Commits 884, WAL 170.1 KB, WAL fsyncs 222, data page writes 25, buffer reads 66,230 (3 from the OS)
  Growth by table: activities 25.3 KB, expense_shares 9.3 KB, expenses 7.7 KB, idempotency_keys 7.6 KB, expense_payers 1.5 KB
  Dump (pg_dump -Fc): 6% of the table bytes; 125 ms CPU for 8.3 MB of tables (68 ms for an empty database)
  Idle: Bun 0.50 ms/s, PostgreSQL 2.17 ms/s on this machine

Capacity in monthly active people:
Limit                             People                                                                                                                                Basis
-------------------------------  -------  -----------------------------------------------------------------------------------------------------------------------------------
Sustained CPU                     46,705               0.25 cores; 4,457 ms per person-month x peak factor 3 (assumed); idle 9.1 ms/s; hourly dumps of a year of data take 0%
Free data out                      2,039                                1 GB/month; 514.1 KB of traffic + 0.0 KB of backup pulls (0 dumps/month of a year of data) per person
Disk, after one year              39,705                      20 GB usable (assumed); 528.2 KB of data (idempotency keys for 7 days only) + 0 dumps (6% each) per person-year
Page cache, after one year       768,000  400 MB (assumed); 0.5 KB per person of balance_totals, which every balance reads; it grows with people and currencies, not expenses
Disk writes                      157,610                                                                    45 IOPS; 247 WAL fsyncs and page writes per person-month x peak 3
Disk reads, cache empty (floor)      286                                     22 IOPS if every buffer read missed the cache; does not bind while the page cache holds the data

Binding limit: Free data out, at about 2,039 monthly active people.
Binding limit of the VM itself (data out paid past the free allowance): Disk, after one year, at about 39,705.
Backups: none counted (the default). Pass the host schedule to count them: --backup-pulls 30 --dumps-kept 72 --dumps-per-month 720.
Paid data out at $0.12/GB above 1 GB: $0.47/month for 10,000 people, $5.76/month for 100,000.
Memory at 6 parallel clients: Bun peak RSS 222.3 MB (MemoryMax 320M); PostgreSQL peak Pss 92.7 MB (MemoryHigh 192M, MemoryMax 256M); 1024 MB in the VM. JavaScriptCore sizes its heap from this machine's memory, so the server's peak here does not predict its peak on the target.
Rate limits: every person stayed under 60 writes/min, 120 MCP requests/min and 120 requests/min per API key; a 429 stops the run.
Not counted: cloudflared's and Tailscale's CPU and keepalive traffic, the kernel, and journald.
Run time: 448 s for 19097 requests.
```

### Parallel writes to one group

With 12 or more parallel clients writing to the same groups, `create_expense` failed with `INTERNAL_SERVER_ERROR`. The server log shows PostgreSQL's serialization failure (`40001`, "could not serialize access due to read/write dependencies among transactions"). `serializable` in `src/server/core/db.ts` tries 5 times with no pause, and each attempt met the same conflict. At 6 parallel clients it happened in some runs. The benchmark now alternates the groups in each turn, so parallel clients rarely write to one group at once, and 12 parallel clients then pass. People of one group seldom write in the same few milliseconds, but on the slower target each transaction lasts longer, so the window is wider.

## Method

The benchmark runs the production build on the dev box, replays a month of use for many synthetic people, and measures what that month costs. Then it scales the CPU time to the target with a calibration, and divides each limit of the target by the cost of one person-month.

### What runs

- **PostgreSQL**: a private PostgreSQL 18 instance in a temporary directory, with the settings of `nixosConfigurations.agentsplit` (`nix/host/default.nix`), which the script reads with `nix eval`. It listens only on a Unix socket, as on the host, and keeps `fsync` on. The database is `agentsplit_capacity`, made with `db-reset` and migrated with `db/migrate.ts`. The dev box's shared PostgreSQL is not used: it runs with `fsync` off and serves other checkouts, so its CPU time cannot be counted.
- **Server**: `bun --aot-program-file dist/server/server.aot` from `bun run compile`, as in production, with the environment of the host's systemd unit and of the launcher in `nix/package.nix` (`NODE_ENV=production`, the pool size of the host). The auth secrets are random and the Google client is a dummy. Receipts use `RECEIPT_DOWNLOADS=redirect` with an address where nothing listens: the month is text only, so no receipt request is made.
- **Edge**: a small proxy (`scripts/capacity/edge.ts`) between the clients and the server stands in for Cloudflare and `cloudflared`. It serves the files of the client build itself, as Cloudflare's cache does. It sends everything else (the API and the SPA page) to the server with `Accept-Encoding: br, gzip`, as `cloudflared` asks the origin. It counts the bytes of each answer: the status line, the headers as HTTP/1.1 text, and the body as the server sent it.
- **Clients**: Chromium from the dev shell (through Playwright) for app opens, and `fetch` for the agent's MCP requests. Each person has a browser context with a signed session cookie (the test kit's `signIn`) and an API key from Better Auth's `createApiKey`. Each person sends its own `X-Forwarded-For` address, as `cloudflared` does, so Better Auth's per-address limits apply per person.

### The month of one person

These are assumptions. `--profile heavy` (the default) or `--profile typical` picks a set, and each flag below changes one value.

| Unit | Heavy | Typical | What it does |
| --- | ---: | ---: | --- |
| App open (`--opens` minus `--web-expenses`) | 25 | 7 | Load the SPA page at `/` (the dashboard), then Groups, then the person's group with its expense list. The later screens are client-side navigations. |
| App open with a new expense (`--web-expenses`) | 5 | 1 | The same, then Add expense, a description, an amount and a text note, and save. |
| Agent connect (`--agent-sessions`) | 10 | 2 | What Claude Code's MCP client sends at the start of a session: `initialize`, `notifications/initialized`, a `GET` for the event stream (the stateless server answers 405), and `tools/list`. |
| Agent read (`--agent-reads`) | 30 | 6 | `list_groups`, `get_group`, `list_expenses` and `get_balances` in turn. |
| Agent new expense (`--agent-expenses`) | 10 | 2 | `create_expense` with a text note and no receipt. |

Heavy is 30 app opens, 15 new expenses and 40 agent tool calls per person-month. Typical is 8 app opens, 3 new expenses and 8 agent tool calls.

### Measurements

- **CPU**: the user and system time of the server process, and of the whole PostgreSQL instance, from `/proc/<pid>/stat`. For PostgreSQL this is the postmaster, every process that runs now, and every process that has ended (the kernel adds those to the postmaster's `cutime` and `cstime`). Each unit type runs as its own phase, so each has its own cost. The background work after the last phase (autovacuum) is counted above the idle rate. A 60-second idle period gives the idle rate. It starts 30 seconds after the warm-up (`--idle-settle`), because the server's garbage collector and JIT stay busy after a burst of requests: the earlier 20-second window, 5 seconds after the warm-up, measured from 3.5 to 6.5 ms/s of Bun time in runs of the same code. In 60 seconds, one clock tick of 10 ms is 0.17 ms/s.
- **Bytes**: from the edge, per request, as above.
- **Disk**: `pg_total_relation_size` of every table before and after the month, after `VACUUM FULL`, so the numbers count live rows. Growth before the `VACUUM FULL` is also shown. A warm-up before the month gives each person the rows that a person has once (the rate-limit buckets, the API key's counters), so the month's growth is history.
- **Dumps**: five runs of what `agentsplit-db-dump` runs (`pg_dump --format=custom`, then `pg_restore --list`), on an empty database and after the month: the dump's size per byte of table, and its CPU time.
- **Input and output**: `pg_stat_database` and `pg_stat_io` (WAL fsyncs, page writes after a final checkpoint, and buffer reads).
- **Memory**: the peak RSS of the server (`VmHWM`), and the peak of the sum of PostgreSQL's proportional set sizes (`Pss`, which counts each shared page once), sampled every 250 ms.

A 429 from any limit stops the run, and so does any other failed request. The production limits stay as they are: the run spreads each person's requests over each phase (everyone's first unit, then everyone's second), and more people (`--users`) spread them thinner. Within a turn the groups alternate, for the reason in "Parallel writes to one group" above.

### From measurements to capacity

- **CPU scale**: the CPU time on the target is the measured time times the ratio of two calibration scores (`scripts/capacity/calibrate.ts`). One work unit builds, encodes, parses, gzips and hashes a JSON document of about 20 KB, which is close to what the server does for one answer. The same ratio is used for Bun and for PostgreSQL. That is an assumption.
- **Sustained CPU**: people = (cores − idle − the fixed part of the hourly dumps) ÷ (CPU per person-month × peak factor ÷ seconds per month + the part of the hourly dumps per person). The peak factor (default 3) is the busiest hour's traffic over the average hour. The hourly dump reads all of a person's data after a year.
- **Data out**: the edge's bytes, plus an assumed `--packet-overhead` (64 bytes) per 1,200-byte packet and one packet per request for its acknowledgement, plus the backup pulls of a person's data after a year (`--backup-pulls`, 0 by default; the production host pulls 30 dumps a month). The paid line uses `--egress-price` above the free allowance.
- **Disk**: a year of data per person, plus `--dumps-kept` dumps of it (0 by default; the production host keeps 72, hourly for 3 days), against `--disk-gb` (20 GB usable).
- **Page cache**: a balance reads its group's rows of `balance_totals`, one per participant and currency, which triggers keep in step with every payer and share row (`db/migrations/0020_running_balances.sql`). That table must stay in memory, against `--page-cache-mb` (400 MB). It grows with people and currencies, not with expenses, so the line uses its size per person after the month. Before 0020, each balance summed every payer and share row of its group, so a year of the tables `expenses`, `expense_payers` and `expense_shares` had to stay in memory. The expense lists, the activity log and the idempotency keys are read a page or a key at a time through indexes.
- **Disk writes**: WAL fsyncs and page writes per person-month times the peak factor, against `--write-iops` (45: 1.5 per GB of a 30 GB standard persistent disk).
- **Disk reads with an empty cache**: buffer reads per person-month times the peak factor, against `--read-iops` (22). This is a floor if nothing were cached. It does not bind while the page cache holds the data.

### What is not counted

- The CPU time and the keepalive traffic of `cloudflared` and Tailscale, the kernel and journald.
- HPACK or QPACK header compression between `cloudflared` and Cloudflare. The headers count as HTTP/1.1 text, which is an upper bound.
- Receipts. They are in R2 and redirect there, so they never pass through the VM.
- Synthetic text compresses better than real text, so the dump ratio can be low.

## Run it again

1. Inside the dev shell, run the calibration on this machine: `direnv exec . bun scripts/capacity.ts --calibrate`.
2. Run the same file on the target. On the production host, Bun is in the server package, and the file needs only Bun:

   ```sh
   ssh root@<app host> 'w=$(systemctl cat agentsplit | sed -n "s/^ExecStart=//p" | head -1); bun=$(grep -o "/nix/store/[^\" ]*/bin/bun" "$w" | head -1); "$bun" run -' < scripts/capacity/calibrate.ts
   ```

   This is CPU work only, for about 5 seconds. It reads nothing on the host but `/proc/cpuinfo`.
3. Run the benchmark with the target's score: `direnv exec . bun scripts/capacity.ts --target-score <score>`. It calibrates this machine again in the same run and prints the ratio. It takes about 10 minutes for 60 people. Add `--skip-build` to reuse `dist/` from an earlier `bun run build`. `--help` lists every flag.
4. Copy the output into "Latest results" above, with the date and the commit.
