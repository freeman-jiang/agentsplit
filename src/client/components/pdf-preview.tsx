// PDF receipts drawn on the page with PDF.js: the first page in the gallery
// tile, and every page in the viewer. PDF.js is large, so expense-documents.tsx
// loads this module with import(), only when an expense has a PDF.
//
// A PDF can come from any member or agent, so it only ever becomes pixels on a
// canvas: no script of the PDF runs (this module loads no scripting sandbox),
// no annotation, link or form becomes an element, and nothing loads from
// another origin. The legacy build is the same version with polyfills: the
// other one calls Map.getOrInsertComputed, which many phones in use do not have.
import { ChevronLeft, ChevronRight, MoveHorizontal, ZoomIn, ZoomOut } from 'lucide-react'
import { AnnotationMode, getDocument, GlobalWorkerOptions, PDFWorker, PixelsPerInch, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Button } from '~/client/ui/button'
import { receiptPreviewPath } from '~/shared/paths'
import { jobQueue, openCache, untilAborted } from './pdf-cache'
import { canvasScale, MAX_ZOOM, MIN_ZOOM, pageAt, pageScale, zoomStep, type Size, type Zoom } from './pdf-geometry'

GlobalWorkerOptions.workerSrc = workerUrl

/**
 * Files that PDF.js loads by name from a folder, when a PDF needs them
 * (vite.config.ts keeps their names). Without them the page is blank, with no
 * error: the decoders of scanned images (fax, JBIG2 and JPEG 2000), in plain
 * JavaScript because the page's policy blocks their WebAssembly, and the
 * character maps of Chinese, Japanese and Korean text whose font is not embedded.
 */
const folderOf = (files: Record<string, string>) => new URL('.', new URL(Object.values(files)[0] ?? '', window.location.href)).href
const DECODERS = folderOf(import.meta.glob<string>('/node_modules/pdfjs-dist/wasm/*_nowasm_fallback.js', { query: '?url&no-inline', import: 'default', eager: true }))
const CHARACTER_MAPS = folderOf(import.meta.glob<string>('/node_modules/pdfjs-dist/cmaps/*.bcmap', { query: '?url&no-inline', import: 'default', eager: true }))

/** How long a PDF may take to load. The server ends a slower transfer too. */
const OPEN_MS = 60_000
/** How long one page may take to draw while the tab is visible: browsers draw nothing in a hidden one. */
const DRAW_SECONDS = 30
/** The largest image that a page may decode, in pixels: a letter page at 600 dpi has 34 million. A small file can claim far more memory than a phone has. */
const MAX_IMAGE_PIXELS = 64 * 1024 * 1024
/** The most pages the viewer mounts at once, so a small PDF with an inflated /Count cannot hang the tab. */
const MAX_VIEWER_PAGES = 100
/** Space around the pages of the viewer, in pixels (p-3 and gap-3). */
const GUTTER = 12

/** Releases replaced or hidden canvas backing stores right away rather than waiting for GC (Safari canvas memory limit). */
function clearCanvases(container: HTMLElement) {
  for (const canvas of container.querySelectorAll('canvas')) {
    canvas.width = 0
    canvas.height = 0
  }
}

type OpenPdf = { readonly path: string; readonly document: PDFDocumentProxy; readonly firstPage: Size; readonly close: () => void }

/** A page's size in CSS pixels, printed size. */
const sizeOf = (page: PDFPageProxy): Size => page.getViewport({ scale: PixelsPerInch.PDF_TO_CSS_UNITS })

async function openPdf(path: string, signal: AbortSignal): Promise<OpenPdf> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(OPEN_MS)])
  const response = await fetch(path, { credentials: 'same-origin', signal: limit })
  if (!response.ok) throw new Error(`The PDF did not load (${response.status})`)
  const data = new Uint8Array(await response.arrayBuffer())
  limit.throwIfAborted()
  // Each document has its own worker, so a PDF that never finishes stops only itself.
  const worker = new PDFWorker()
  const task = getDocument({ data, worker, useWasm: false, wasmUrl: DECODERS, cMapUrl: CHARACTER_MAPS, maxImageSize: MAX_IMAGE_PIXELS })
  const close = () => {
    // destroy() waits for the worker's answer, which a stuck worker never gives.
    const timer = setTimeout(() => worker.destroy(), 1000)
    void task
      .destroy()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer)
        worker.destroy()
      })
  }
  try {
    const document = await untilAborted(task.promise, limit)
    return { path, document, firstPage: sizeOf(await untilAborted(document.getPage(1), limit)), close }
  } catch (error) {
    close()
    throw error
  }
}

