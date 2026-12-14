#!/bin/sh
# check-egress <user@host>: checks, from the host, each outbound dependency that its settings turn on.
# The VM's network, not a build, decides whether one answers, so no test on the dev box sees a gap.
# deploy-host runs it before the new system becomes the boot default. Run it also after each change
# to /etc/agentsplit/agentsplit.env. Sign in with Apple has no IPv6 address: without IPv4 egress,
# each Apple sign-in hangs about two minutes and fails.
set -eu
target="${1:?usage: nix/check-egress.sh <user@host>}"
on_host() { ssh -o ConnectTimeout=15 "$target" "$@"; }

# The count of non-empty APPLE_TEAM_ID lines: the server reads an empty value as no Apple
# (src/server/core/config.ts). grep exits 1 for no match and 2 for an unreadable file; only 2 fails,
# and so does a failed connection, so an unreadable or unreachable host never passes.
apple=$(on_host "grep -cE '^[[:space:]]*APPLE_TEAM_ID=[[:space:]]*\"?[^[:space:]\"]' /etc/agentsplit/agentsplit.env; [ \$? -le 1 ]")
if [ "$apple" != 0 ]; then
  probe=0
  on_host 'curl -fsS -o /dev/null --max-time 10 https://appleid.apple.com/auth/keys' || probe=$?
  if [ "$probe" = 255 ]; then
    echo "check-egress: the connection to $target failed during the Apple check. Run it again." >&2
    exit 1
  fi
  if [ "$probe" != 0 ]; then
    echo "check-egress: $target cannot reach appleid.apple.com, so Sign in with Apple fails. Check its IPv4 egress (DEPLOYMENT.md, \"Network, DNS and time on GCE\")." >&2
    exit 1
  fi
fi
echo "check-egress: $target reaches the outbound dependencies that its settings turn on"
