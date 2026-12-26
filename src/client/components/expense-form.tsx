// The expense create and edit form, ported from the current app's
// src/app/groups/[groupId]/expenses/expense-form.tsx, with several payers.
// validateExpense checks the draft here and again on the server. The same form
// edits ungrouped (private) expenses, with the current app's privateExpense options.
import { Link } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { cn } from '~/client/cn'
import { money } from '~/client/components/money'
import { Button } from '~/client/ui/button'
import { Checkbox } from '~/client/ui/checkbox'
import { ChoiceSelect } from '~/client/ui/choice-select'
import { CurrencySelect } from '~/client/ui/currency-select'
import { DisclosureSummary } from '~/client/ui/disclosure'
import { Input } from '~/client/ui/input'
import { Label } from '~/client/ui/label'
import { NativeSelect } from '~/client/ui/native-select'
import { Textarea } from '~/client/ui/textarea'
import type { ExpenseDetail, Participant, Reference } from '~/shared/api'
import { CURRENCIES } from '~/shared/currencies'
import { privatePeopleIssue } from '~/shared/expense-rules'
import { LIMITS } from '~/shared/limits'
import { formatMinor, minor } from '~/shared/minor'
import { RECURRENCE_LABELS, RECURRENCES, SPLIT_MODE_LABELS, SPLIT_MODES, type SplitMode } from '~/shared/vocabulary'
import { EntryAttribution } from './attribution'
import { DeleteDialog } from './delete-dialog'
import { ExpenseDocuments } from './expense-documents'
import { amountInput, autoAmounts, check, editForm, isIncome, keypads, payerRemainderParts, saveSplitDefaults, signControls, toInput, type FormEdit, type FormIssue, type FormState } from './expense-form-state'
import { browserSeparator, checkEntry, entryText } from './number-entry'
import { useEntryWrite, type EntryTarget } from './entry-write'
import { labelsOf, personLabel, selectable } from '~/client/components/people'

type DetailData = typeof ExpenseDetail.Type
type ReferenceData = typeof Reference.Type

const SPLIT_OPTIONS = SPLIT_MODES.map((mode) => ({ value: mode, label: SPLIT_MODE_LABELS[mode] }))
const RECURRENCE_OPTIONS = RECURRENCES.map((rule) => ({ value: rule, label: RECURRENCE_LABELS[rule] }))
/** Each split mode's weight input: what it asks for, and the unit beside it (null: the currency's symbol). Evenly has none. */
const WEIGHT_INPUTS = {
  evenly: null,
  shares: { noun: 'shares', unit: 'share(s)' },
  percentage: { noun: 'percentage', unit: '%' },
  amount: { noun: 'amount', unit: null },
} as const satisfies Record<SplitMode, { noun: string; unit: string | null } | null>

function Field(props: { id: string; label: ReactNode; error?: string | undefined; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      {props.children}
      {props.hint && <p className="text-xs text-muted-foreground">{props.hint}</p>}
      {props.error && (
        <p id={`${props.id}-error`} className="text-sm text-destructive">
          {props.error}
        </p>
      )}
    </div>
  )
}

const PRIVATE_HINT = 'Changes go to this expense’s private log.'

/** The sign control beside a money field: the decimal and numeric keypads have no minus key. */
function SignButton(props: { label: string; negative: boolean; onClick: () => void; className?: string }) {
  return (
    <Button type="button" variant="outline" aria-label={props.label} aria-pressed={props.negative} className={cn('w-10 shrink-0 px-0', props.className)} onClick={props.onClick}>
      <span aria-hidden="true">±</span>
    </Button>
  )
}

export type ExpenseHeading = { state: FormState; locked: boolean }

type ExpenseFormProps = {
  participants: ReadonlyArray<typeof Participant.Type>
  reference: ReferenceData
  target: EntryTarget
  initial: FormState
  heading?: (data: ExpenseHeading) => ReactNode
} & ({ mode: 'create'; expenseId: string } | { mode: 'edit'; detail: DetailData; onReload: () => void })