/** The tile and the viewer share each document, so opening a receipt does not download it again. */
const documents = openCache<OpenPdf>({ max: 8, open: openPdf, close: (opened) => opened.close() })
/** An expense can have 100 receipts: their thumbnails load two at a time. */
const thumbnails = jobQueue(2)

/** Draws a page on a new canvas, so the canvas on screen stays until the new one is complete. `scaleOf` gives the scale for the page's printed size. */
async function drawPage(data: { opened: OpenPdf; number: number; scaleOf: (size: Size) => number; signal: AbortSignal }): Promise<{ canvas: HTMLCanvasElement; page: PDFPageProxy; size: Size }> {
  const { opened, number } = data
  const timeout = new AbortController()
  let left = DRAW_SECONDS
  const clock = setInterval(() => {
    if (window.document.hidden || --left > 0) return
    timeout.abort(new Error('Drawing the PDF took too long'))
    documents.discard(opened.path)
  }, 1000)
  const signal = AbortSignal.any([data.signal, timeout.signal])
  try {
    const page = await untilAborted(opened.document.getPage(number), signal)
    const size = sizeOf(page)
    const scale = data.scaleOf(size)
    const shown = { width: size.width * scale, height: size.height * scale }
    const viewport = page.getViewport({ scale: PixelsPerInch.PDF_TO_CSS_UNITS * scale * canvasScale({ size: shown, ratio: window.devicePixelRatio }) })
    const canvas = window.document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(viewport.width))
    canvas.height = Math.max(1, Math.round(viewport.height))
    signal.throwIfAborted()
    const task = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE })
    const cancel = () => task.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await task.promise
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    return { canvas, page, size }
  } finally {
    clearInterval(clock)
  }
}

/** The first page, large enough to cover `box`. It holds the document only while it draws, so a long gallery does not keep every PDF open. */
const drawThumbnail = (data: { path: string; box: HTMLElement; signal: AbortSignal }) =>
  thumbnails(async () => {
    const lease = documents.hold(data.path)
    try {
      const opened = await untilAborted(lease.value, data.signal)
      const cover = (size: Size) => Math.max(data.box.clientWidth / size.width, data.box.clientHeight / size.height)
      const { canvas, page } = await drawPage({ opened, number: 1, scaleOf: cover, signal: data.signal })
      page.cleanup()
      return canvas
    } finally {
      lease.release()
    }
  }, data.signal)

/** A PDF receipt, and what shows in its place while it loads and when it cannot be drawn. */
export type PreviewProps = { readonly groupId: string; readonly url: string; readonly loading: ReactNode; readonly failed: ReactNode }

/** The first page of a PDF receipt, filling its positioned parent. */
export function PdfThumbnail(props: PreviewProps) {
  const box = useRef<HTMLSpanElement>(null)
  const [state, setState] = useState<'loading' | 'drawn' | 'failed'>('loading')
  const path = receiptPreviewPath(props)
  useEffect(() => {
    const element = box.current
    if (!element) return
    const stop = new AbortController()
    setState('loading')
    // As an image with loading="lazy", a tile out of view does not load.
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        drawThumbnail({ path, box: element, signal: stop.signal }).then(
          (canvas) => {
            if (stop.signal.aborted) {
              canvas.width = 0
              canvas.height = 0
              return
            }
            clearCanvases(element)
            element.replaceChildren(canvas)
            setState('drawn')
          },
          (error: unknown) => {
            if (stop.signal.aborted) return
            console.error('PDF thumbnail failed', error)
            setState('failed')
          },
        )
      },
      { rootMargin: '200px' },
    )
    observer.observe(element)
    return () => {
      observer.disconnect()
      stop.abort()
      clearCanvases(element)
      element.replaceChildren()
    }
  }, [path])
  return (
    <>
      <span ref={box} aria-hidden="true" className="absolute inset-0 [&>canvas]:size-full [&>canvas]:object-cover [&>canvas]:object-top" />
      {state === 'loading' && props.loading}
      {state === 'failed' && props.failed}
    </>
  )
}

type ViewerState = { readonly status: 'loading' } | { readonly status: 'failed' } | { readonly status: 'open'; readonly opened: OpenPdf }

