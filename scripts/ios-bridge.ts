// What crosses the JavaScriptCore boundary of the iPhone app: each bridge
// call's argument and answer, as schemas. scripts/ios-contract.ts writes their
// Swift types from these, and scripts/ios-ledger.ts must implement each call
// with exactly these types, so the TypeScript and Swift sides cannot drift.
import { Schema } from 'effect'
import { ExpenseInput, Participant, Person, SignInProviderSchema } from '../src/shared/api'
import { CurrencyCodeSchema } from '../src/shared/money'
import { ACTIVITY_TYPES, APPLE_REVOCATIONS, EXPENSE_KINDS, RECURRENCES, SPLIT_MODES } from '../src/shared/vocabulary'

const Text = Schema.Record(Schema.String, Schema.String)
const Kind = Schema.Literals(EXPENSE_KINDS)
const SplitMode = Schema.Literals(SPLIT_MODES)
const Recurrence = Schema.Literals(RECURRENCES)
/** A numeric field's keypad (number-entry.ts): numeric for whole numbers, decimal otherwise. */
const Keypad = Schema.Literals(['decimal', 'numeric'])
/** The device's decimal separator, such as "." or ",". The rules' messages name it. */
const Separator = Schema.String
/** A field's problem as typed: `live` shows it at once, not only after a save. */
const AmountIssue = Schema.Struct({ message: Schema.String, live: Schema.Boolean })

export const FormDocument = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  deleted: Schema.optionalKey(Schema.NullOr(Schema.Struct({ by: Schema.String, at: Schema.String }))),
})

/** The expense form's state (FormState in src/client/components/expense-form-state.ts). */
export const FormState = Schema.Struct({
  kind: Kind,
  title: Schema.String,
  vendor: Schema.String,
  notes: Schema.String,
  categoryId: Schema.Number,
  expenseDate: Schema.String,
  savedExpenseDate: Schema.NullOr(Schema.String),
  currency: CurrencyCodeSchema,
  amount: Schema.String,
  payerMode: Schema.Literals(['one', 'several']),
  payer: Schema.String,
  payerAmounts: Text,
  splitMode: SplitMode,
  selected: Schema.Record(Schema.String, Schema.Boolean),
  weights: Text,
  edits: Schema.Record(Schema.String, Schema.Literals(['edited', 'cleared'])),
  recurrence: Recurrence,
  documents: Schema.Array(FormDocument),
  saveDefault: Schema.Boolean,
})

const fields = Schema.Struct({
  kind: Schema.optionalKey(Kind),
  title: Schema.optionalKey(Schema.String),
  vendor: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.String),
  categoryId: Schema.optionalKey(Schema.Number),
  expenseDate: Schema.optionalKey(Schema.String),
  payer: Schema.optionalKey(Schema.String),
  recurrence: Schema.optionalKey(Recurrence),
  documents: Schema.optionalKey(Schema.Array(FormDocument)),
  saveDefault: Schema.optionalKey(Schema.Boolean),
})

/** One change of the editor (FormEdit). */
export const FormEdit = Schema.Union([
  Schema.Struct({ type: Schema.Literal('amount'), amount: Schema.String }),
  Schema.Struct({ type: Schema.Literal('splitMode'), splitMode: SplitMode }),
  Schema.Struct({ type: Schema.Literal('currency'), currency: CurrencyCodeSchema }),
  Schema.Struct({ type: Schema.Literal('payerMode'), payerMode: Schema.Literals(['one', 'several']) }),
  Schema.Struct({ type: Schema.Literal('selectAll'), selected: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal('select'), participantId: Schema.String, selected: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal('weight'), participantId: Schema.String, weight: Schema.String }),
  Schema.Struct({ type: Schema.Literal('payerAmount'), participantId: Schema.String, amount: Schema.String }),
  Schema.Struct({ type: Schema.Literal('negate'), field: Schema.Literals(['amount', 'payers', 'shares']), participantId: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal('fields'), fields }),
])

