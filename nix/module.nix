# services.agentsplit: the AgentSplit server as a hardened systemd service, its
# PostgreSQL 18 database on the same host (Unix socket only), the dumps of that
# database, and the Cloudflare Tunnel connector that brings the public traffic
# in. DEPLOYMENT.md ("The host") is the runbook.
#
# Secrets never enter the Nix store. The server and the connector each read one
# root-only environment file, which is copied onto the host over Tailscale SSH
# (DEPLOYMENT.md). systemd reads the file as root before it drops privileges.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.agentsplit;
  postgresql = config.services.postgresql.package;

  # What every long-running unit here gets. The server and the connector need
  # no file system writes, no privileges, and no devices.
  hardening = {
    DynamicUser = true;
    UMask = "0077";
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    AmbientCapabilities = "";
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectKernelLogs = true;
    ProtectControlGroups = true;
    ProtectClock = true;
    ProtectHostname = true;
    ProtectProc = "invisible";
    RestrictNamespaces = true;
    RestrictRealtime = true;
    RestrictSUIDSGID = true;
    LockPersonality = true;
    RemoveIPC = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [
      "@system-service"
      "~@privileged"
    ];
  };

  dumpScript = pkgs.writeShellApplication {
    name = "agentsplit-db-dump";
    runtimeInputs = [
      postgresql
      pkgs.coreutils
      pkgs.findutils
    ];
    text = ''
      dir=${lib.escapeShellArg cfg.backup.directory}
      name="agentsplit-$(date -u +%Y%m%dT%H%M%SZ).dump"
      partial="$dir/.$name.partial"
      trap 'rm -f "$partial"' EXIT
      pg_dump --format=custom --dbname=${cfg.database} --file="$partial"
      # A dump that pg_restore cannot list is not a backup.
      pg_restore --list "$partial" > /dev/null
      mv "$partial" "$dir/$name"
      ln -sfn "$name" "$dir/.latest.dump"
      mv -T "$dir/.latest.dump" "$dir/latest.dump"
      find "$dir" -maxdepth 1 -name 'agentsplit-*.dump' -mmin +${toString (cfg.backup.keepDays * 1440)} -delete
      echo "agentsplit-db-dump: $dir/$name, $(stat -c %s "$dir/$name") bytes"
    '';
  };

  # What the dev box runs over Tailscale SSH as the backup user: the newest
  # dump on stdout. A dump older than two runs fails the pull, so a stopped
  # timer is seen at the next pull.
  latestDump = pkgs.writeShellApplication {
    name = "agentsplit-latest-dump";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
    ];
    text = ''
      file=${lib.escapeShellArg cfg.backup.directory}/latest.dump
      if [ ! -e "$file" ]; then
        echo "agentsplit-latest-dump: no dump in ${cfg.backup.directory}" >&2
        exit 1
      fi
      if [ -n "$(find -L "$file" -mmin +${toString cfg.backup.maxAgeMinutes})" ]; then
        echo "agentsplit-latest-dump: the newest dump is older than ${toString cfg.backup.maxAgeMinutes} minutes" >&2
        exit 1
      fi
      cat "$file"
    '';
  };
  # Runs an operator command of agentsplit-admin (src/server/main/admin.ts) as
  # the server's own user, so PostgreSQL's peer authentication gives it the
  # app's role, with the server's settings file for BETTER_AUTH_SECRET and the
  # APPLE_* settings. Root runs it on the host.
  runAdmin = command: ''
    exec systemd-run --quiet --wait --pipe --collect \
      --property=DynamicUser=yes --property=User=${cfg.database} \
      --property=EnvironmentFile=${lib.escapeShellArg cfg.environmentFile} \
      --setenv=DATABASE_URL=${lib.escapeShellArg "postgresql://${cfg.database}@/${cfg.database}?host=/run/postgresql"} \
      ${lib.getExe' cfg.package "agentsplit-admin"} ${command}
  '';
  # Deletes one account for a deletion request by mail (DEPLOYMENT.md, Account deletion).
  deleteAccount = pkgs.writeShellApplication {
    name = "agentsplit-delete-account";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      if [ "$#" -ne 1 ]; then
        echo "Usage: agentsplit-delete-account <email or user ID>" >&2
        exit 2
      fi
      ${runAdmin ''delete-account "$1"''}
    '';
  };
  # Encrypts the stored OAuth refresh tokens and clears the other tokens, once,
  # after a backup (DEPLOYMENT.md, Stored OAuth tokens).
  protectOauthTokens = pkgs.writeShellApplication {
    name = "agentsplit-protect-oauth-tokens";
    runtimeInputs = [ pkgs.systemd ];
    text = runAdmin "protect-oauth-tokens";
  };
  # Seeds the synthetic directory review account and Demo Trip group idempotently
  # when REVIEWER_LOGIN_EMAIL is set (DEPLOYMENT.md, Directory review sign-in).
  seedReviewer = pkgs.writeShellApplication {
    name = "agentsplit-seed-reviewer";
    runtimeInputs = [ pkgs.systemd ];
    text = runAdmin "seed-reviewer";
  };
  # Wait for DNS and routing before cloudflared runs: during a host update,
  # dhcpcd can report active before the IPv4 lease reaches the resolver.
  waitTunnelNetwork = pkgs.writeShellApplication {
    name = "agentsplit-wait-tunnel-network";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.dnsutils
      pkgs.gnugrep
      pkgs.iproute2
    ];
    text = builtins.readFile ./wait-tunnel-network.sh;
  };
  # Restarts a unit that runs but does not answer. systemd sees only that the
  # process exists: on 2026-11-24 the server ran for 19 minutes without an
  # answer, until a person restarted it. A unit gets `grace` seconds after its
  # start, and fails after 3 checks in a row.
  watchdogScript = pkgs.writeShellApplication {
    name = "agentsplit-watchdog";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      config.systemd.package
    ];
    text = ''
      unit="$1"
      url="$2"
      grace=90
      failures=0
      while :; do
        sleep 10
        if [ "$(systemctl show --property=ActiveState --value "$unit")" != active ]; then
          failures=0
          continue
        fi
        started="$(systemctl show --property=ActiveEnterTimestampMonotonic --value "$unit")"
        read -r uptime _ < /proc/uptime
        if [ $((''${uptime%.*} - started / 1000000)) -lt "$grace" ]; then
          failures=0
          continue
        fi
        if curl --fail --silent --show-error --output /dev/null --max-time 10 "$url"; then
          failures=0
          continue
        fi
        failures=$((failures + 1))
        echo "agentsplit-watchdog: $unit did not answer $url ($failures of 3)" >&2
        if [ "$failures" -ge 3 ]; then
          echo "agentsplit-watchdog: restarting $unit" >&2
          failures=0
          systemctl restart "$unit" || true
        fi
      done
    '';
  };
  watchdog = unit: url: {
    description = "Restart ${unit} when it does not answer";
    wantedBy = [ "multi-user.target" ];
    startLimitIntervalSec = 0;
    serviceConfig = {
      ExecStart = "${lib.getExe watchdogScript} ${unit} ${url}";
      Restart = "always";
      RestartSec = 5;
      # It must still run when memory is short: that is when it is needed.
      MemoryMin = "8M";
      OOMScoreAdjust = -900;
      NoNewPrivileges = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
    };
  };
