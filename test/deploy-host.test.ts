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

const USAGE = 'deploy-host: name the host: deploy-host [--update] <user@host>, or set AGENTSPLIT_DEPLOY_TARGET.\n'

describe('deploy-host', () => {
  // Each case stops before git or ssh: a missing, empty, blank or flag-like target, or an argument too many.
  it.each<{ args: ReadonlyArray<string>; target?: string }>([
    { args: [] },
    { args: ['--update'] },
    { args: [''], target: 'root@env-host' },
    { args: ['--update', ''], target: 'root@env-host' },
    { args: ['--update'], target: '   ' },
    { args: ['root@arg host'] },
    { args: ['-oProxyCommand=true'] },
    { args: ['root@arg-host', '--update'] },
    { args: ['--update', '--bad', 'root@arg-host'] },
  ])('refuses $args with target $target', (data) => {
    const result = run(data)
    expect({ status: result.status, stderr: result.stderr, calls: result.calls }).toEqual({ status: 2, stderr: USAGE, calls: '' })
  })

  // --update asks the named host for its commit first; the fake answers none.
  it.each([
    { args: ['--update'], target: 'root@env-host', host: 'root@env-host' },
    { args: ['--update', 'root@arg-host'], target: 'root@env-host', host: 'root@arg-host' },
  ])('updates $host for $args', (data) => {
    const result = run(data)
    expect(result.ssh).toEqual([`ssh -o ConnectTimeout=15 ${data.host} nixos-version --configuration-revision`])
    expect(result.stderr).toContain(`deploy-host: ${data.host} runs no known commit ('')`)
  })

  // Without --update, a deploy checks the checkout before it touches the host, so no ssh runs yet.
  it.each([
    { args: ['root@arg-host'], target: 'root@env-host' },
    { args: [], target: 'root@env-host' },
  ])('deploys, not updates, for $args', (data) => {
    const result = run(data)
    expect(result.calls).toContain('git status --porcelain')
    expect(result.ssh).toEqual([])
  })
})
