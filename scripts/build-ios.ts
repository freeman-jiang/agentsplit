// Writes the iPhone app's generated resources: the bundle of the web's rules
// (Ledger.js) and the Swift side of the contract (Contract.swift). Both are
// committed, so Xcode builds without a JavaScript toolchain; `--check` fails
// when either is stale.
import { contractSwift } from './ios-contract'

const check = Bun.argv.includes('--check')

async function emit(data: { file: string; text: string }) {
  if (check) {
    if ((await Bun.file(data.file).text()) !== data.text) throw new Error(`Stale ${data.file}. Run bun scripts/build-ios.ts.`)
  } else {
    await Bun.write(data.file, data.text)
  }
  console.log(`${data.file} (${new TextEncoder().encode(data.text).length} bytes)`)
}

const result = await Bun.build({ entrypoints: ['scripts/ios-ledger.ts'], format: 'iife', target: 'browser', minify: true })
const [output] = result.outputs
if (!result.success || !output || result.outputs.length !== 1) throw new Error(`Could not bundle scripts/ios-ledger.ts: ${result.logs.join('\n')}`)
await emit({ file: 'ios/AgentSplit/Ledger.js', text: await output.text() })
await emit({ file: 'ios/AgentSplit/Generated/Contract.swift', text: contractSwift })
