// Regression test for the lazy PDF preview module loader: a second tile that
// renders while the chunk is still loading must transition to ready even if
// the chunk resolves before its effect runs, and a failed load must retry.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type StateUpdater<T> = T | ((current: T) => T)
type HookSlot = {
  state: unknown
  setState: (next: StateUpdater<unknown>) => void
  effect: (() => undefined | (() => void)) | null
}

let activeSlot: HookSlot | null = null

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const slot = activeSlot
      if (!slot) throw new Error('useState called outside a test slot')
      if (slot.state === undefined) {
        slot.state = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      return [slot.state as T, slot.setState as (next: StateUpdater<T>) => void] as const
    },
    useEffect: (effect: () => undefined | (() => void)) => {
      const slot = activeSlot
      if (!slot) throw new Error('useEffect called outside a test slot')
      slot.effect = effect
    },
  }
})

function createSlot(): HookSlot {
  const slot: HookSlot = {
    state: undefined,
    setState: (next) => {
      slot.state = typeof next === 'function' ? (next as (current: unknown) => unknown)(slot.state) : next
    },
    effect: null,
  }
  return slot
}

function renderInSlot<T>(slot: HookSlot, fn: () => T): T {
  activeSlot = slot
  try {
    return fn()
  } finally {
    activeSlot = null
  }
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('usePreviewModule', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('transitions a second tile to ready when the preview chunk finishes between render and effect', async () => {
    let resolveChunk!: (value: { PdfThumbnail: () => null; PdfViewer: () => null }) => void
    const chunkPromise = new Promise<{ PdfThumbnail: () => null; PdfViewer: () => null }>((resolve) => {
      resolveChunk = resolve
    })
    vi.doMock('../src/client/components/pdf-preview', () => chunkPromise)

    const { usePreviewModule } = await import('../src/client/components/expense-documents')

    // Tile 1 renders and starts the dynamic import.
    const tile1 = createSlot()
    expect(renderInSlot(tile1, usePreviewModule)).toEqual({ status: 'loading', module: null })
    const cleanup1 = tile1.effect?.()

    // Tile 2 renders while the import is still pending, before tile 2's effect runs.
    const tile2 = createSlot()
    expect(renderInSlot(tile2, usePreviewModule)).toEqual({ status: 'loading', module: null })

    // The chunk finishes loading after tile 2 rendered, before tile 2's effect runs.
    const fakeModule = { PdfThumbnail: () => null, PdfViewer: () => null }
    resolveChunk(fakeModule)
    await flushMicrotasks()
    expect(tile1.state).toEqual({ status: 'ready', module: expect.objectContaining({ PdfThumbnail: fakeModule.PdfThumbnail }) })

    // Now tile 2's effect runs: it must still transition tile 2 out of loading.
    const cleanup2 = tile2.effect?.()
    await flushMicrotasks()
    expect(tile2.state).toEqual({ status: 'ready', module: expect.objectContaining({ PdfThumbnail: fakeModule.PdfThumbnail }) })

    cleanup1?.()
    cleanup2?.()
  })

  it('retries loading on a later mount after a failed dynamic import', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let attempts = 0
    vi.doMock('../src/client/components/pdf-preview', () => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('network reset'))
      return Promise.resolve({ PdfThumbnail: () => null, PdfViewer: () => null })
    })

    const { usePreviewModule } = await import('../src/client/components/expense-documents')

    const first = createSlot()
    renderInSlot(first, usePreviewModule)
    const cleanup1 = first.effect?.()
    await flushMicrotasks()
    expect(first.state).toEqual({ status: 'failed', module: null })

    const second = createSlot()
    renderInSlot(second, usePreviewModule)
    const cleanup2 = second.effect?.()
    await flushMicrotasks()
    expect(second.state).toEqual({ status: 'ready', module: expect.any(Object) })

    cleanup1?.()
    cleanup2?.()
    errorSpy.mockRestore()
  })
})
