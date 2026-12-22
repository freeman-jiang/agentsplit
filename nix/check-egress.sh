#!/bin/sh
# check-egress <user@host>: checks, from the host, each outbound dependency that its settings turn on.
# deploy-host runs it before the new system becomes the boot default. Run it also after each change
# to /etc/agentsplit/agentsplit.env. Sign in with Apple has IPv4 addresses only, so a host with
# IPv6-only egress reaches it through a relay (APPLE_PROXY_URL); DEPLOYMENT.md ("Sign in with
# Apple from an IPv6-only host") has the details. systemd reads the settings file, as for the service, so the probe sees
# the values that the server gets. The relay secret goes to curl on stdin, never in its arguments.
set -eu
target="${1:?usage: nix/check-egress.sh <user@host>}"

# The probe exits 10 when it cannot reach Apple or the relay, 11 when the relay refuses the
# secret, and 12 for another answer of the relay, also an HTTP 200 without Apple's keys. The server
# checks APPLE_PROXY_URL when it starts; curl sends the secret only over https, without redirects.
result=0
ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 "$target" \
  'systemd-run --quiet --pipe --wait --collect --setenv=PATH=/run/current-system/sw/bin -p EnvironmentFile=/etc/agentsplit/agentsplit.env sh -s' <<'PROBE' || result=$?
if [ -z "${APPLE_TEAM_ID:-}" ]; then exit 0; fi
if [ -z "${APPLE_PROXY_URL:-}" ]; then
  curl -fsS -o /dev/null --max-time 10 https://appleid.apple.com/auth/keys || exit 10
  exit 0
fi
keys=$(mktemp) || exit 1
trap 'rm -f "$keys"' EXIT
code=$(printf 'x-apple-relay-secret: %s\n' "${APPLE_PROXY_SECRET:-}" |
  curl -sS -o "$keys" -w '%{http_code}' --max-time 10 --proto =https --globoff -H @- -- "${APPLE_PROXY_URL%/}/auth/keys") || exit 10
case "$code" in
  200)
    jq -e '.keys | type == "array" and length > 0' "$keys" >/dev/null && exit 0
    echo "the relay answered HTTP 200 without Apple's keys" >&2
    exit 12
    ;;
  403) exit 11 ;;
  *) echo "the relay answered HTTP $code" >&2; exit 12 ;;
esac
PROBE

case "$result" in
  0) echo "check-egress: $target reaches the outbound dependencies that its settings turn on" ;;
  255) echo "check-egress: the connection to $target failed during the check. Run it again." >&2; exit 1 ;;
  10) echo "check-egress: $target cannot reach Sign in with Apple (appleid.apple.com, or the relay in APPLE_PROXY_URL), so Sign in with Apple fails. See DEPLOYMENT.md, \"Sign in with Apple from an IPv6-only host\"." >&2; exit 1 ;;
  11) echo "check-egress: the Apple relay refused APPLE_PROXY_SECRET (HTTP 403), so Sign in with Apple fails. Copy the settings again." >&2; exit 1 ;;
  12) echo "check-egress: the Apple relay did not answer with Apple's keys, so Sign in with Apple fails." >&2; exit 1 ;;
  *) echo "check-egress: the check could not run on $target (exit $result): is /etc/agentsplit/agentsplit.env there?" >&2; exit 1 ;;
esac