export function ExpenseForm(props: ExpenseFormProps) {
  const { reference, target } = props
  const saved = props.mode === 'edit' ? props.detail.expense : null
  // A deleted person stays in an expense that already names them, and nowhere else.
  const participants = useMemo(
    () => selectable({ people: props.participants, keep: saved ? [...saved.payers, ...saved.shares].map((p) => p.participantId) : [] }),
    [props.participants, saved],
  )
  const isPrivate = target.privateExpense
  const write = useEntryWrite({
    target,
    entry: props.mode === 'create' ? { mode: 'create', expenseId: props.expenseId } : { mode: 'edit', expenseId: props.detail.expense.id, revision: props.detail.expense.revision },
    noun: 'expense',
  })
  const [state, setState] = useState<FormState>(props.initial)
  const [uploading, setUploading] = useState(false)
  const [submits, setSubmits] = useState(0)
  const submitted = submits > 0
  const form = useRef<HTMLFormElement>(null)
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set())
  // The browser's decimal separator: the fields show it, and the form state keeps a period (number-entry.ts).
  const [separator] = useState(browserSeparator)
  const shownText = (text: string) => entryText({ text, separator })
  const order = useMemo(() => participants.map((p) => p.id), [participants])
  const names = useMemo(() => labelsOf(participants), [participants])

  const set = (fields: Extract<FormEdit, { type: 'fields' }>['fields']) => apply({ type: 'fields', fields })
  const apply = (edit: FormEdit) => setState((s) => editForm(s, order, edit))
  const touch = (field: string) => setTouched((t) => new Set(t).add(field))
  const income = isIncome(state.amount)
  const noun = income ? 'income' : 'expense'
  const checked = check(state, order, separator)
  const { preview } = checked
  // A private expense keeps its people: each one pays or shares (P-UNGROUP-48).
  const peopleIssue = isPrivate ? privatePeopleIssue({ op: props.mode === 'create' ? 'create' : 'update', draft: checked.draft, people: order }) : null
  const issues = peopleIssue ? [...checked.issues, { field: 'shares', message: peopleIssue }] : checked.issues
  // A field's text that is wrong as typed shows at once; anything else after a blur or a save.
  const visible = (issue: FormIssue | undefined, field: string) => (issue && (issue.live || submitted || touched.has(field)) ? issue.message : undefined)
  const shown = (field: string) => visible(issues.find((i) => i.field === field && !i.row), field)
  const rowError = (list: 'shares' | 'payers', id: string) => visible(issues.find((i) => i.row?.list === list && i.row.participantId === id), list)
  const pads = keypads(state)
  const signs = signControls(state, order)
  // Text that is wrong as typed is marked on its field; the save waits until it is fixed.
  const blocked = issues.some((i) => i.live)
  const auto = state.splitMode === 'amount' ? autoAmounts(state, order) : new Map<string, string>()
  const allSelected = order.every((id) => state.selected[id])
  const weightInput = WEIGHT_INPUTS[state.splitMode]
  const category = reference.categories.find((c) => c.id === state.categoryId)
  const headingVerb = props.mode === 'create' ? 'Add' : 'Edit'

  const setAmount = (amount: string) => apply({ type: 'amount', amount })
  const setMode = (splitMode: SplitMode) => apply({ type: 'splitMode', splitMode })

  // After each submit renders its field errors, the first marked field takes the focus.
  useEffect(() => {
    if (submits > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [submits])

  const submit = async () => {
    if (uploading || write.busy) return
    setSubmits((n) => n + 1)
    write.clearFailure()
    const { draft, resolved } = checked
    if (issues.length || !resolved) return
    const { groupId } = target
    await write.submit(toInput({ draft, resolved, documents: state.documents }), () => {
      if (state.saveDefault && groupId !== null) saveSplitDefaults({ groupId, state, participants: order })
    })
  }
  const { busy, failure } = write

  const sharesError = shown('shares')
  const payersError = shown('payers')
  const remainder = state.payerMode === 'several' ? payerRemainderParts(state, order) : null

  return (
    <form
      ref={form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      className="space-y-4 wrap-anywhere"
    >
      {props.heading ? props.heading({ state, locked: busy || write.unconfirmed || uploading || state.documents.length > 0 }) : (
        <h2 className="text-xl font-semibold tracking-tight">
          {headingVerb} {noun}
        </h2>
      )}
      {props.mode === 'edit' && <EntryAttribution attribution={props.detail.attribution} createdAt={props.detail.expense.createdAt} />}

      <div className="space-y-6">

        <section className="space-y-2 rounded-2xl border bg-card p-4 sm:space-y-3 sm:px-6 sm:py-5" aria-label={income ? 'Income details' : 'Expense details'}>
          <Field id="title" label="Description" error={shown('title')}>
            <Input
              id="title"
              className="h-11"
              placeholder={income ? 'Income title' : 'Expense title'}
              value={state.title}
              aria-invalid={!!shown('title')}
              onChange={(e) => set({ title: e.target.value })}
              onBlur={() => touch('title')}
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2 sm:gap-4">
            <Field id="amount" label="Amount" error={shown('amount')}>
              <div className="flex gap-2">
                <Input
                  id="amount"
                  inputMode={pads.amount}
                  placeholder={pads.amount === 'numeric' ? '0' : shownText('0.00')}
                  className="h-11 min-w-0 flex-1 text-xl! font-semibold num placeholder:font-normal placeholder:text-muted-foreground/70"
                  value={shownText(state.amount)}
                  aria-invalid={!!shown('amount')}
                  aria-describedby={shown('amount') ? 'amount-error' : undefined}
                  onFocus={({ target }) => {
                    if (target.value === '-') target.setSelectionRange(1, 1)
                    else target.select()
                  }}
                  onChange={(e) => setAmount(shownText(e.target.value))}
                  onBlur={() => touch('amount')}
                />
                <SignButton label="Negative amount" negative={income} className="h-11" onClick={() => apply({ type: 'negate', field: 'amount' })} />
                <CurrencySelect
                  id="currency"
                  aria-label={income ? 'Currency of income' : 'Currency of expense'}
                  compact
                  value={state.currency}
                  onChange={(currency) => apply({ type: 'currency', currency })}
                  wrapperClassName="w-24 shrink-0"
                  className="h-11"
                />
              </div>
            </Field>
            <Field id="date" label={income ? 'Income date' : 'Expense date'} error={shown('expenseDate')}>
              <Input
                id="date"
                type="date"
                // The browser's calendar glyph is heavier than the other icons: quiet until hovered.
              className="block h-11 [&::-webkit-calendar-picker-indicator]:opacity-50 [&::-webkit-calendar-picker-indicator]:hover:opacity-100"
                value={state.expenseDate}
                aria-invalid={!!shown('expenseDate')}
                onChange={(e) => set({ expenseDate: e.target.value })}
                onBlur={() => touch('expenseDate')}
              />
            </Field>
          </div>
          <Field id="vendor" label="Vendor (optional)" error={shown('vendor')}>
            <Input id="vendor" className="h-11" maxLength={LIMITS.vendorMax} value={state.vendor} onChange={(e) => set({ vendor: e.target.value })} onBlur={() => touch('vendor')} />
          </Field>

          <fieldset className="space-y-1.5">
            <legend className="text-sm leading-none font-medium">{income ? 'Received by' : 'Paid by'}</legend>
            {state.payerMode === 'one' ? (
              <NativeSelect id="payer" className="h-11" aria-label={income ? 'Received by' : 'Paid by'} value={state.payer} aria-invalid={!!payersError} onChange={(e) => set({ payer: e.target.value })}>
                <option value="">Choose a person</option>
                {participants.map((p) => (
                  <option key={p.id} value={p.id}>
                    {personLabel(p)}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <ul className="divide-y">
                {participants.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
                    <Label htmlFor={`payer-${p.id}`} className="font-normal">
                      {personLabel(p)}
                    </Label>
                    <div className="text-right">
                      <div className="flex justify-end gap-2">
                        {signs.payers[p.id] && (
                          <SignButton
                            label={`Negative amount paid by ${p.name}`}
                            negative={isIncome(state.payerAmounts[p.id] ?? '')}
                            onClick={() => apply({ type: 'negate', field: 'payers', participantId: p.id })}
                          />
                        )}
                        <Input
                          id={`payer-${p.id}`}
                          inputMode={pads.payers}
                          placeholder="0"
                          className="w-32 text-right num"
                          value={shownText(state.payerAmounts[p.id] ?? '')}
                          aria-invalid={!!rowError('payers', p.id)}
                          aria-describedby={rowError('payers', p.id) ? `payer-${p.id}-error` : undefined}
                          onChange={(e) => apply({ type: 'payerAmount', participantId: p.id, amount: shownText(e.target.value) })}
                          onBlur={() => touch('payers')}
                        />
                      </div>
                      {rowError('payers', p.id) && (
                        <p id={`payer-${p.id}-error`} className="mt-1 text-xs text-destructive">
                          {rowError('payers', p.id)}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {remainder !== null && (
              <p className="text-xs text-muted-foreground" data-testid="payer-remainder">
                {remainder.before}
                <span className="num">{remainder.amount}</span>
                {remainder.after}
              </p>
            )}
            {payersError && <p className="text-sm text-destructive">{payersError}</p>}
            <Button
              type="button"
              variant="link"
              className="h-auto p-0 underline underline-offset-4"
              onClick={() =>
                apply({ type: 'payerMode', payerMode: state.payerMode === 'one' ? 'several' : 'one' })
              }
            >
              {state.payerMode === 'one' ? 'Several people paid' : 'One person paid'}
            </Button>
          </fieldset>
        </section>

        <section className="space-y-3 rounded-2xl border bg-card p-4 sm:px-6 sm:py-5" aria-labelledby="paid-for">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="paid-for" className="text-base font-semibold leading-tight">
              {income ? 'Received for' : 'Paid for'}
            </h3>
            <Button
              type="button"
              variant="link"
              className="h-auto p-0 underline underline-offset-4"
              onClick={() => apply({ type: 'selectAll', selected: !allSelected })}
            >
              {allSelected ? 'Select none' : 'Select all'}
            </Button>
          </div>
          <Field id="split-mode" label="Split mode">
            <ChoiceSelect id="split-mode" className="h-11" value={state.splitMode} options={SPLIT_OPTIONS} onChange={setMode} />
          </Field>
          <ul className="divide-y">
            {participants.map((p) => {
              const selected = !!state.selected[p.id]
              const input = state.splitMode === 'amount' ? amountInput(state, auto, p.id) : { value: state.weights[p.id] ?? '', placeholder: '' }
              const error = rowError('shares', p.id)
              return (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 sm:py-2">
                  <div className="flex items-center gap-2 pointer-coarse:min-h-11">
                    <Checkbox
                      id={`share-${p.id}`}
                      checked={selected}
                      onCheckedChange={(value) => apply({ type: 'select', participantId: p.id, selected: value === true })}
                    />
                    <Label htmlFor={`share-${p.id}`} className="font-normal">
                      {personLabel(p)}
                    </Label>
                  </div>
                  <div className="flex items-center gap-3">
                    {selected && state.kind !== 'payment' && preview?.get(p.id) !== undefined && (
                      <span className="text-sm num text-muted-foreground" data-testid="share-preview">
                        {money(preview.get(p.id) ?? '0', state.currency)}
                      </span>
                    )}
                    {weightInput && (
                      <div className="flex items-center gap-1">
                        {selected && signs.shares[p.id] && (
                          <SignButton
                            label={`Negative amount for ${p.name}`}
                            negative={isIncome(input.value)}
                            className="me-1"
                            onClick={() => apply({ type: 'negate', field: 'shares', participantId: p.id })}
                          />
                        )}
                        <Input
                          aria-label={`${p.name} ${weightInput.noun}`}
                          inputMode={pads.shares}
                          disabled={!selected}
                          className="w-24 text-right num"
                          value={selected ? shownText(input.value) : ''}
                          placeholder={shownText(input.placeholder)}
                          aria-invalid={!!error}
                          aria-describedby={error ? `share-${p.id}-error` : undefined}
                          onChange={(e) => apply({ type: 'weight', participantId: p.id, weight: shownText(e.target.value) })}
                          onBlur={() => touch('shares')}
                        />
                        <span className="w-14 text-xs text-muted-foreground">
                          {weightInput.unit ?? CURRENCIES[state.currency].symbol}
                        </span>
                      </div>
                    )}
                  </div>
                  {error && (
                    <p id={`share-${p.id}-error`} className="w-full text-xs text-destructive">
                      {error}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          {sharesError && (
            <p role="alert" className="text-sm text-destructive">
              {sharesError}
            </p>
          )}
        </section>

        <div className="divide-y rounded-2xl border bg-card">
          <details className="px-4 py-1.5 sm:px-6" open={!!state.notes || state.documents.length > 0 || !!shown('notes')}>
            <DisclosureSummary>Notes and receipts</DisclosureSummary>
            <div className="space-y-4 pt-2 pb-3">
              <Field id="notes" label="Notes" error={shown('notes')}>
                <Textarea id="notes" rows={4} value={state.notes} onChange={(e) => set({ notes: e.target.value })} onBlur={() => touch('notes')} />
              </Field>
              {/* A new private expense has no context to store receipts in yet (P-UNGROUP-14, P-UNGROUP-15). */}
              {target.groupId !== null && (
                <div className="space-y-1.5">
                  <p className="text-sm font-medium">Receipts</p>
                  <p className="text-xs text-muted-foreground">Choose or drop JPEG, PNG, or PDF files.</p>
                  <ExpenseDocuments key={target.groupId} groupId={target.groupId} busy={busy || uploading} setUploading={setUploading} documents={state.documents} onChange={(documents) => set({ documents })} />
                </div>
              )}
            </div>
          </details>

          <details className="px-4 py-1.5 sm:px-6" open={state.kind === 'payment' || state.recurrence !== 'none'}>
            <DisclosureSummary>
              More options
              <span className="ml-2 font-normal text-muted-foreground">
                {category?.name ?? 'General'} · {RECURRENCE_LABELS[state.recurrence]}
              </span>
            </DisclosureSummary>
            <div className="space-y-4 pt-2 pb-3">
              <Field id="category" label="Category">
                <NativeSelect id="category" className="h-11" value={String(state.categoryId)} onChange={(e) => set({ categoryId: Number(e.target.value) })}>
                  {[...new Set(reference.categories.map((c) => c.grouping))].map((grouping) => (
                    <optgroup key={grouping} label={grouping}>
                      {reference.categories
                        .filter((c) => c.grouping === grouping)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </NativeSelect>
              </Field>
              <Field
                id="recurrence"
                label="Repeat"
                hint={
                  props.mode === 'edit' && props.detail.nextOccurrence
                    ? `The next copy is added on ${props.detail.nextOccurrence}. Choose None to stop.`
                    : 'How often to add this expense again.'
                }
              >
                <ChoiceSelect id="recurrence" className="h-11" disabled={isPrivate} value={state.recurrence} options={RECURRENCE_OPTIONS} onChange={(recurrence) => set({ recurrence })} />
              </Field>
              {!income && !isPrivate && (
                <div className="flex items-center gap-2 pointer-coarse:min-h-11">
                  <Checkbox id="is-payment" checked={state.kind === 'payment'} onCheckedChange={(value) => set({ kind: value === true ? 'payment' : 'expense' })} />
                  <Label htmlFor="is-payment" className="font-normal">
                    This is a payment
                  </Label>
                </div>
              )}
              {/* Each private expense has its own people, so a saved default would never apply again. */}
              {!isPrivate && (
                <div className="flex items-center gap-2 pointer-coarse:min-h-11">
                  <Checkbox id="save-default" checked={state.saveDefault} onCheckedChange={(value) => set({ saveDefault: value === true })} />
                  <Label htmlFor="save-default" className="font-normal">
                    Save this split as the default
                  </Label>
                </div>
              )}
            </div>
          </details>
        </div>

        {failure && (
          <div role="alert" className="space-y-2 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
            <p>{failure.message}</p>
            {failure.kind === 'conflict' && props.mode === 'edit' && (
              <Button type="button" variant="outline" size="sm" onClick={props.onReload}>
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                Load the latest version
              </Button>
            )}
          </div>
        )}
        {submitted && issues.length > 0 && !failure && (
          <p role="alert" className="text-sm text-destructive">
            Fix the fields marked above, then save again.
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-4 sm:rounded-2xl sm:border sm:bg-card sm:py-4 sm:ps-6 sm:pe-4">
          <Summary state={state} names={names} hint={isPrivate ? PRIVATE_HINT : 'Changes go to the group’s log.'} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || uploading || blocked}>
              {props.mode === 'create' && <Plus className="h-4 w-4" aria-hidden="true" />}
              {props.mode === 'create' ? (busy ? 'Adding…' : `Add ${noun}`) : busy ? 'Saving…' : 'Save changes'}
            </Button>
            {props.mode === 'edit' && (
              <DeleteDialog
                trigger={
                  <Button variant="destructive">
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    Delete {noun}
                  </Button>
                }
                title="Delete this expense?"
                description={isPrivate ? 'It is removed from the list and the balances. The private log keeps its history.' : 'It is removed from the list and the balances. The group’s log keeps its history.'}
                onConfirm={write.remove}
              />
            )}
            <Button type="button" variant="ghost" asChild>
              <Link {...target.back}>Cancel</Link>
            </Button>
          </div>
        </div>
      </div>
    </form>
  )
}

/** The wide-screen summary (P-EXP-48). */
function Summary(props: { state: FormState; names: ReadonlyMap<string, string>; hint: string }) {
  const { state } = props
  // The separator only names the problem, which the summary does not show.
  const entry = checkEntry({ text: state.amount, kind: 'total', currency: state.currency, separator: '.' })
  const valid = entry.ok
  // Without a valid amount the total shows a muted zero, like the field's placeholder.
  const amount = money(entry.ok ? entry.text : formatMinor({ amount: minor(0n), currency: state.currency }), state.currency)
  const payers =
    state.payerMode === 'one'
      ? props.names.get(state.payer)
      : Object.keys(state.payerAmounts)
          .filter((id) => state.payerAmounts[id]?.trim())
          .map((id) => props.names.get(id))
          .join(', ')
  const people = Object.values(state.selected).filter(Boolean).length
  return (
    <aside className="hidden min-w-0 text-sm sm:block" aria-label="Expense total">
      <p className={cn('text-xl font-semibold num', !valid && 'text-muted-foreground')}>{amount}</p>
      <p className="text-muted-foreground">
        {state.currency} · {payers || 'No payer yet'} · {people} {people === 1 ? 'person' : 'people'}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">{props.hint}</p>
    </aside>
  )
}
