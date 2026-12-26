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
    expect(result.ssh).toEqual([
      `ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 ${data.host} nixos-version --configuration-revision`,
    ])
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

  // When switch-to-configuration restarts dhcpcd and tailscaled, an SSH poll without
  // keepalives hangs forever. With ServerAliveInterval and ServerAliveCountMax, the
  // dead session exits 255 and the poll loop reconnects until activation finishes.
  it('bounds SSH calls with keepalives and recovers when activation drops the connection', () => {
    const bin = mkdtempSync(join(tmpdir(), 'deploy-host-drop-'))
    const calls = join(bin, 'calls')
    const polls = join(bin, 'polls')
    const drops = join(bin, 'drops')
    const nixSshOpts = join(bin, 'nix-sshopts')
    const fakeEgress = join(bin, 'check-egress.sh')
    const scriptCopy = join(bin, 'deploy-host.sh')
    const realSleep = spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim()
    expect(realSleep).toBeTruthy()
    writeFileSync(calls, '')
    writeFileSync(polls, '0')
    writeFileSync(drops, '')
    writeFileSync(fakeEgress, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeEgress, 0o755)
    writeFileSync(
      scriptCopy,
      readFileSync(SCRIPT, 'utf8')
        .replace('@hostNixpkgs@', 'github:NixOS/nixpkgs/nixos-26.11')
        .replace('@checkEgress@', fakeEgress),
    )

    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    fake('sleep', 'exit 0')
    fake(
      'git',
      `case "$1" in
        rev-parse) echo '${process.cwd()}' ;;
        fetch|cat-file) exit 0 ;;
        *) exit 1 ;;
      esac`,
    )
    fake(
      'nix',
      `case "$1" in
        eval)
          case "$*" in
            *hostPlatform.system*) echo 'x86_64-linux' ;;
            *) echo '/nix/store/fake-system.drv' ;;
          esac
          ;;
        config)
          case "$3" in
            system) echo 'x86_64-linux' ;;
            extra-platforms|builders) echo '' ;;
          esac
          ;;
        build) echo '/nix/store/fake-system' ;;
        copy) printf '%s' "\${NIX_SSHOPTS-}" > '${nixSshOpts}' ;;
        *) exit 1 ;;
      esac`,
    )
    fake(
      'ssh',
      `has_interval=0
has_count=0
prev=""
for arg in "$@"; do
  case "$arg" in
    ServerAliveInterval=[1-9]*) [ "$prev" = "-o" ] && has_interval=1 ;;
    ServerAliveCountMax=[1-9]*) [ "$prev" = "-o" ] && has_count=1 ;;
    -oServerAliveInterval=[1-9]*) has_interval=1 ;;
    -oServerAliveCountMax=[1-9]*) has_count=1 ;;
  esac
  prev="$arg"
done
cmd="$*"
case "$cmd" in
  *'nixos-version --configuration-revision'*) echo 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' ;;
  *'readlink -f /run/current-system /nix/var/nix/profiles/system'*) printf '/nix/store/old\\n/nix/store/old\\n' ;;
  *'ActiveState --value agentsplit-deploy-test'*)
    n=$(cat '${polls}')
    n=$((n + 1))
    echo "$n" > '${polls}'
    if [ "$n" -eq 1 ]; then
      if [ "$has_interval" -eq 0 ] || [ "$has_count" -eq 0 ]; then
        '${realSleep}' 5
        exit 255
      fi
      exit 255
    elif [ "$n" -eq 2 ]; then
      echo 'activating'
    else
      echo 'active'
    fi
    ;;
  *'ActiveState --value agentsplit-deploy-boot'*) echo 'active' ;;
  *'InvocationID'* | *'Result --value'* | *'journalctl'*)
    # The session drops once for each of these reads, and the next one answers.
    if ! grep -qxF -- "$cmd" '${drops}'; then
      printf '%s\\n' "$cmd" >> '${drops}'
      exit 255
    fi
    case "$cmd" in *'InvocationID'*) echo 'inv-1234' ;; *'journalctl'*) echo 'the log of the activation' ;; *) echo 'success' ;; esac
    ;;
  *'readlink /run/booted-system/kernel'*) printf '/k\\n/i\\n/m\\n' ;;
  *'readlink /nix/store/fake-system/kernel'*) printf '/k\\n/i\\n/m\\n' ;;
  *) exit 0 ;;
esac`,
    )

    const result = spawnSync('bash', ['-euo', 'pipefail', scriptCopy, '--update', 'root@env-host'], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env['PATH'] ?? ''}` },
      timeout: 20_000,
    })
    const recorded = readFileSync(calls, 'utf8')
    const copiedSshOpts = readFileSync(nixSshOpts, 'utf8')
    rmSync(bin, { recursive: true })

    expect(result.signal).toBeNull()
    expect(result.status).toBe(0)
    expect(copiedSshOpts).toContain('ServerAliveInterval=10')
    expect(copiedSshOpts).toContain('ServerAliveCountMax=3')
    expect(recorded).toContain('ActiveState --value agentsplit-deploy-test')
    // The log of the activation is read by its invocation, so a dropped read must not leave that empty.
    expect(recorded).toContain('_SYSTEMD_INVOCATION_ID=inv-1234')
    expect(recorded).not.toMatch(/_SYSTEMD_INVOCATION_ID=$/m)
    // Both activations, test and boot, show their log, also the one whose read dropped.
    expect(result.stdout.match(/^the log of the activation$/gm)).toHaveLength(2)
    expect(recorded).toContain('nix-env --profile /nix/var/nix/profiles/system --set /nix/store/fake-system')
  }, 30_000)
})
