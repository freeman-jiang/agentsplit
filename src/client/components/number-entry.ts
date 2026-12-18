// The rules of a typed number in the expense and payment forms, for the web
// form and the iPhone app (scripts/ios-ledger.ts) alike. They are stricter than
// validateExpense, which the server also runs: a field refuses excess decimals,
// trailing zeros included, and text too long to parse, before anything parses it.
// Invalid text stays as typed, so a person can correct it; it is never saved.
//
// The form state keeps a period as the decimal separator. Each client shows the
// device's separator instead, and swaps the two characters in both directions
// (entryText), so a typed character never changes its meaning.
import { CURRENCIES, type CurrencyCode } from '~/shared/currencies'
import { LIMITS, numberText } from '~/shared/limits'
import { minorOf, type Minor } from '~/shared/minor'

/**
 * What a field holds. `total`: the expense amount, of either sign. `payer` and `exact`: a payer's part
 * and an exact share, with the sign of the total. `payment`: a payment, above zero. `shares` and
 * `percentage`: split weights, above zero.
 */
export type EntryKind = 'total' | 'payer' | 'exact' | 'payment' | 'shares' | 'percentage'

/** The keypad of a field: whole numbers for a currency without minor units, decimals otherwise. */
export type Keypad = 'decimal' | 'numeric'

/** Why a field's text is not a number it accepts. */
type Problem = 'long' | 'empty' | 'separator' | 'characters' | 'negative' | 'separators' | 'whole' | 'decimals' | 'start' | 'end' | 'zero' | 'max' | 'sign'

/** Text that a person is still typing, such as "", "-" or "12.": checked only on blur and on save. */
const INCOMPLETE = new Set<Problem>(['empty', 'start', 'end'])

/** The outcome of reading a field. `live`: show the message while the person types. */
export type EntryCheck = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string; readonly live: boolean }

type Rule = { readonly kind: EntryKind; readonly currency: CurrencyCode; readonly separator: string; readonly total?: Minor | null }

const isMoney = (kind: EntryKind) => kind !== 'shares' && kind !== 'percentage'
const decimalsOf = (rule: Rule) => (isMoney(rule.kind) ? CURRENCIES[rule.currency].decimals : null)

/** The keypad of a field of this kind. Weights keep their fractions, as fractional shares do. */
export const keypad = (data: { kind: EntryKind; currency: CurrencyCode }): Keypad => (isMoney(data.kind) && CURRENCIES[data.currency].decimals === 0 ? 'numeric' : 'decimal')

/** Swaps the period and the device's decimal separator. It is its own inverse: the field shows one form, the state keeps the other. */
export function entryText(data: { text: string; separator: string }): string {
  const { separator } = data
  if (separator === '.' || separator.length !== 1) return data.text
  return data.text.replace(/[^0-9-]/g, (c) => (c === separator ? '.' : c === '.' ? separator : c))
}

