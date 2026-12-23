// During a host update, switch-to-configuration restarts dhcpcd and
// agentsplit-tunnel together. dhcpcd can report active before the IPv4 lease
// and routes reach the DNS resolver, making cloudflared exit 1 on its initial
// SRV lookup and fail the activation. wait-tunnel-network.sh waits until the
// resolver answers the SRV query directly (bypassing nscd) and, when IPv6
// edge connections are required, until a default IPv6 route exists.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'nix', 'wait-tunnel-network.sh')

const run = (data: {
  digBehavior: string
  ipBehavior?: string
  sleepBehavior?: string
  timeoutBehavior?: string
  edgeIpVersion?: string
}) => {
  const bin = mkdtempSync(join(tmpdir(), 'wait-tunnel-network-'))
  const calls = join(bin, 'calls')
  const count = join(bin, 'dig-count')
  const ipCount = join(bin, 'ip-count')
  writeFileSync(calls, '')
  writeFileSync(count, '0')
  writeFileSync(ipCount, '0')

  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  fake('sleep', data.sleepBehavior ?? 'exit 0')
  fake('timeout', data.timeoutBehavior ?? 'shift\nexec "$@"')
  fake(
    'dig',
    `n=$(cat '${count}')
n=$((n + 1))
echo "$n" > '${count}'
${data.digBehavior}`,
  )
  fake(
    'ip',
    `n=$(cat '${ipCount}')
n=$((n + 1))
echo "$n" > '${ipCount}'
${data.ipBehavior ?? "echo 'default via fe80::1 dev ens4'"}`,
  )

  const env: Record<string, string> = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  if (data.edgeIpVersion !== undefined) {
    env['TUNNEL_EDGE_IP_VERSION'] = data.edgeIpVersion
  }

  const result = spawnSync('bash', ['-euo', 'pipefail', SCRIPT], { encoding: 'utf8', env })
  const recorded = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
  rmSync(bin, { recursive: true })
  return { status: result.status, stderr: result.stderr, calls: recorded }
}

describe('wait-tunnel-network', () => {
  it('retries past transient DNS network-unreachable errors and succeeds once SRV answers', () => {
    const result = run({
      digBehavior: `if [ "$n" -lt 3 ]; then
        echo ';; connection timed out; no servers could be reached'
        exit 9
      fi
      echo '1 1 7844 region1.v2.argotunnel.com.'`,
    })
    expect(result.status).toBe(0)
    expect(result.calls.filter((line) => line.startsWith('dig '))).toEqual([
      'dig +short +time=1 +tries=1 SRV _v2-origintunneld._tcp.argotunnel.com',
      'dig +short +time=1 +tries=1 SRV _v2-origintunneld._tcp.argotunnel.com',
      'dig +short +time=1 +tries=1 SRV _v2-origintunneld._tcp.argotunnel.com',
    ])
    expect(result.calls.filter((line) => line.startsWith('sleep '))).toHaveLength(2)
  })

  it('waits for a default IPv6 route when TUNNEL_EDGE_IP_VERSION is 6', () => {
    const result = run({
      edgeIpVersion: '6',
      ipBehavior: `if [ "$n" -lt 2 ]; then exit 0; fi
      echo 'default via fe80::1 dev ens4'`,
      digBehavior: `echo '1 1 7844 region1.v2.argotunnel.com.'`,
    })
    expect(result.status).toBe(0)
    expect(result.calls.filter((line) => line.startsWith('ip '))).toHaveLength(2)
    expect(result.calls.filter((line) => line.startsWith('dig '))).toHaveLength(1)
    expect(result.calls.filter((line) => line.startsWith('sleep '))).toHaveLength(1)
  })

  // dig asks each server of resolv.conf in turn, and glibc reads up to three. A server that never answers
  // takes its +time and some milliseconds more. The fakes add up the time that each call would take.
  const withSilentServers = (data: { silent: number; then: string }) => {
    const clock = join(mkdtempSync(join(tmpdir(), 'wait-tunnel-clock-')), 'milliseconds')
    writeFileSync(clock, '0')
    const result = run({
      digBehavior: `for arg in "$@"; do case "$arg" in +time=*) echo $(( $(cat '${clock}') + (\${arg#+time=} * 1000 + 10) * ${data.silent} )) > '${clock}' ;; esac; done
      ${data.then}`,
      sleepBehavior: `echo $(( $(cat '${clock}') + $1 * 1000 )) > '${clock}'`,
      timeoutBehavior: `limit=$(( $1 * 1000 )); shift; before=$(cat '${clock}'); out=$("$@"); code=$?
      if [ $(( $(cat '${clock}') - before )) -gt "$limit" ]; then echo $((before + limit)) > '${clock}'; exit 124; fi
      echo "$out"; exit $code`,
    })
    const seconds = Number(readFileSync(clock, 'utf8')) / 1000
    rmSync(dirname(clock), { recursive: true })
    return { ...result, seconds }
  }

  // systemd stops a start after 90 seconds.
  it.each([1, 2, 3])('gives up before systemd does when %i DNS servers never answer', (silent) => {
    const result = withSilentServers({ silent, then: 'exit 9' })
    expect(result.status).toBe(1)
    expect(result.seconds).toBeGreaterThan(30)
    expect(result.seconds).toBeLessThan(80)
  })

  it('hears the third DNS server when the first two never answer', () => {
    const result = withSilentServers({ silent: 2, then: `echo '1 1 7844 region1.v2.argotunnel.com.'` })
    expect(result.status).toBe(0)
    expect(result.calls.filter((line) => line.startsWith('dig '))).toHaveLength(1)
  })

  it('fails cleanly with a diagnostic message if DNS never returns a valid SRV record', () => {
    const result = run({
      digBehavior: `echo ';; communications error to 169.254.169.254#53: network unreachable'`,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('_v2-origintunneld._tcp.argotunnel.com')
    expect(result.calls.filter((line) => line.startsWith('dig '))).toHaveLength(20)
    expect(result.calls.filter((line) => line.startsWith('sleep '))).toHaveLength(19)
  })
})