const People = Schema.Array(Participant)
const Figure = Schema.Struct({ label: Schema.String, amount: Schema.NullOr(Schema.String), tone: Schema.Literals(['neutral', 'positive', 'negative']) })
const Figures = Schema.Struct({ paid: Figure, personal: Figure })
const Part = Schema.Struct({ participantId: Schema.String, amount: Schema.String })
/** What an expense row needs (RowExpense). */
const RowExpense = Schema.Struct({ kind: Kind, currency: CurrencyCodeSchema, amount: Schema.String, payers: Schema.Array(Part), shares: Schema.Array(Part) })
/** A saved expense, as the editor opens it (stateFromExpense). */
const SavedExpense = Schema.Struct({
  kind: Kind,
  title: Schema.String,
  vendor: Schema.NullOr(Schema.String),
  notes: Schema.String,
  categoryId: Schema.Number,
  expenseDate: Schema.String,
  currency: CurrencyCodeSchema,
  amount: Schema.String,
  splitMode: SplitMode,
  payers: Schema.Array(Part),
  shares: Schema.Array(Schema.Struct({ participantId: Schema.String, weight: Schema.String })),
  recurrence: Recurrence,
})

/** The declared error of a call, or any other failure, as describeError reads it. */
const Failure = Schema.Struct({ kind: Schema.Literals(['conflict', 'refused', 'unknown']), message: Schema.String })

const call = <I extends Schema.Top, O extends Schema.Top>(input: I, output: O) => ({ input, output })