/** The text with the other sign: a leading minus added or removed. An empty field becomes "-", ready for digits. */
export function toggleSign(text: string): string {
  const trimmed = text.trim()
  return trimmed.startsWith('-') ? trimmed.slice(1) : `-${trimmed}`
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** The message of each problem. A record of every Problem, so a new one cannot lack its text. */
function message(problem: Problem, rule: Rule): string {
  const sep = rule.separator
  const decimals = decimalsOf(rule)
  const example =
    rule.kind === 'shares'
      ? `Enter a number of shares such as 1${sep}5.`
      : rule.kind === 'percentage'
        ? `Enter a percentage such as 33${sep}5.`
        : decimals === 0
          ? 'Enter a whole amount such as 1234.'
          : `Enter an amount such as 12${sep}34.`
  const texts: Record<Problem, string> = {
    long: `Enter at most ${numberText(LIMITS.decimalMax)} characters.`,
    empty: rule.kind === 'shares' ? 'Enter a number of shares.' : rule.kind === 'percentage' ? 'Enter a percentage.' : 'Enter an amount.',
    separator: `Use “${sep}” for decimals, without thousands separators.`,
    characters: example,
    negative: rule.kind === 'payment' ? 'A payment cannot be negative.' : rule.kind === 'percentage' ? 'Percentages cannot be negative.' : 'Shares cannot be negative.',
    separators: `Use one “${sep}”.`,
    whole: `${rule.currency} amounts have no decimal places.`,
    decimals: `${rule.currency} amounts have at most ${plural(decimals ?? 0, 'decimal place')}.`,
    start: example,
    end: `Add digits after “${sep}”, or remove it.`,
    zero:
      rule.kind === 'total'
        ? 'The amount must not be zero.'
        : rule.kind === 'payment'
          ? 'Enter an amount greater than zero.'
          : rule.kind === 'payer'
            ? 'Each payment must be nonzero, with the same sign as the amount'
            : rule.kind === 'exact'
              ? 'Each amount must be nonzero, with the same sign as the total'
              : 'Each share must be more than 0.',
    max: rule.kind === 'percentage' ? 'A percentage must be at most 100.' : `The amount must be at most ${numberText(LIMITS.amountMax)}.`,
    sign: rule.kind === 'payer' ? 'Each payment must be nonzero, with the same sign as the amount' : 'Each amount must be nonzero, with the same sign as the total',
  }
  return texts[problem]
}

type Read = { readonly ok: true; readonly text: string; readonly negative: boolean; readonly whole: string; readonly fraction: string } | { readonly ok: false; readonly problem: Problem }

// Unicode decimal digits come in consecutive sets of ten, starting at zero.
// Keep the keypad's own digits on screen and convert only the ledger value.
function decimalDigit(digit: string): string {
  const point = digit.codePointAt(0) ?? 0
  if (point <= 57) return digit
  let first = point
  while (/\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) first--
  return String((point - first) % 10)
}

/** Reads state text (a period as the separator) by the rule, the length first, so nothing parses huge text. */
function read(text: string, rule: Rule): Read {
  const trimmed = text.trim()
  if (trimmed.length > LIMITS.decimalMax) return { ok: false, problem: 'long' }
  if (trimmed === '') return { ok: false, problem: 'empty' }
  const negative = trimmed.startsWith('-')
  const body = (negative ? trimmed.slice(1) : trimmed).replace(/\p{Decimal_Number}/gu, decimalDigit)
  // A comma in the state is the character that is not the device's separator, such as a thousands separator.
  if (body.includes(',') || (rule.separator !== '.' && body.includes(rule.separator))) return { ok: false, problem: 'separator' }
  if (/[^0-9.]/.test(body)) return { ok: false, problem: 'characters' }
  if (negative && (rule.kind === 'payment' || rule.kind === 'shares' || rule.kind === 'percentage')) return { ok: false, problem: 'negative' }
  const [whole = '', fraction = '', ...rest] = body.split('.')
  if (rest.length > 0) return { ok: false, problem: 'separators' }
  const decimals = decimalsOf(rule)
  if (decimals === 0 && body.includes('.')) return { ok: false, problem: 'whole' }
  if (whole === '' && fraction === '') return { ok: false, problem: 'start' }
  if (decimals !== null && fraction.length > decimals) return { ok: false, problem: 'decimals' }
  if (body.endsWith('.')) return { ok: false, problem: 'end' }
  const digits = whole.replace(/^0+(?=[0-9])/, '') || '0'
  const canonical = `${negative ? '-' : ''}${digits}${fraction ? `.${fraction}` : ''}`
  // The ledger counts the leading zero in a fractional weight such as ".5".
  if (canonical.length > LIMITS.decimalMax) return { ok: false, problem: 'long' }
  return { ok: true, text: canonical, negative, whole: digits, fraction }
}

/** Checks a field's state text. On success, `text` is the canonical decimal that goes to the ledger. */
export function checkEntry(data: { text: string } & Rule): EntryCheck {
  const fail = (problem: Problem): EntryCheck => ({ ok: false, message: message(problem, data), live: !INCOMPLETE.has(problem) })
  const result = read(data.text, data)
  if (!result.ok) return fail(result.problem)
  const decimals = decimalsOf(data)
  const scale = decimals ?? result.fraction.length
  const units = BigInt(result.whole + result.fraction.padEnd(scale, '0'))
  if (units === 0n) return fail('zero')
  if (data.kind === 'percentage' ? units > 100n * 10n ** BigInt(scale) : decimals !== null && units > BigInt(LIMITS.amountMax) * 10n ** BigInt(decimals)) return fail('max')
  const { total } = data
  if ((data.kind === 'payer' || data.kind === 'exact') && total !== undefined && total !== null && total !== 0n && result.negative !== total < 0n) return fail('sign')
  return { ok: true, text: result.text }
}

/** The minor units of money text that the field accepts as typed, or null. Strict: "12.340" in USD is null. */
export function entryMinor(data: { text: string; currency: CurrencyCode; total?: Minor }): Minor | null {
  const result = checkEntry({ ...data, kind: data.total === undefined ? 'total' : 'payer', separator: '.' })
  return result.ok ? minorOf(result.text, data.currency) : null
}

/**
 * The text that the draft carries to validateExpense: the canonical decimal of a field that reads,
 * the trimmed text of one that does not, and nothing for text too long to parse. Only a draft
 * without field issues is saved, so the last two never reach the ledger.
 */
export function ledgerText(data: { text: string; kind: EntryKind; currency: CurrencyCode }): string {
  const result = read(data.text, { kind: data.kind, currency: data.currency, separator: '.' })
  if (result.ok) return result.text
  return result.problem === 'long' ? '' : data.text.trim()
}

/** The browser's decimal separator, from its locale. The iPhone app reads the phone's own. */
export const browserSeparator = () => new Intl.NumberFormat().formatToParts(1.5).find((p) => p.type === 'decimal')?.value ?? '.'
