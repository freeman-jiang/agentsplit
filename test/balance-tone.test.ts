import { describe, expect, test } from 'vitest'
import { isZero, magnitude, NET_CLASS, netTone } from '../src/client/components/balance/net'
import { expenseRowFigures } from '../src/client/components/expense-row/figures'

const names = new Map([
  ['a', 'Alice'],
  ['b', 'Bob'],
])

describe('balance net tones', () => {
  test('maps zero balances to the muted class, debts to owe, and credits to owed', () => {
    for (const zero of ['0', '0.00', '-0.00', '0.000']) {
      expect(isZero(zero), zero).toBe(true)
      expect(netTone(zero), zero).toBe('zero')
      expect(NET_CLASS[netTone(zero)], zero).toBe('text-muted-foreground')
    }
    expect(magnitude('-0.00')).toBe('0.00')
    expect(netTone('-12.30')).toBe('owe')
    expect(NET_CLASS[netTone('-12.30')]).toBe('text-owe')
    expect(netTone('12.30')).toBe('owed')
    expect(NET_CLASS[netTone('12.30')]).toBe('text-owed')
  })
})

describe('expenseRowFigures zero share tone', () => {
  test('uses neutral tone when the viewer receives a refund with a zero share', () => {
    const figures = expenseRowFigures({
      expense: {
        kind: 'expense',
        currency: 'USD',
        amount: '-50.00',
        payers: [{ participantId: 'a', amount: '-50.00' }],
        shares: [{ participantId: 'b', amount: '-50.00' }],
      },
      viewer: 'a',
      names,
    })
    expect(figures.personal).toEqual({ label: 'your share', amount: '0.00', tone: 'neutral' })
  })

  test('keeps positive tone when the viewer has a nonzero share of a refund', () => {
    const figures = expenseRowFigures({
      expense: {
        kind: 'expense',
        currency: 'USD',
        amount: '-50.00',
        payers: [{ participantId: 'a', amount: '-50.00' }],
        shares: [
          { participantId: 'a', amount: '-25.00' },
          { participantId: 'b', amount: '-25.00' },
        ],
      },
      viewer: 'a',
      names,
    })
    expect(figures.personal).toEqual({ label: 'your share', amount: '25.00', tone: 'positive' })
  })
})
