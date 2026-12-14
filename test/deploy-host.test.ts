// deploy-host has no default target, because the host's name is private: a
// deploy goes to the host that the caller names, or nowhere. Fake git and ssh
// record each call, so no case reaches a real host.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'nix', 'deploy-host.sh')

const run = (data: { args: ReadonlyArray<string>; target?: string }) => {
  const bin = mkdtempSync(join(tmpdir(), 'deploy-host-'))
  const calls = join(bin, 'calls')
  writeFileSync(calls, '')
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  // `--update` asks the host for its commit; an empty answer stops the script before any build.
  fake('git', `case "$1" in rev-parse) echo '${process.cwd()}' ;; fetch) ;; *) exit 1 ;; esac`)
  fake('ssh', '')
  const env = { PATH: `${bin}:${process.env['PATH'] ?? ''}`, ...(data.target === undefined ? {} : { AGENTSPLIT_DEPLOY_TARGET: data.target }) }
  const result = spawnSync('bash', ['-euo', 'pipefail', SCRIPT, ...data.args], { encoding: 'utf8', env })
  const recorded = readFileSync(calls, 'utf8')
  rmSync(bin, { recursive: true })
  return { status: result.status, stderr: result.stderr, calls: recorded, ssh: recorded.split('\n').filter((line) => line.startsWith('ssh ')) }
}

describe('deploy-host', () => {
  it.each([[[]], [['--update']]])('with no target stops before git or ssh (%j)', (args) => {
    const result = run({ args })
    expect(result.status).toBe(2)
    expect(result.stderr).toBe('deploy-host: name the host: deploy-host [--update] <user@host>, or set AGENTSPLIT_DEPLOY_TARGET.\n')
    expect(result.calls).toBe('')
  })

  it('takes the target from AGENTSPLIT_DEPLOY_TARGET', () => {
    const result = run({ args: ['--update'], target: 'root@env-host' })
    expect(result.ssh).toEqual(['ssh -o ConnectTimeout=15 root@env-host nixos-version --configuration-revision'])
    expect(result.stderr).toContain("deploy-host: root@env-host runs no known commit ('')")
  })

  it('takes the argument over the variable', () => {
    const result = run({ args: ['--update', 'root@arg-host'], target: 'root@env-host' })
    expect(result.ssh).toEqual(['ssh -o ConnectTimeout=15 root@arg-host nixos-version --configuration-revision'])
  })
})