/** Every page of a PDF receipt, with page and zoom controls. It fills its parent, a flex column with a height. */
export function PdfViewer(props: PreviewProps) {
  const [state, setState] = useState<ViewerState>({ status: 'loading' })
  const path = receiptPreviewPath(props)
  useEffect(() => {
    let current = true
    setState({ status: 'loading' })
    const lease = documents.hold(path)
    lease.value.then(
      (opened) => {
        if (current) setState({ status: 'open', opened })
      },
      (error: unknown) => {
        if (!current) return
        console.error('PDF viewer failed', error)
        setState({ status: 'failed' })
      },
    )
    return () => {
      current = false
      lease.release()
    }
  }, [path])
  if (state.status === 'open') return <PdfPages opened={state.opened} />
  return state.status === 'loading' ? props.loading : props.failed
}

/** A control that stays focusable when it has nothing to do, so the keyboard keeps its place at the last page. */
function Control(props: { label: string; icon: ReactNode; off?: boolean; pressed?: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="h-9 w-9 aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-pressed:bg-accent"
      aria-label={props.label}
      title={props.label}
      aria-disabled={props.off}
      aria-pressed={props.pressed}
      onClick={() => {
        if (!props.off) props.onClick()
      }}
    >
      {props.icon}
    </Button>
  )
}

function PdfPages({ opened }: { opened: OpenPdf }) {
  const scroller = useRef<HTMLDivElement>(null)
  const pages = useRef<HTMLDivElement>(null)
  /** Where a button left the scroller. The page that it chose stays the current one until a person scrolls away. */
  const placed = useRef<number | null>(null)
  const [width, setWidth] = useState(0)
  const [zoom, setZoom] = useState<Zoom>('fit')
  const [current, setCurrent] = useState(1)
  // Until a page is drawn, it has the size of the first one, as in most documents.
  const [sizes, setSizes] = useState<Readonly<Record<number, Size>>>({})
  const total = opened.document.numPages
  const count = Math.min(total, MAX_VIEWER_PAGES)
  const available = width - 2 * GUTTER
  const scale = pageScale({ zoom, available, page: sizes[current] ?? opened.firstPage })

  const onSize = useCallback(
    (data: { number: number; size: Size }) =>
      setSizes((known) => {
        const { width, height } = known[data.number] ?? opened.firstPage
        return width === data.size.width && height === data.size.height ? known : { ...known, [data.number]: data.size }
      }),
    [opened],
  )

  /** The place in view: how far into the current page, and how far across. It stays when the zoom or the width of the viewer changes. */
  const place = useRef<{ within: number; across: number } | null>(null)
  const keepPlace = () => {
    const [element, page] = [scroller.current, pages.current?.children[current - 1]]
    if (!element || !(page instanceof HTMLElement)) return
    place.current = { within: (element.scrollTop - page.offsetTop) / page.offsetHeight, across: (element.scrollLeft + element.clientWidth / 2) / element.scrollWidth }
  }
  const restorePlace = useEffectEvent(() => {
    const [element, page, kept] = [scroller.current, pages.current?.children[current - 1], place.current]
    if (!element || !(page instanceof HTMLElement) || !kept) return
    element.scrollTop = page.offsetTop + kept.within * page.offsetHeight
    element.scrollLeft = kept.across * element.scrollWidth - element.clientWidth / 2
    placed.current = element.scrollTop
  })
  useLayoutEffect(() => restorePlace(), [zoom, width])
  const changeZoom = (next: Zoom) => {
    keepPlace()
    setZoom(next)
  }

  const measure = useEffectEvent((element: HTMLElement) => {
    keepPlace()
    setWidth(element.clientWidth)
  })
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    measure(element)
    const observer = new ResizeObserver(() => measure(element))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const tops = () => Array.from(pages.current?.children ?? [], (page) => (page instanceof HTMLElement ? page.offsetTop : 0))
  const goTo = (number: number) => {
    const element = scroller.current
    if (!element) return
    element.scrollTop = (tops()[number - 1] ?? 0) - GUTTER
    placed.current = element.scrollTop
    setCurrent(number)
  }
  const onScroll = () => {
    const element = scroller.current
    if (!element || element.scrollTop === placed.current) return
    placed.current = null
    setCurrent(pageAt({ tops: tops(), middle: element.scrollTop + element.clientHeight / 2 }))
  }

  return (
    <>
      <div role="group" aria-label="PDF controls" className="flex flex-wrap items-center justify-between gap-x-4">
        <div className="flex items-center gap-1">
          <Control label="Previous page" icon={<ChevronLeft className="h-4 w-4" aria-hidden="true" />} off={current <= 1} onClick={() => goTo(current - 1)} />
          <span role="status" className="num min-w-12 text-center text-sm">
            <span className="sr-only">Page </span>
            {`${current} / ${count}`}
          </span>
          <Control label="Next page" icon={<ChevronRight className="h-4 w-4" aria-hidden="true" />} off={current >= count} onClick={() => goTo(current + 1)} />
        </div>
        <div className="flex items-center gap-1">
          <Control label="Zoom out" icon={<ZoomOut className="h-4 w-4" aria-hidden="true" />} off={scale <= MIN_ZOOM} onClick={() => changeZoom(zoomStep({ scale, direction: 'out' }))} />
          <span className="num min-w-12 text-center text-sm">{`${Math.round(scale * 100)}%`}</span>
          <Control label="Zoom in" icon={<ZoomIn className="h-4 w-4" aria-hidden="true" />} off={scale >= MAX_ZOOM} onClick={() => changeZoom(zoomStep({ scale, direction: 'in' }))} />
          <Control label="Fit to width" icon={<MoveHorizontal className="h-4 w-4" aria-hidden="true" />} pressed={zoom === 'fit'} onClick={() => changeZoom('fit')} />
        </div>
      </div>
      {/* The vertical scrollbar always takes its space, so a fitted page cannot change the width that it was fitted to. */}
      <div
        ref={scroller}
        role="region"
        aria-label="PDF pages"
        tabIndex={0}
        onScroll={onScroll}
        className="relative min-h-0 flex-1 overflow-x-auto overflow-y-scroll overscroll-contain rounded-md border bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div ref={pages} className="flex w-max min-w-full flex-col items-center gap-3 p-3">
          {available > 0 &&
            Array.from({ length: count }, (_, index) => (
              <PdfPage key={index} opened={opened} number={index + 1} size={sizes[index + 1] ?? opened.firstPage} zoom={zoom} available={available} root={scroller} onSize={onSize} />
            ))}
        </div>
        {total > count && (
          <p className="px-3 pb-3 text-center text-sm text-muted-foreground">
            Showing the first {count} of {total.toLocaleString('en-US')} pages. Open in new tab to view the rest.
          </p>
        )}
      </div>
    </>
  )
}

