// An IPv6-only host could not reach Sign in with Apple, whose servers have IPv4 addresses only:
// each Apple sign-in hung about two minutes and failed, and no test saw it. check-egress runs on
// the host after each deploy and settings change. A fake ssh runs the settings lookup on a local
// file and answers the probe of Apple, so no case reaches a host.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'nix', 'check-egress.sh')
const SETTINGS = '/etc/agentsplit/agentsplit.env'

/**
 * Runs the check against a fake host. `settings`: the host's settings file, or null when it cannot be
 * read. `apple`: how the probe of Apple ends. `down`: ssh cannot connect at all.
 */
const check = (data: { settings: string | null; apple?: 'answers' | 'times out' | 'connection drops'; down?: boolean }) => {
  const bin = mkdtempSync(join(tmpdir(), 'check-egress-'))
  const calls = join(bin, 'calls')
  const settings = join(bin, 'agentsplit.env')
  writeFileSync(calls, '')
  if (data.settings !== null) writeFileSync(settings, data.settings)
  const probe = { answers: 0, 'times out': 28, 'connection drops': 255 }[data.apple ?? 'answers']
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
for last; do :; done
echo "$last" >> '${calls}'
${data.down ? 'exit 255' : ''}
case "$last" in
  *appleid.apple.com*) exit ${probe} ;;
  *grep*) exec sh -c "$(printf '%s' "$last" | sed 's#${SETTINGS}#${settings}#')" ;;
esac
exit 1
`,
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  const result = spawnSync('sh', [SCRIPT, 'root@app-host'], { encoding: 'utf8', env: { PATH: `${bin}:${process.env['PATH'] ?? ''}` } })
  const probed = readFileSync(calls, 'utf8').includes('appleid.apple.com')
  rmSync(bin, { recursive: true })
  return { status: result.status, stderr: result.stderr, probed }
}

describe('check-egress', () => {
  it('fails when a host with Apple settings cannot reach Apple', () => {
    const result = check({ settings: 'APPLE_TEAM_ID=TEAMID0000\n', apple: 'times out' })
    expect(result).toMatchObject({ status: 1, probed: true })
    expect(result.stderr).toContain('root@app-host cannot reach appleid.apple.com, so Sign in with Apple fails')
  })

  it('passes when the host reaches Apple, also with a quoted value', () => {
    expect(check({ settings: 'APPLE_TEAM_ID=TEAMID0000\n' })).toMatchObject({ status: 0, probed: true })
    expect(check({ settings: 'APPLE_TEAM_ID="TEAMID0000"\n' })).toMatchObject({ status: 0, probed: true })
  })

  // The server reads an empty value as no Apple, as agentsplit.env.example ships it.
  it.each(['', 'BASE_URL=https://example.com\n', 'APPLE_TEAM_ID=\n', 'APPLE_TEAM_ID=""\n', '# APPLE_TEAM_ID=TEAMID0000\n'])(
    'skips Apple for settings %j',
    (settings) => {
      expect(check({ settings, apple: 'times out' })).toMatchObject({ status: 0, probed: false })
    },
  )

  it('fails, and never passes, when it cannot read the settings or reach the host', () => {
    expect(check({ settings: null })).toMatchObject({ status: 1, probed: false })
    expect(check({ settings: 'APPLE_TEAM_ID=TEAMID0000\n', down: true })).toMatchObject({ status: 255, probed: false })
  })

  it('says that the connection failed, not that Apple is unreachable, when ssh drops during the probe', () => {
    const result = check({ settings: 'APPLE_TEAM_ID=TEAMID0000\n', apple: 'connection drops' })
    expect(result).toMatchObject({ status: 1, probed: true })
    expect(result.stderr).toContain('the connection to root@app-host failed during the Apple check')
  })
})
