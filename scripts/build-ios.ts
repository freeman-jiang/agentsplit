// Commit both resources so that Xcode builds without a JavaScript toolchain.
export {}

const targets = [
  { source: 'scripts/ios-ledger.ts', name: 'Ledger' },
  { source: 'scripts/ios-sample.ts', name: 'Sample' },
] as const

for (const { source, name } of targets) {
  const result = await Bun.build({ entrypoints: [source], format: 'iife', target: 'browser', minify: true })
  const [output] = result.outputs
  if (!result.success || !output || result.outputs.length !== 1) throw new Error(`Could not bundle ${source}: ${result.logs.join('\n')}`)
  const file = `ios/AgentSplit/${name}.js`
  if (Bun.argv.includes('--check')) {
    if (await Bun.file(file).text() !== await output.text()) throw new Error(`Stale ${file}. Run bun scripts/build-ios.ts.`)
  } else {
    await Bun.write(file, output)
  }
  console.log(`${file} (${output.size} bytes)`)
}
