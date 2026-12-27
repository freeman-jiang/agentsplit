// Splitting without Effect, for the client and the server alike.
import { compareIds } from './ids'
import type { CurrencyCode } from './currencies'
import { formatMinor, minor, minorOf, sumMinor, type Minor } from './minor'
import type { SplitMode } from './vocabulary'

/** A weight is an exact non-negative decimal: a share count, a percentage, or an amount. The stored share weights of a negative amount split by amount carry its sign, which resolveShares drops. */
export type Weight = { readonly units: bigint; readonly scale: number }

/** The text of a weight. The database CHECKs payer weights with it (db/schema/app.ts); share weights may carry a sign. */
export const WEIGHT = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/

export function parseWeight(text: string): Weight {
  const match = WEIGHT.exec(text)
  if (!match) throw new Error(`Invalid split weight: ${text}`)
  const fraction = (match[2] ?? '').replace(/0+$/, '')
  return { units: BigInt((match[1] ?? '0') + fraction), scale: fraction.length }
}

/** The canonical text of a weight, without trailing zeros: "1.5" for 1.50, "2" for 2.0. */
export function formatWeight(weight: Weight): string {
  const digits = weight.units.toString().padStart(weight.scale + 1, '0')
  return weight.scale === 0 ? digits : `${digits.slice(0, -weight.scale)}.${digits.slice(-weight.scale)}`.replace(/\.?0+$/, '')
}

const atScale = (weight: Weight, scale: number) => weight.units * 10n ** BigInt(scale - weight.scale)

/**
 * Divides `amount` in proportion to `weights`, in whole minor units.
 * Each part is floored; the leftover units go first to `preferred`, then by
 * largest remainder, then by position. The parts always sum to `amount`.
 * This is the current app's rule (src/lib/shares.ts), on integers.
 */
export function apportion(data: {
  amount: Minor
  weights: readonly Weight[]
  preferred: number
}): Minor[] {
  const { weights, preferred } = data
  if (weights.length === 0) return []
  const negative = data.amount < 0n
  const units = negative ? -data.amount : data.amount
  const scale = Math.max(...weights.map((w) => w.scale))
  const scaled = weights.map((w) => atScale(w, scale))
  const total = scaled.reduce((a, b) => a + b, 0n)
  if (total === 0n) return weights.map(() => minor(0n))
  const parts = scaled.map((w) => (units * w) / total)
  const order = scaled
    .map((w, index) => ({ index, remainder: units * w - (parts[index] ?? 0n) * total }))
    .sort(
      (a, b) =>
        Number(b.index === preferred) - Number(a.index === preferred) ||
        (b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : 0) ||
        a.index - b.index,
    )
  const leftover = Number(units - parts.reduce((a, b) => a + b, 0n))
  for (let i = 0; i < leftover; i++) {
    const index = order[i]?.index ?? 0
    parts[index] = (parts[index] ?? 0n) + 1n
  }
  return parts.map((part) => minor(negative ? -part : part))
}

export type ShareInput = {
  readonly amount: Minor
  readonly mode: SplitMode
  /** The participant who receives the first leftover unit. */
  readonly preferredParticipantId: string
  /** Weights as exact decimal text. For `amount` mode the weights are minor units. */
  readonly participants: ReadonlyArray<{ readonly participantId: string; readonly weight: string }>
}

/** The resolved amount each participant owes for one expense, in minor units. */
export function resolveShares(input: ShareInput): ReadonlyMap<string, Minor> {
  const people = [...input.participants].sort((a, b) => compareIds(a.participantId, b.participantId))
  if (input.mode === 'amount') {
    const exact = people.map((p) => minor(BigInt(p.weight)))
    if (sumMinor(exact) === input.amount) return new Map(people.map((p, i) => [p.participantId, exact[i] ?? minor(0n)]))
  }
  const weights = people.map((p) => parseWeight(input.mode === 'evenly' ? '1' : p.weight.replace(/^-/, '')))
  const parts = apportion({
    amount: input.amount,
    weights,
    preferred: people.findIndex((p) => p.participantId === input.preferredParticipantId),
  })
  return new Map(people.map((p, i) => [p.participantId, parts[i] ?? minor(0n)]))
}

/** A share's weight as people read it: an amount split stores minor units, shown as an amount; any other weight as stored. */
export const weightText = (data: { splitMode: SplitMode; currency: CurrencyCode; weight: string }) =>
  data.splitMode === 'amount' ? formatMinor({ amount: minor(BigInt(data.weight)), currency: data.currency }) : data.weight

/** The largest payment by absolute value gets the first leftover unit. The smallest payer ID breaks ties. */
export function preferredPayer(payers: ReadonlyArray<{ readonly participantId: string; readonly amount: Minor }>): string {
  const [first] = payers
    .map(({ participantId, amount }) => ({ participantId, size: amount < 0n ? -amount : amount }))
    .sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0) || compareIds(a.participantId, b.participantId))
  if (!first) throw new Error('Split failed: no-participants')
  return first.participantId
}

/** When an expense shows one payer, use the same rule for bills and refunds. Return null without payers. */
export const mainPayer = (expense: { readonly currency: CurrencyCode; readonly payers: ReadonlyArray<{ readonly participantId: string; readonly amount: string }> }) =>
  expense.payers.length ? preferredPayer(expense.payers.map((p) => ({ participantId: p.participantId, amount: minorOf(p.amount, expense.currency) }))) : null
