// An installed iPhone app can be months older than the server, and a server
// change that breaks it fails nowhere else: the generator writes new Swift for
// the next build, and the web client ships with the server. So each released
// build's contract is frozen in ios/contracts/, and this test holds today's
// contract to it (docs/CLIENT-COMPATIBILITY.md).
import { Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import { AgentSplitApi } from '../src/shared/api'
import { breaks, buildsProblems, calledProcedures, currentContract, frozenContracts, procedureOf, releaseProblem, shapeOf, type Contract } from '../scripts/ios-compat'
import type { Node } from '../scripts/ios-schema'
import { IOS_BUILDS } from '../src/shared/clients'

describe('the frozen builds', () => {
  const frozen = frozenContracts()

  it('exist: an empty folder would check nothing', () => {
    expect(frozen.length).toBeGreaterThan(0)
  })

  // Every frozen build, also one below the minimum: a build from before the version gate sends no
  // build headers, so the server cannot refuse it. Support ends when a reviewed change deletes the file.
  for (const { build, contract } of frozen) {
    it(`keeps build ${build} working`, () => {
      expect(breaks(contract, currentContract(Object.keys(contract.procedures)))).toEqual([])
    })
  }

  it('gate only on frozen builds, with an App Store page to update from', () => {
    expect(buildsProblems({ builds: IOS_BUILDS, frozen: frozen.map((f) => f.build) })).toEqual([])
    const store = 'https://apps.apple.com/app/id0000000000'
    const frozenBuilds = ['1', '1.261201.1000', '1.261210.1000']
    expect(buildsProblems({ builds: { minimum: '1.261201.1000', recommended: '1.261210.1000', storeUrl: store }, frozen: frozenBuilds })).toEqual([])
    expect(buildsProblems({ builds: { minimum: '1.261299.0000', recommended: '1.261201.1000', storeUrl: store }, frozen: frozenBuilds })).toEqual([
      'minimum 1.261299.0000 is not a frozen build in ios/contracts',
      'recommended 1.261201.1000 is below minimum 1.261299.0000',
    ])
    // Foundation's URL(string:) finds no host in the last two, so the app would show no store button.
    for (const storeUrl of [null, 'http://apps.apple.com/app/id0000000000', 'https:', 'apps.apple.com', 'https:///app', ' https://apps.apple.com/app/id0000000000']) {
      expect(buildsProblems({ builds: { minimum: null, recommended: '1.261210.1000', storeUrl }, frozen: frozenBuilds })).toEqual([
        `storeUrl must be the https address of the App Store page while a build is gated, not ${String(storeUrl)}`,
      ])
    }
  })

  // The release script passes the committed file (git show HEAD:...), so a staged or changed copy counts as none.
  it('release only a build whose committed contract is this checkout\'s', () => {
    expect(releaseProblem({ build: '1.261213.2200', committed: '{}', current: '{}' })).toBeNull()
    expect(releaseProblem({ build: '1.261213.2200', committed: null, current: '{}' })).toMatch(/^Build 1\.261213\.2200 has no committed frozen contract/)
    expect(releaseProblem({ build: '1.261213.2200', committed: '{"old":1}', current: '{}' })).toMatch(/is not the contract of this checkout/)
    expect(releaseProblem({ build: '../../etc/x', committed: '{}', current: '{}' })).toMatch(/is not a build number/)
  })

  it('can freeze every procedure of the contract, and finds the ones the app calls', () => {
    expect(Object.keys(currentContract(AgentSplitApi.requests.keys()).procedures)).toHaveLength(AgentSplitApi.requests.size)
    expect(calledProcedures()).toEqual(expect.arrayContaining(['session.me', 'reference.get', 'expenses.create']))
  })
})

/** A contract of one procedure `p`, from Effect schemas. */
const one = (data: { payload?: Schema.Top; success?: Schema.Top; error?: Schema.Top }): Contract => ({
  procedures: { p: procedureOf({ payloadSchema: data.payload ?? Schema.Null, successSchema: data.success ?? Schema.Null, errorSchema: data.error ?? Schema.Union([]) }) },
})

class Gone extends Schema.TaggedError<Gone>()('Gone', { message: Schema.String }) {}
class Busy extends Schema.TaggedError<Busy>()('Busy', { message: Schema.String }) {}
const Kind = Schema.Literals(['expense', 'payment'])
const Answer = Schema.Struct({ id: Schema.String, title: Schema.String, vendor: Schema.NullOr(Schema.String), kind: Kind, revision: Schema.Number, count: Schema.Int, note: Schema.optionalKey(Schema.String) })
const Payload = Schema.Struct({ id: Schema.String.check(Schema.isMaxLength(64)), kind: Kind, note: Schema.optionalKey(Schema.String) })

describe('the rules', () => {
  const answer = (success: Schema.Top) => breaks(one({ success: Answer }), one({ success }))
  const payload = (next: Schema.Top) => breaks(one({ payload: Payload }), one({ payload: next }))

  it('let an answer grow: new fields, new values of a value list, new kinds of error', () => {
    expect(answer(Schema.Struct({ ...Answer.fields, added: Schema.String, later: Schema.optionalKey(Schema.Number) }))).toEqual([])
    expect(answer(Schema.Struct({ ...Answer.fields, kind: Schema.Literals(['expense', 'payment', 'refund']) }))).toEqual([])
    expect(answer(Schema.Struct({ ...Answer.fields, note: Schema.String, count: Schema.Int }))).toEqual([])
    expect(breaks(one({ error: Gone }), one({ error: Schema.Union([Gone, Busy]) }))).toEqual([])
  })

  it('refuse an answer that a released build cannot decode', () => {
    const { title: _title, ...withoutTitle } = Answer.fields
    expect(answer(Schema.Struct(withoutTitle))).toEqual(['p answer.title: removed, and this build needs it'])
    // Swift reads a missing optional or nullable key as nil, so a rename would end pagination or unlink a person in silence.
    const { note: _note, vendor: _vendor, ...kept } = Answer.fields
    expect(answer(Schema.Struct(kept))).toEqual([
      'p answer.vendor: removed, and this build would read it as always missing',
      'p answer.note: removed, and this build would read it as always missing',
    ])
    expect(answer(Schema.Struct({ ...Answer.fields, title: Schema.optionalKey(Schema.String) }))).toEqual(['p answer.title: becomes optional, and this build needs it'])
    expect(answer(Schema.Struct({ ...Answer.fields, title: Schema.NullOr(Schema.String) }))).toEqual(['p answer.title: may now be null'])
    expect(answer(Schema.Struct({ ...Answer.fields, revision: Schema.String }))).toEqual(['p answer.revision: changes from number to string'])
    expect(answer(Schema.Struct({ ...Answer.fields, count: Schema.Number }))).toEqual(['p answer.count: changes from integer to number'])
    expect(answer(Schema.NullOr(Answer))).toEqual(['p answer: may now be null'])
    expect(breaks(one({ success: Schema.Struct({ ok: Schema.Literal(true) }) }), one({ success: Schema.Struct({ ok: Schema.Boolean }) }))).toEqual([
      'p answer.ok: may now be any boolean, not only true',
    ])
    expect(breaks(one({ error: Schema.Union([Gone]) }), one({ error: Schema.Union([Schema.TaggedError<Gone>()('Gone', { message: Schema.Number })]) }))).toEqual([
      'p error<Gone>.message: changes from string to number',
    ])
  })

  // A rename of a value or of a kind of error leaves the build's handling of the old one dead.
  it('refuse an answer that no longer sends a value or a kind that a build reads', () => {
    expect(answer(Schema.Struct({ ...Answer.fields, kind: Schema.Literals(['expense', 'refund']) }))).toEqual([
      'p answer.kind: no longer sends "payment", which this build reads',
    ])
    expect(breaks(one({ error: Schema.Union([Gone, Busy]) }), one({ error: Gone }))).toEqual(['p error: no longer sends the kind "Busy", which this build reads'])
  })

  it('let a payload accept more', () => {
    expect(payload(Schema.Struct({ ...Payload.fields, extra: Schema.optionalKey(Schema.String) }))).toEqual([])
    expect(payload(Schema.Struct({ ...Payload.fields, id: Schema.String.check(Schema.isMaxLength(128)) }))).toEqual([])
    expect(payload(Schema.Struct({ ...Payload.fields, kind: Schema.Literals(['expense', 'payment', 'refund']) }))).toEqual([])
    expect(payload(Schema.Struct({ ...Payload.fields, note: Schema.optionalKey(Schema.NullOr(Schema.String)) }))).toEqual([])
  })

  it('refuse a payload that would turn down what a released build sends', () => {
    expect(payload(Schema.Struct({ ...Payload.fields, added: Schema.String }))).toEqual(['p payload.added: is a new required field, which this build does not send'])
    expect(payload(Schema.Struct({ ...Payload.fields, note: Schema.String }))).toEqual(['p payload.note: becomes required, which this build does not send'])
    expect(payload(Schema.Struct({ ...Payload.fields, kind: Schema.Literals(['expense']) }))).toEqual(['p payload.kind: no longer accepts "payment"'])
    expect(payload(Schema.Struct({ ...Payload.fields, id: Schema.String.check(Schema.isMaxLength(32)) }))).toEqual(['p payload.id: changes the limit maxLength from 64 to 32'])
    // JSON Schema counts code points, so Effect writes isMinLength(8) as minLength 4.
    expect(payload(Schema.Struct({ ...Payload.fields, id: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(64)) }))).toEqual([
      'p payload.id: adds the limit minLength 4',
    ])
    const { note: _note, ...withoutNote } = Payload.fields
    expect(payload(Schema.Struct(withoutNote))).toEqual(['p payload.note: removed, so the server would drop what this build sends'])
    expect(payload(Schema.Struct({ ...Payload.fields, id: Schema.Number }))).toEqual(['p payload.id: changes from string to number'])
    expect(breaks(one({ payload: Payload }), { procedures: {} })).toEqual(['p: removed, and this build calls it'])
  })
})

