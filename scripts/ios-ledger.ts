// The web client's own rules for the iPhone app, run in JavaScriptCore: the
// expense form (state, edits, checks, the split preview, the RPC payload), the
// payment form, and the texts and figures that the screens show. Swift sends
// JSON to one entry point and reads JSON back; SwiftUI owns every control.
// scripts/ios-bridge.ts declares each call's types; only types come from it,
// so no Effect runtime ships in the bundle.
import { attributionLine, expenseRowFigures } from '../src/client/components/expense-row/figures'
import { isZero, magnitude, netLabel, netTone, totalBalanceNotes } from '../src/client/components/balance/net'
import { amountInput, autoAmounts, check, editForm, isIncome, keypads, newExpenseState, payerRemainderText, saveSplitDefaults, signControls, stateFromExpense, toInput, type FormState } from '../src/client/components/expense-form-state'
import { money } from '../src/client/components/money'
import { entryText, keypad } from '../src/client/components/number-entry'
import { isSimplePayment, paymentAmount, paymentDraft } from '../src/client/components/payment-draft'
import { deleteConsequences, personLabel, selectable } from '../src/client/components/people'
import { alreadySavedText, describeError, UNCONFIRMED } from '../src/client/errors'
import { afterPeopleSaved, reopensAfterSave } from '../src/client/routes/$group/-settings-revision'
import { activityParts, DATE_GROUPS, dateGroup } from '../src/client/components/log/activity-text'
import { DATE_GROUPS as LIST_GROUPS, dateGroup as listGroup } from '../src/client/routes/$group/-date-groups'
import { formatDay, formatMoment, formatMonth, localDate } from '../src/client/dates'
import { appleRevokeNotice, signInProvidersOf } from '../src/shared/account'
import { titleWithVendor } from '../src/shared/history'
import { updatePrompt } from '../src/shared/clients'
import { CURRENCIES, type CurrencyCode } from '../src/shared/currencies'
import { todayUtc } from '../src/shared/dates'
import { suggestedPayment } from '../src/shared/suggested-payment'
import { ACTIVITY_TYPES, EXPENSE_KINDS, RECURRENCE_LABELS, RECURRENCES, SPLIT_MODE_LABELS, SPLIT_MODES } from '../src/shared/vocabulary'
import type { Bridge, BridgeCalls } from './ios-bridge'

type Bridged = Bridge['newExpense']['output']['Type']
// The bridge's FormState and the web form's are the same type: each is assignable to the other.
const toWeb = (state: Bridged): FormState => state
const fromWeb = (state: FormState): Bridged => state

const ids = (people: ReadonlyArray<{ readonly id: string }>) => people.map((p) => p.id)

/**
 * A date or time in a format that this bundle cannot read, such as one from a newer server,
 * shows as the server's text. A throw would stop the app (Ledger.must).
 */
function orText(text: string, format: (text: string) => string): string {
  try {
    return format(text)
  } catch (error) {
    if (error instanceof RangeError) return text
    throw error
  }
}

