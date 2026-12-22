// An IPv6-only host could not reach Sign in with Apple, whose servers have IPv4 addresses only:
// each Apple sign-in hung about two minutes and failed, and no test saw it. check-egress runs on
// the host after each deploy and settings change, directly to Apple or through the relay. A fake
// ssh runs the probe with the settings of a local file, as systemd reads them for the service, and
// a fake curl answers for Apple and the relay, so no case reaches a host.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'nix', 'check-egress.sh')
const RELAY_SECRET = 'relay-secret-0123456789-0123456789'
const APPLE = 'APPLE_TEAM_ID=TEAMID0000\n'
const RELAYED = `${APPLE}APPLE_PROXY_URL=https://relay.example\nAPPLE_PROXY_SECRET="${RELAY_SECRET}"\n`

/** The variables of a settings file, as systemd's EnvironmentFile= reads the simple lines that the tests use. */
const variables = (settings: string) =>
  settings
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && line.includes('='))
    .map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim().replace(/^"(.*)"$/, '$1')] as const)

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * Runs the check against a fake host. `settings`: the host's settings file, or null when it cannot be
 * read. `curl`: how the probe ends. `drops`: ssh fails after the probe; `down`: ssh cannot connect.
 */
const check = (data: { settings: string | null; curl?: 'answers' | 'times out' | 'refuses' | 'fails' | 'serves a page' | 'has no keys'; drops?: boolean; down?: boolean }) => {
  const bin = mkdtempSync(join(tmpdir(), 'check-egress-'))
  const calls = join(bin, 'calls')
  const env = join(bin, 'settings.sh')
  writeFileSync(calls, '')
  if (data.settings !== null) writeFileSync(env, variables(data.settings).map(([name, value]) => `export ${name}=${quoted(value)}\n`).join(''))
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
printf 'ssh %s\\n' "$*" >> '${calls}'
for last; do :; done
${data.down ? 'exit 255' : ''}
case "$last" in
  'systemd-run '*' --pipe '*' -p EnvironmentFile=/etc/agentsplit/agentsplit.env sh -s') ;;
  *) exit 1 ;;
esac
case "$last" in
  *' --wait '*) ;;
  *) exit 1 ;;
esac
[ -f '${env}' ] || exit 1
. '${env}'
sh -s
${data.drops ? 'exit 255' : 'exit $?'}
`,
  )
  const answer = {
    answers: { code: 200, exit: 0, body: '{"keys":[{"kid":"key-1"}]}' },
    'serves a page': { code: 200, exit: 0, body: '<!doctype html><title>AgentSplit</title>' },
    'has no keys': { code: 200, exit: 0, body: '{"keys":[]}' },
    refuses: { code: 403, exit: 0, body: '' },
    fails: { code: 500, exit: 0, body: '' },
    'times out': { code: 0, exit: 28, body: '' },
  }[data.curl ?? 'answers']
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
printf 'args %s\\n' "$*" >> '${calls}'
case " $* " in *' -H @- '*) printf 'stdin %s\\n' "$(cat)" >> '${calls}' ;; esac
out=/dev/null prev=
for arg; do [ "$prev" = -o ] && out=$arg; prev=$arg; done
[ ${answer.exit} = 0 ] && printf '%s' ${quoted(answer.body)} > "$out"
case " $* " in *' -w '*) [ ${answer.exit} = 0 ] && printf '${answer.code}' ;; esac
exit ${answer.exit}
`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  chmodSync(join(bin, 'curl'), 0o755)
  const result = spawnSync('sh', [SCRIPT, 'root@app-host'], { encoding: 'utf8', env: { PATH: `${bin}:${process.env['PATH'] ?? ''}` } })
  const lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
  rmSync(bin, { recursive: true })
  return {
    status: result.status,
    stderr: result.stderr,
    ssh: lines.filter((line) => line.startsWith('ssh ')).map((line) => line.slice(4)),
    args: lines.filter((line) => line.startsWith('args ')).map((line) => line.slice(5)),
    stdin: lines.filter((line) => line.startsWith('stdin ')).map((line) => line.slice(6)),
  }
}