/** One page of the viewer. It is drawn when it is within a screen of the view, and gives its memory back when it leaves. */
function PdfPage(props: {
  opened: OpenPdf
  number: number
  size: Size
  zoom: Zoom
  available: number
  root: RefObject<HTMLDivElement | null>
  onSize: (data: { number: number; size: Size }) => void
}) {
  const { opened, number, size, zoom, available, root, onSize } = props
  const box = useRef<HTMLDivElement>(null)
  const page = useRef<PDFPageProxy>(null)
  const [near, setNear] = useState(false)
  const [failed, setFailed] = useState(false)
  const scale = pageScale({ zoom, available, page: size })

  useEffect(() => {
    if (!box.current) return
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)?.isIntersecting ?? false), { root: root.current, rootMargin: '100% 0px' })
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    const element = box.current
    if (!near || !element) return
    const stop = new AbortController()
    setFailed(false)
    drawPage({ opened, number, scaleOf: (page) => pageScale({ zoom, available, page }), signal: stop.signal }).then(
      (drawn) => {
        if (stop.signal.aborted) {
          drawn.canvas.width = 0
          drawn.canvas.height = 0
          return
        }
        page.current = drawn.page
        onSize({ number, size: drawn.size })
        clearCanvases(element)
        element.replaceChildren(drawn.canvas)
      },
      (error: unknown) => {
        if (stop.signal.aborted) return
        console.error(`PDF page ${number} failed`, error)
        setFailed(true)
      },
    )
    return () => stop.abort()
  }, [near, opened, number, zoom, available, onSize])

  // After the effect above, so its drawing has stopped when this one frees the page.
  useEffect(() => {
    const element = box.current
    if (!near || !element) return
    return () => {
      clearCanvases(element)
      element.replaceChildren()
      page.current?.cleanup()
    }
  }, [near])

  return (
    <div className="relative shrink-0 bg-white shadow-sm" style={{ width: Math.round(size.width * scale), height: Math.round(size.height * scale) }}>
      <div ref={box} role="img" aria-label={`Page ${number} of ${opened.document.numPages}`} className="size-full [&>canvas]:size-full" />
      {failed && <p className="absolute inset-0 grid place-items-center p-4 text-center text-sm text-neutral-600">This page cannot be shown here.</p>}
    </div>
  )
}
