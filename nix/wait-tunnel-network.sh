# Wait for the host's DNS resolver and route before cloudflared starts.
# During a host update, switch-to-configuration can restart dhcpcd and
# agentsplit-tunnel together; dhcpcd can finish before the IPv4 lease and
# routes reach the DNS resolver, making cloudflared exit 1 on its first SRV
# lookup and fail the activation. Querying the SRV record directly with dig
# bypasses nscd.
#
# systemd stops a start after 90 seconds. dig asks every server of resolv.conf
# in turn, and resolv.conf names up to three. A silent one takes a little more
# than the second that dig waits, so the third needs a limit above 2 seconds.
# `timeout` bounds the whole query: an attempt takes at most 3 seconds and the
# pause 1, and all of them 79.
attempts=20
record="_v2-origintunneld._tcp.argotunnel.com"

route_ready() {
  if [ "${TUNNEL_EDGE_IP_VERSION:-}" = "6" ]; then
    [ -n "$(ip -6 route show default 2>/dev/null)" ]
  fi
}

dns_ready() {
  local out
  out="$(timeout 3 dig +short +time=1 +tries=1 SRV "$record" 2>/dev/null)" || return 1
  printf '%s\n' "$out" | grep -qE '^[0-9]+ [0-9]+ [0-9]+ '
}

i=0
while [ "$i" -lt "$attempts" ]; do
  if route_ready && dns_ready; then
    exit 0
  fi
  i=$((i + 1))
  if [ "$i" -lt "$attempts" ]; then
    sleep 1
  fi
done

echo "agentsplit-tunnel: network or DNS not ready for $record after $attempts attempts" >&2
exit 1