describe('check-egress without a relay', () => {
  it('fails when a host with Apple settings cannot reach Apple', () => {
    const result = check({ settings: APPLE, curl: 'times out' })
    expect(result).toMatchObject({ status: 1, args: [expect.stringContaining('https://appleid.apple.com/auth/keys')] })
    expect(result.stderr).toContain('root@app-host cannot reach Sign in with Apple')
  })

  it('passes when the host reaches Apple, also with a quoted value', () => {
    expect(check({ settings: APPLE })).toMatchObject({ status: 0, args: [expect.stringMatching(/ --max-time 10 .*https:\/\/appleid\.apple\.com\/auth\/keys$/)] })
    expect(check({ settings: 'APPLE_TEAM_ID="TEAMID0000"\n' })).toMatchObject({ status: 0, args: [expect.stringContaining('appleid.apple.com')] })
  })

  // The server reads an empty value as no Apple, as agentsplit.env.example ships it.
  it.each(['', 'BASE_URL=https://example.com\n', 'APPLE_TEAM_ID=\n', 'APPLE_TEAM_ID=""\n', '# APPLE_TEAM_ID=TEAMID0000\n'])('skips Apple for settings %j', (settings) => {
    expect(check({ settings, curl: 'times out' })).toMatchObject({ status: 0, args: [] })
  })
})

describe('check-egress through the relay', () => {
  it('asks the relay for Apple keys, with the secret on stdin and never in the arguments, and never asks Apple directly', () => {
    const result = check({ settings: RELAYED })
    expect(result).toMatchObject({ status: 0, args: [expect.stringContaining('https://relay.example/auth/keys')] })
    expect(result.stdin).toEqual([`x-apple-relay-secret: ${RELAY_SECRET}`])
    expect(result.args.join(' ')).not.toContain(RELAY_SECRET)
    expect(result.args.join(' ')).not.toContain('appleid.apple.com')
    expect(result.stderr).not.toContain(RELAY_SECRET)
  })

  // A redirect would carry the secret to another host, and http would send it in clear text.
  it('sends the secret only over https, within the time limit, and follows no redirect', () => {
    const [args] = check({ settings: RELAYED }).args
    expect(args).toContain(' --max-time 10 ')
    expect(args).toContain(' --proto =https ')
    expect(args).toContain(' --globoff ')
    expect(args).toMatch(/ -- https:\/\/relay\.example\/auth\/keys$/)
    expect(args).not.toMatch(/(^| )(-L|--location)( |$)/)
  })

  // An APPLE_PROXY_URL that names another site, such as the app itself, can answer 200 with a page.
  it.each(['serves a page', 'has no keys'] as const)('fails when the relay answers 200 but %s', (curl) => {
    expect(check({ settings: RELAYED, curl })).toMatchObject({ status: 1, stderr: expect.stringContaining("the Apple relay did not answer with Apple's keys") })
  })

  // The server takes the origin of APPLE_PROXY_URL, so a trailing slash works there and must work here.
  it('asks the same URL when APPLE_PROXY_URL ends with a slash', () => {
    expect(check({ settings: RELAYED.replace('https://relay.example\n', 'https://relay.example/\n') })).toMatchObject({
      status: 0,
      args: [expect.stringMatching(/ https:\/\/relay\.example\/auth\/keys$/)],
    })
  })

  it('says whether the relay is unreachable, refuses the secret, or answers something else', () => {
    expect(check({ settings: RELAYED, curl: 'times out' })).toMatchObject({ status: 1, stderr: expect.stringContaining('cannot reach Sign in with Apple') })
    expect(check({ settings: RELAYED, curl: 'refuses' })).toMatchObject({ status: 1, stderr: expect.stringContaining('the Apple relay refused APPLE_PROXY_SECRET') })
    expect(check({ settings: RELAYED, curl: 'fails' })).toMatchObject({ status: 1, stderr: expect.stringContaining('the relay answered HTTP 500') })
  })
})

describe('check-egress on a host it cannot check', () => {
  it('fails, and never passes, when it cannot read the settings or reach the host', () => {
    expect(check({ settings: null })).toMatchObject({ status: 1, stderr: expect.stringContaining('the check could not run on root@app-host'), args: [] })
    expect(check({ settings: APPLE, down: true })).toMatchObject({ status: 1, stderr: expect.stringContaining('the connection to root@app-host failed'), args: [] })
  })

  it('says that the connection failed, not that Apple is unreachable, when ssh drops during the probe', () => {
    const result = check({ settings: APPLE, drops: true })
    expect(result).toMatchObject({ status: 1 })
    expect(result.stderr).toContain('the connection to root@app-host failed during the check')
  })

  it('bounds the ssh probe with keepalives so a dropped network cannot hang the deploy', () => {
    const result = check({ settings: APPLE })
    expect(result.status).toBe(0)
    expect(result.ssh[0]).toContain('-o BatchMode=yes')
    expect(result.ssh[0]).toContain('-o ConnectTimeout=15')
    expect(result.ssh[0]).toContain('-o ServerAliveInterval=10')
    expect(result.ssh[0]).toContain('-o ServerAliveCountMax=3')
  })
})
