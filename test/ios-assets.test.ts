// The Linux build copies an asset catalog that a Mac compiled (ios/release/compile-assets). An image
// added to ios/AgentSplit/Assets.xcassets without that compile would be missing from the app, and
// SwiftUI draws nothing in its place, as the Google mark on the sign-in screen would.
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { staleCatalogProblem } from '../scripts/ios-assets'

const root = process.cwd()

it('packages the catalog that is in the tree, compiled on a Mac after its last change', () => {
  expect(staleCatalogProblem(root)).toBeNull()
})

it('has each image of the catalog in the compiled Assets.car that the app ships', () => {
  const sets = readdirSync('ios/AgentSplit/Assets.xcassets')
    .filter((name) => /\.(imageset|appiconset)$/.test(name))
    .map((name) => name.replace(/\.\w+$/, ''))
  expect(sets).toEqual(expect.arrayContaining(['AppIcon', 'Google', 'Mark']))
  const compiled = readFileSync('ios/release/Assets/Assets.car')
  expect(sets.filter((name) => !compiled.includes(Buffer.from(name)))).toEqual([])
})
