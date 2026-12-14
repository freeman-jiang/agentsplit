// The Linux build copies an asset catalog that a Mac compiled (ios/release/compile-assets). An image
// added to ios/AgentSplit/Assets.xcassets without that compile would be missing from the app, and
// SwiftUI draws nothing in its place, as the Google mark on the sign-in screen would.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { catalogSets, compiledCatalogProblem } from '../scripts/ios-assets'

const root = process.cwd()

it('packages the catalog that is in the tree, compiled on a Mac after its last change, with each of its images', () => {
  expect(catalogSets(root)).toEqual(expect.arrayContaining(['AppIcon', 'Google', 'Mark']))
  expect(compiledCatalogProblem(root)).toBeNull()
})

it('refuses a catalog changed after its compile, and a compiled catalog without one of its images', () => {
  const copy = mkdtempSync(join(tmpdir(), 'ios-assets-'))
  try {
    cpSync(join(root, 'ios/AgentSplit/Assets.xcassets'), join(copy, 'ios/AgentSplit/Assets.xcassets'), { recursive: true })
    cpSync(join(root, 'ios/release/Assets'), join(copy, 'ios/release/Assets'), { recursive: true })
    expect(compiledCatalogProblem(copy)).toBeNull()
    writeFileSync(join(copy, 'ios/release/Assets/Assets.car'), 'AppIcon Mark')
    expect(compiledCatalogProblem(copy)).toContain('lacks Google')
    writeFileSync(join(copy, 'ios/AgentSplit/Assets.xcassets/Google.imageset/google.svg'), '<svg/>')
    expect(compiledCatalogProblem(copy)).toContain('changed after its last compile')
  } finally {
    rmSync(copy, { recursive: true })
  }
})