describe('the schema reader', () => {
  // Effect writes an object without fields as "anything but null", which must not read as "anything".
  it('sees the removal of the only field of a payload', () => {
    expect(breaks(one({ payload: Schema.Struct({ groupId: Schema.String }) }), one({ payload: Schema.Struct({}) }))).toEqual([
      'p payload.groupId: removed, so the server would drop what this build sends',
    ])
  })

  it('fails on a schema that it cannot read, rather than skipping it', () => {
    expect(shapeOf({} as Node, {})).toEqual({ kind: 'any' })
    expect(shapeOf({ description: 'any value' } as Node, {})).toEqual({ kind: 'any' })
    expect(() => shapeOf({ not: { type: 'string' } } as Node, {})).toThrow('Cannot read the schema')
    // Only Schema.Number's own form is a number; a number or any string is a union without a discriminator.
    expect(() => shapeOf({ anyOf: [{ type: 'number' }, { type: 'string' }] } as Node, {})).toThrow('without a discriminator')
    // A tuple names its items one by one; reading them as any value would skip their checks.
    expect(() => shapeOf({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] } as Node, {})).toThrow('Cannot read the schema')
  })

  it('reads Schema.Never with a description as a union without kinds', () => {
    expect(shapeOf({ not: {}, description: 'no errors' } as Node, {})).toEqual({ kind: 'union', key: '_tag', branches: {} })
  })

  it('keeps the keywords next to a reference', () => {
    expect(shapeOf({ $ref: '#/$defs/Name', maxLength: 8 } as Node, { Name: { type: 'string' } as Node })).toEqual({ kind: 'string', limits: { maxLength: 8 } })
  })
})