const calls: BridgeCalls = {
  newExpense: (data) => fromWeb(newExpenseState({ groupId: data.groupId, participants: ids(selectable({ people: data.people, keep: [] })), viewer: data.viewer, defaultCurrency: data.defaultCurrency, prefill: {} })),
  fromExpense: (data) => fromWeb(stateFromExpense({ expense: data.expense, documents: data.documents, participants: ids(data.people) })),
  edit: (data) => fromWeb(editForm(toWeb(data.state), ids(data.people), data.edit)),
  evaluate: (data) => {
    const state = toWeb(data.state)
    const order = ids(data.people)
    const result = check(state, order, data.separator)
    const auto = state.splitMode === 'amount' ? autoAmounts(state, order) : new Map<string, string>()
    const names = new Map(data.people.map((p) => [p.id, personLabel(p)]))
    const shares = [...(result.preview ?? [])].map(([participantId, amount]) => ({ participantId, amount }))
    return {
      issues: result.issues.map((i) => ({ message: i.message, field: i.field, row: i.row ?? null, live: i.live ?? false })),
      keypads: keypads(state),
      signs: signControls(state, order),
      preview: result.preview ? Object.fromEntries(result.preview) : null,
      amounts: Object.fromEntries(order.map((id) => [id, amountInput(state, auto, id)])),
      remainder: state.payerMode === 'several' ? payerRemainderText(state, order) : null,
      income: isIncome(state.amount),
      figures: result.preview ? expenseRowFigures({ expense: { ...result.draft, shares }, names, viewer: data.viewer }) : null,
      input: result.resolved ? toInput({ draft: result.draft, resolved: result.resolved, documents: data.documents }) : null,
    }
  },
  saveDefaults: (data) => {
    saveSplitDefaults({ groupId: data.groupId, state: toWeb(data.state), participants: ids(data.people) })
    return true
  },
  suggestedPayment,
  payment: (data) => {
    const checked = paymentDraft({ fields: data.fields, saved: data.saved, participantIds: new Set(ids(data.people)), separator: data.separator })
    const { currency } = data.fields
    const entry = paymentAmount(data)
    const shared = { keypad: keypad({ kind: 'payment', currency }), amountText: entry.ok ? entry.text : null }
    return checked.ok
      ? { input: toInput({ draft: checked.draft, resolved: checked.resolved, documents: data.documents }), message: null, amount: null, ...shared }
      : { input: null, message: checked.message, amount: checked.amount, ...shared }
  },
  signInProviders: (data) => signInProvidersOf(data),
  updatePrompt: (data) => updatePrompt(data),
  appleNotice: (data) => appleRevokeNotice(data.appleSignIn),
  alreadySaved: (data) => alreadySavedText(data.noun),
  totalNotes: (data) => totalBalanceNotes(data),
  afterPeopleSaved: (data) => afterPeopleSaved(data),
  reopensAfterSave: (data) => reopensAfterSave(data),
  simplePayment: (data) => isSimplePayment(data),
  selectable: (data) => ids(selectable({ people: data.people, keep: data.keep })),
  failure: (data) => describeError(data.error, data.write ? UNCONFIRMED : undefined),
  money: (data) => money(data.amount, data.currency),
  entryText: (data) => entryText(data),
  net: (data) => ({ label: netLabel(data.net, data.person), tone: netTone(data.net), zero: isZero(data.net), magnitude: magnitude(data.net) }),
  row: (data) => ({
    ...expenseRowFigures({ expense: data.expense, names: new Map(data.people.map((p) => [p.id, personLabel(p)])), viewer: data.viewer }),
    attribution: attributionLine({ addedBy: data.addedBy, editedBy: data.editedBy }),
  }),
  title: (data) => titleWithVendor(data),
  day: (data) => orText(data.date, formatDay),
  month: (data) => orText(data.month, (month) => formatMonth(month, data.style)),
  activities: (list) => {
    const now = new Date()
    const labels = new Map<string, string>(DATE_GROUPS)
    const known = new Set<string>(ACTIVITY_TYPES)
    return list.map((a) => ({
      id: a.id,
      // A type from a newer server has no wording in this bundle yet.
      parts: known.has(a.type) ? activityParts(a) : [{ text: a.actorName ?? 'Someone', strong: true }, { text: ' made a change', strong: false }],
      group: labels.get(dateGroup(new Date(a.time), now)) ?? '',
      date: orText(a.time, formatMoment.date),
      time: orText(a.time, formatMoment.time),
    }))
  },
  deleteConsequences: (data) => deleteConsequences(data),
  headings: (data) => {
    const today = localDate()
    const labels = new Map<string, string>(LIST_GROUPS)
    return data.dates.map((date) => labels.get(listGroup({ date, today })) ?? '')
  },
  moment: (data) => orText(data.time, formatMoment.dateTime),
  labels: () => ({ splitModes: SPLIT_MODE_LABELS, recurrences: RECURRENCE_LABELS }),
  supported: () => ({ kinds: EXPENSE_KINDS, splitModes: SPLIT_MODES, recurrences: RECURRENCES }),
  register: (data) => {
    // The bundle's own table, which every money and split rule reads; only codes it lacks are added.
    const table: Record<string, { decimals: number; symbol: string; name: string }> = CURRENCIES
    const added = data.currencies.filter((c) => !Object.hasOwn(table, c.code))
    for (const c of added) table[c.code] = { decimals: c.decimals, symbol: c.symbol, name: c.name }
    return added.length
  },
  today: () => ({ local: localDate(), utc: todayUtc() }),
  currencies: () => (Object.keys(CURRENCIES) as CurrencyCode[]).map((code) => ({ code, name: CURRENCIES[code].name, symbol: CURRENCIES[code].symbol, decimals: CURRENCIES[code].decimals })),
}

/** The one entry point: a call name and its JSON argument; answers JSON, or throws with the message. */
function call(name: string, argument: string): string {
  if (!Object.hasOwn(calls, name)) throw new Error(`Unknown bridge call ${name}`)
  const run = calls[name as keyof BridgeCalls] as (data: unknown) => unknown
  return JSON.stringify(run(JSON.parse(argument)))
}

Object.assign(globalThis, { AgentSplit: { call } })