/** Every bridge call. The generator names each Swift type after the call: EvaluateInput, EvaluateOutput. */
export const BRIDGE = {
  newExpense: call(Schema.Struct({ groupId: Schema.String, people: People, viewer: Schema.NullOr(Schema.String), defaultCurrency: CurrencyCodeSchema }), FormState),
  fromExpense: call(Schema.Struct({ expense: SavedExpense, people: People, documents: Schema.Array(FormDocument) }), FormState),
  edit: call(Schema.Struct({ state: FormState, people: People, edit: FormEdit }), FormState),
  evaluate: call(
    Schema.Struct({ state: FormState, people: People, viewer: Schema.NullOr(Schema.String), documents: Schema.Array(FormDocument), separator: Separator }),
    Schema.Struct({
      issues: Schema.Array(
        Schema.Struct({
          message: Schema.String,
          field: Schema.NullOr(Schema.String),
          row: Schema.NullOr(Schema.Struct({ list: Schema.Literals(['payers', 'shares']), participantId: Schema.String })),
          /** A field's text is wrong as typed: the field shows the message at once. */
          live: Schema.Boolean,
        }),
      ),
      /** The keypad of the amount, of each payer's part and of each share's field. */
      keypads: Schema.Struct({ amount: Keypad, payers: Keypad, shares: Keypad }),
      /** The payer and share rows that offer a sign control; the amount always has one. */
      signs: Schema.Struct({ payers: Schema.Record(Schema.String, Schema.Boolean), shares: Schema.Record(Schema.String, Schema.Boolean) }),
      preview: Schema.NullOr(Text),
      /** What each amount field shows in amount mode: the typed text, or the auto-filled share as its placeholder. */
      amounts: Schema.Record(Schema.String, Schema.Struct({ value: Schema.String, placeholder: Schema.String })),
      /** In several-payers mode, what is left to assign or assigned too much, as the form words it; null when nothing is. */
      remainder: Schema.NullOr(Schema.String),
      /** A negative amount: the form says income, received by and received for. */
      income: Schema.Boolean,
      figures: Schema.NullOr(Figures),
      input: Schema.NullOr(ExpenseInput),
    }),
  ),
  saveDefaults: call(Schema.Struct({ groupId: Schema.String, state: FormState, people: People }), Schema.Boolean),
  suggestedPayment: call(
    Schema.Struct({ debt: Schema.String, currency: CurrencyCodeSchema, amountText: Schema.NullOr(Schema.String) }),
    Schema.Struct({ amount: Schema.String, limited: Schema.Boolean, remaining: Schema.NullOr(Schema.String) }),
  ),
  payment: call(
    Schema.Struct({
      fields: Schema.Struct({ from: Schema.String, to: Schema.String, amount: Schema.String, currency: CurrencyCodeSchema, date: Schema.String, note: Schema.String }),
      saved: Schema.NullOr(Schema.Struct({ title: Schema.String, vendor: Schema.NullOr(Schema.String), categoryId: Schema.Number, recurrence: Recurrence, expenseDate: Schema.String, amount: Schema.String })),
      people: People,
      documents: Schema.Array(FormDocument),
      separator: Separator,
    }),
    Schema.Struct({
      input: Schema.NullOr(ExpenseInput),
      message: Schema.NullOr(Schema.String),
      /** The amount field's problem as typed, or null. */
      amount: Schema.NullOr(AmountIssue),
      /** The canonical decimal of the amount field when it is valid, for the summary line; null otherwise. */
      amountText: Schema.NullOr(Schema.String),
      keypad: Keypad,
    }),
  ),
  /** A numeric field's text with the period and the device's decimal separator swapped: the field shows one form, the form state keeps the other. */
  entryText: call(Schema.Struct({ text: Schema.String, separator: Separator }), Schema.String),
  /** The people a picker offers: everyone now, and deleted people only when `keep` names them. */
  selectable: call(Schema.Struct({ people: People, keep: Schema.Array(Schema.String) }), Schema.Array(Schema.String)),
  /** The sign-in buttons to show. A server from before the field, or no answer, means Google only (signInProvidersOf). */
  signInProviders: call(Schema.Struct({ signInProviders: Schema.optionalKey(Schema.Array(SignInProviderSchema)) }), Schema.Array(SignInProviderSchema)),
  /**
   * What this build shows from the builds that an RPC answer published (updatePrompt):
   * the update screen, a dismissible offer, or nothing. A missing or unreadable value means nothing.
   */
  updatePrompt: call(
    Schema.Struct({ build: Schema.String, minimum: Schema.NullOr(Schema.String), recommended: Schema.NullOr(Schema.String) }),
    Schema.Struct({ prompt: Schema.Literals(['required', 'recommended', 'none']), message: Schema.NullOr(Schema.String) }),
  ),
  /** The steps to stop Sign in with Apple after a deletion that Apple did not confirm, or null (appleRevokeNotice). */
  appleNotice: call(Schema.Struct({ appleSignIn: Schema.optionalKey(Schema.Literals(APPLE_REVOCATIONS)) }), Schema.NullOr(Schema.String)),
  /** The notice after a create that an earlier attempt saved. */
  alreadySaved: call(Schema.Struct({ noun: Schema.Literals(['expense', 'payment']) }), Schema.String),
  /** The notes under the caller's total across groups. */
  totalNotes: call(Schema.Struct({ unboundGroupCount: Schema.Number }), Schema.Struct({ partial: Schema.NullOr(Schema.String), settled: Schema.String })),
  /** The settings form's revision after a people change on the page. */
  afterPeopleSaved: call(Schema.Struct({ opened: Schema.Number, expected: Schema.Number, revision: Schema.Number }), Schema.Number),
  /** Whether the settings form reopens from the group as read after its own save. */
  reopensAfterSave: call(Schema.Struct({ fresh: Schema.Number, saved: Schema.Number }), Schema.Boolean),
  /** Whether the payment form edits this entry (isSimplePayment); any other entry opens in the expense form. */
  simplePayment: call(Schema.Struct({ kind: Kind, payers: Schema.Array(Schema.Struct({ participantId: Schema.String })), shares: Schema.Array(Schema.Struct({ participantId: Schema.String })) }), Schema.Boolean),
  /** `write`: the call was a write that keeps its idempotency key, so the text for no answer says a retry is safe. */
  failure: call(Schema.Struct({ error: Schema.Unknown, write: Schema.Boolean }), Failure),
  money: call(Schema.Struct({ amount: Schema.String, currency: CurrencyCodeSchema }), Schema.String),
  net: call(
    Schema.Struct({ net: Schema.String, person: Schema.Literals(['you', 'them']) }),
    Schema.Struct({ label: Schema.String, tone: Schema.Literals(['zero', 'owe', 'owed']), zero: Schema.Boolean, magnitude: Schema.String }),
  ),
  row: call(
    Schema.Struct({ expense: RowExpense, people: People, viewer: Schema.NullOr(Schema.String), addedBy: Schema.NullOr(Schema.String), editedBy: Schema.NullOr(Schema.String) }),
    Schema.Struct({ ...Figures.fields, attribution: Schema.String }),
  ),
  title: call(Schema.Struct({ title: Schema.String, vendor: Schema.NullOr(Schema.String) }), Schema.String),
  day: call(Schema.Struct({ date: Schema.String }), Schema.String),
  month: call(Schema.Struct({ month: Schema.String, style: Schema.Literals(['short', 'shortYear', 'long']) }), Schema.String),
  /** The Log lines of a page of activities, with their date groups in local time. */
  activities: call(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        time: Schema.String,
        type: Schema.Literals(ACTIVITY_TYPES),
        actorName: Schema.NullOr(Schema.String),
        data: Schema.NullOr(Schema.String),
        expenseRevision: Schema.NullOr(Schema.Number),
        source: Schema.String,
      }),
    ),
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        parts: Schema.Array(Schema.Struct({ text: Schema.String, strong: Schema.Boolean })),
        group: Schema.String,
        date: Schema.String,
        time: Schema.String,
      }),
    ),
  ),
  /** What deleting a person changes, for the confirmation. */
  deleteConsequences: call(Schema.Struct({ status: Person.fields.status, inExpenses: Schema.Boolean }), Schema.String),
  /** The expense list's date heading of each calendar day, today being where the phone is (dateGroup). */
  headings: call(Schema.Struct({ dates: Schema.Array(Schema.String) }), Schema.Array(Schema.String)),
  /** A moment as the web shows it in an entry's attribution. */
  moment: call(Schema.Struct({ time: Schema.String }), Schema.String),
  /** The words for each split mode and repeat rule. */
  labels: call(Schema.Null, Schema.Struct({ splitModes: Text, recurrences: Text })),
  /** The kinds, split modes and repeat rules this bundle's form handles. A newer server can send others; the app does not edit those. */
  supported: call(Schema.Null, Schema.Struct({ kinds: Schema.Array(Kind), splitModes: Schema.Array(SplitMode), recurrences: Schema.Array(Recurrence) })),
  /**
   * Adds the server's currencies that this bundle does not know (reference.get), so an app
   * older than the server still shows and checks their amounts. Answers how many it added.
   */
  register: call(
    Schema.Struct({ currencies: Schema.Array(Schema.Struct({ code: Schema.String, name: Schema.String, symbol: Schema.String, decimals: Schema.Number })) }),
    Schema.Number,
  ),
  today: call(Schema.Null, Schema.Struct({ local: Schema.String, utc: Schema.String })),
  currencies: call(Schema.Null, Schema.Array(Schema.Struct({ code: CurrencyCodeSchema, name: Schema.String, symbol: Schema.String, decimals: Schema.Number }))),
}

export type Bridge = typeof BRIDGE
/** The implementation that scripts/ios-ledger.ts must provide: each call takes its input and answers its output. */
export type BridgeCalls = { readonly [K in keyof Bridge]: (data: Bridge[K]['input']['Type']) => Bridge[K]['output']['Type'] }
