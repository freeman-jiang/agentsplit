import { Effect, Layer } from 'effect'
import { todayUtc } from '../../shared/dates'
import * as balances from '../balances'
import * as expenses from '../expenses'
import * as recurring from '../recurring'
import { Api, publicRead, read, SignIn, write } from '../rpc'

export const ExpensesHandlers = Layer.mergeAll(
  Api.toLayerHandler('categories.list', () => publicRead((db) => expenses.listCategories(db))),
  Api.toLayerHandler('reference.get', () =>
    Effect.flatMap(SignIn, ({ providers }) => Effect.map(publicRead((db) => expenses.getReference(db)), (reference) => ({ ...reference, signInProviders: providers }))),
  ),
  Api.toLayerHandler('expenses.detail', ({ groupId, expenseId }) =>
    read((db, principal) => expenses.getExpenseDetail(db, { principal, groupId, expenseId })),
  ),
  Api.toLayerHandler('expenses.locate', ({ expenseId }) => read((db, principal) => expenses.locateExpense(db, { principal, expenseId }))),
  Api.toLayerHandler('balances.list', ({ groupId, currency }) =>
    read((db, principal) => balances.listBalances(db, { principal, groupId, ...(currency ? { currency } : {}) })),
  ),
  Api.toLayerHandler('recurring.list', ({ groupId }) => read((db, principal) => recurring.listRecurring(db, { principal, groupId }))),
  Api.toLayerHandler('recurring.process', ({ groupId }) => write((db, principal) => recurring.processGroup(db, { principal, groupId, today: todayUtc() }))),
)
