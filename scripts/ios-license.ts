import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Check the bundle after packaging and again before signing, including builds from Xcode.
export function verifyLicense(app: string): void {
  const file = join(app, 'LICENSE.txt')
  if (!existsSync(file)) throw new Error('The app has no LICENSE.txt.')
  if (!readFileSync(file).equals(execFileSync('git', ['show', 'HEAD:LICENSE']))) {
    throw new Error('The app license differs from LICENSE. Regenerate the iOS resources and rebuild.')
  }
}
