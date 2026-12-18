import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '../src/client/styles.css'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Film } from './film'

export type FilmController = {
  ready: () => Promise<void>
  setTime: (time: number) => Promise<void>
}

declare global {
  interface Window {
    __film?: FilmController
  }
}

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('Missing #root')

const root = createRoot(rootEl)

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve())
  })
}

async function waitForImages(): Promise<void> {
  const images = Array.from(document.images)
  if (images.length === 0) return
  await Promise.all(
    images.map(async (img) => {
      if (!img.complete) {
        await new Promise<void>((resolve, reject) => {
          img.addEventListener('load', () => resolve(), { once: true })
          img.addEventListener('error', () => reject(new Error(`Image failed to load: ${img.currentSrc || img.src}`)), { once: true })
        })
      }
      if (img.naturalWidth === 0) {
        throw new Error(`Image decoded with zero width: ${img.currentSrc || img.src}`)
      }
      if (typeof img.decode === 'function') {
        await img.decode()
      }
    }),
  )
}

function renderTime(time: number): void {
  flushSync(() => {
    root.render(<Film time={time} />)
  })
}

async function waitReady(): Promise<void> {
  await Promise.all([
    document.fonts.load('400 24px "Geist Serif"'),
    document.fonts.load('400 16px "Geist Variable"'),
    document.fonts.load('500 16px "Geist Variable"'),
    document.fonts.load('600 16px "Geist Variable"'),
    document.fonts.load('400 16px "Geist Mono Variable"'),
  ])
  await document.fonts.ready
  await waitForImages()
  await nextFrame()
  await nextFrame()
}

const params = new URLSearchParams(window.location.search)
const initialParam = params.get('t')
const initialTime = initialParam === null ? 0 : Number(initialParam)
if (!Number.isFinite(initialTime)) {
  throw new Error(`Invalid ?t query parameter: ${initialParam}`)
}

renderTime(initialTime)

window.__film = {
  ready: waitReady,
  async setTime(time: number): Promise<void> {
    renderTime(time)
    await waitForImages()
    await nextFrame()
  },
}