in
{
  options.services.agentsplit = {
    enable = lib.mkEnableOption "the AgentSplit server";

    package = lib.mkOption {
      type = lib.types.package;
      description = "The AgentSplit build (nix/package.nix).";
    };

    environmentFile = lib.mkOption {
      type = lib.types.str;
      default = "/etc/agentsplit/agentsplit.env";
      description = ''
        Root-only file of the server's settings and secrets: BASE_URL,
        BETTER_AUTH_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, the S3_UPLOAD_*
        settings and the optional ones (DEPLOYMENT.md). A string, so the file
        never enters the Nix store. The server does not start without it.
      '';
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 3000;
      description = "The loopback port of the server. Only the tunnel connector reaches it.";
    };

    database = lib.mkOption {
      type = lib.types.str;
      default = "agentsplit";
      description = "The database and its owner role. The server connects as this role with peer authentication.";
    };

    memoryMax = lib.mkOption {
      type = lib.types.str;
      default = "768M";
      description = "The memory limit of the server. Above it, the kernel stops the server and systemd starts it again.";
    };

    databasePoolSize = lib.mkOption {
      type = lib.types.ints.positive;
      default = 10;
      description = "The size of the server's database pool (DATABASE_POOL_SIZE). It must fit in PostgreSQL's max_connections.";
    };

    cpuQuota = lib.mkOption {
      type = lib.types.str;
      default = "150%";
      description = "The CPU limit of the server, where 100% is one CPU.";
    };

    backup = {
      enable = lib.mkEnableOption "dumps of the database into a local directory" // {
        default = true;
      };
      directory = lib.mkOption {
        type = lib.types.str;
        default = "/var/backup/agentsplit";
        description = "Where the dumps go. The group `agentsplit-backup` can read them.";
      };
      onCalendar = lib.mkOption {
        type = lib.types.str;
        # Away from minute 7, when the hourly job runs.
        default = "*-*-* *:37:00";
        description = "When a dump runs (systemd calendar format).";
      };
      maxAgeMinutes = lib.mkOption {
        type = lib.types.ints.positive;
        default = 150;
        description = "The age of the newest dump at which `agentsplit-latest-dump` fails.";
      };
      keepDays = lib.mkOption {
        type = lib.types.ints.positive;
        default = 3;
        description = "How long dumps stay in the directory.";
      };
    };

    tunnel = {
      enable = lib.mkEnableOption "the Cloudflare Tunnel connector";
      environmentFile = lib.mkOption {
        type = lib.types.str;
        default = "/etc/agentsplit/cloudflared.env";
        description = ''
          Root-only file with TUNNEL_TOKEN, the token of a remotely managed
          tunnel. Cloudflare holds the tunnel's routes (DEPLOYMENT.md).
        '';
      };
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        assertions = [
          {
            # The pool, the dump, one admin session and the 3 superuser slots.
            assertion = cfg.databasePoolSize + 5 <= config.services.postgresql.settings.max_connections or 100;
            message = "services.agentsplit.databasePoolSize does not fit in services.postgresql.settings.max_connections.";
          }
        ];

        # As the server: a changed PostgreSQL restarts after the activation, not stopped before it.
        systemd.services.postgresql.stopIfChanged = false;
        # As the server: it never gives up.
        systemd.services.postgresql.unitConfig.StartLimitIntervalSec = lib.mkForce 0;
        systemd.services.postgresql.serviceConfig.RestartSec = lib.mkForce 1;

        systemd.services.agentsplit-watchdog = watchdog "agentsplit.service" "http://127.0.0.1:${toString cfg.port}/api/health";
        services.postgresql = {
          enable = true;
          # The major version fixes the data format; change it only with a dump and restore.
          package = pkgs.postgresql_18;
          # The Unix socket only.
          enableTCPIP = false;
          ensureDatabases = [ cfg.database ];
          ensureUsers = [
            {
              name = cfg.database;
              ensureDBOwnership = true;
            }
          ];
          # Peer authentication: the server's system user name is its role.
          authentication = lib.mkForce ''
            local all postgres peer
            local ${cfg.database} ${cfg.database} peer
          '';
          # The history timestamps need UTC, as in the dev shell and the image.
          settings.timezone = "UTC";
        };

        systemd.services.agentsplit = {
          description = "AgentSplit server";
          wantedBy = [ "multi-user.target" ];
          # A changed server restarts after the activation, not stopped before it: the gap is the restart alone
          # (2026-11-17: stopped from 09:44:36 to 09:45:10 during an update).
          stopIfChanged = false;
          # Not `requires`: a database that fails to start would leave the server stopped for good.
          # Wait for postgresql.target so postgresql-setup.service finishes creating the database and role first.
          after = [
            "postgresql.target"
            "network-online.target"
          ];
          wants = [
            "postgresql.service"
            "network-online.target"
          ];
          environment = {
            DATABASE_URL = "postgresql://${cfg.database}@/${cfg.database}?host=/run/postgresql";
            HOST = "127.0.0.1";
            PORT = toString cfg.port;
            DATABASE_POOL_SIZE = toString cfg.databasePoolSize;
            # Bun caches large transpiled files under the home folder; the bundle needs no cache.
            BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
          };
          # It never gives up: after a limit on starts, the site would stay down until a person came.
          startLimitIntervalSec = 0;
          serviceConfig = hardening // {
            Type = "exec";
            User = cfg.database;
            # The settings of the file override `environment` above.
            EnvironmentFile = [ cfg.environmentFile "-/etc/agentsplit/decoys.env" ];
            StateDirectory = "agentsplit-decoys";
            StateDirectoryMode = "0700";
            ExecStart = lib.getExe cfg.package;
            # A clean exit too.
            Restart = "always";
            RestartSec = 5;
            # The server stops in 25 seconds (src/server/main/server.ts).
            TimeoutStopSec = 30;
            RestrictAddressFamilies = [
              "AF_UNIX"
              "AF_INET"
              "AF_INET6"
            ];
            # No MemoryHigh: below MemoryMax it slows a server that leaks instead of stopping it, and the
            # server read its own code from the disk again and again without an answer (2026-11-24).
            MemoryMax = cfg.memoryMax;
            MemorySwapMax = "32M";
            CPUQuota = cfg.cpuQuota;
            TasksMax = 128;
            # When memory runs out, the kernel stops the server before
            # PostgreSQL, Tailscale or the journal, and systemd starts it again.
            OOMScoreAdjust = 500;
          };
        };
      }

      (lib.mkIf cfg.backup.enable {
        users.groups.agentsplit-backup = { };
        # The dev box pulls the dumps as this user over Tailscale SSH. It reads
        # the dumps and nothing else: peer authentication gives it no database role.
        users.users.agentsplit-backup = {
          isSystemUser = true;
          group = "agentsplit-backup";
          shell = pkgs.bashInteractive;
          home = "/var/empty";
        };
        # Such a pull can end before systemd has started its login session. The
        # session's scope then fails with no process left to hold, and it stayed
        # in `systemctl --failed`, where it hid real failures. A failed session
        # scope is now dropped like one that ended; the journal keeps its line.
        systemd.units."session-.scope" = {
          overrideStrategy = "asDropin";
          text = ''
            [Unit]
            CollectMode=inactive-or-failed
          '';
        };
        # On every PATH, also of non-login SSH commands. Only the group reads the dumps.
        environment.systemPackages = [
          latestDump
          deleteAccount
          protectOauthTokens
          seedReviewer
        ];
        systemd.tmpfiles.settings.agentsplit-backup.${cfg.backup.directory}.d = {
          user = "postgres";
          group = "agentsplit-backup";
          # setgid, so each dump belongs to the group.
          mode = "2750";
        };
        systemd.services.agentsplit-db-dump = {
          description = "Dump the AgentSplit database";
          requires = [ "postgresql.service" ];
          after = [ "postgresql.service" ];
          serviceConfig = removeAttrs hardening [ "DynamicUser" ] // {
            Type = "oneshot";
            User = "postgres";
            UMask = "0027";
            ExecStart = lib.getExe dumpScript;
            ReadWritePaths = [ cfg.backup.directory ];
            # The database socket is a file, which a private network still reaches.
            PrivateNetwork = true;
            RestrictAddressFamilies = [ "AF_UNIX" ];
            Nice = 10;
            IOSchedulingClass = "idle";
            OOMScoreAdjust = 600;
          };
        };
        systemd.timers.agentsplit-db-dump = {
          wantedBy = [ "timers.target" ];
          timerConfig = {
            OnCalendar = cfg.backup.onCalendar;
            Persistent = true;
          };
        };
      })

      (lib.mkIf cfg.tunnel.enable {
        # /ready answers 200 while the connector has a connection to Cloudflare.
        systemd.services.agentsplit-tunnel-watchdog = watchdog "agentsplit-tunnel.service" "http://127.0.0.1:20241/ready";
        systemd.services.agentsplit-tunnel = {
          startLimitIntervalSec = 0;
          environment.TUNNEL_METRICS = "127.0.0.1:20241";
          description = "Cloudflare Tunnel connector for AgentSplit";
          wantedBy = [ "multi-user.target" ];
          # As the server: restarted after the activation, not stopped before it.
          stopIfChanged = false;
          after = [
            "network-online.target"
            "dhcpcd.service"
          ];
          wants = [ "network-online.target" ];
          serviceConfig = hardening // {
            Type = "notify";
            EnvironmentFile = cfg.tunnel.environmentFile;
            ExecStartPre = lib.getExe waitTunnelNetwork;
            # TUNNEL_TOKEN comes from the file. Cloudflare updates cloudflared
            # through the flake, never in place.
            ExecStart = "${lib.getExe pkgs.cloudflared} tunnel --no-autoupdate run";
            Restart = "always";
            RestartSec = 5;
            RestrictAddressFamilies = [
              "AF_UNIX"
              "AF_INET"
              "AF_INET6"
              "AF_NETLINK"
            ];
            MemoryMax = "128M";
            TasksMax = 64;
            # Second after the server: it restarts in seconds.
            OOMScoreAdjust = 300;
          };
        };
      })
    ]
  );
}
