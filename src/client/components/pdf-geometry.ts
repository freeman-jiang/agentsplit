// The sizes of a PDF page on screen. A scale of 1 is the page's printed size.

export type Size = { readonly width: number; readonly height: number }

/** The steps of the zoom buttons. */
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const
export const MIN_ZOOM = ZOOM_STEPS[0]
export const MAX_ZOOM = 4

/** The next step above or below `scale`, which can lie between two steps after a fit to the width. */
export function zoomStep(data: { scale: number; direction: 'in' | 'out' }): number {
  // A hundredth is what the percentage shows, so a step always changes it.
  if (data.direction === 'in') return ZOOM_STEPS.find((step) => step > data.scale + 0.01) ?? MAX_ZOOM
  return ZOOM_STEPS.findLast((step) => step < data.scale - 0.01) ?? MIN_ZOOM
}

/** The zoom of the viewer: a scale for every page, or each page as wide as the viewer. */
export type Zoom = number | 'fit'

/** The scale of one page. A fitted page is `available` pixels wide, but a very small one does not grow past the largest zoom. */
export const pageScale = (data: { zoom: Zoom; available: number; page: Size }) => (data.zoom === 'fit' ? Math.min(MAX_ZOOM, Math.max(0, data.available) / data.page.width) : data.zoom)

/** The largest canvas that Safari on an iPhone draws, in pixels. A larger one stays blank, without an error. */
const MAX_CANVAS_AREA = 4096 * 4096
/** The longest canvas side that every browser draws. A till receipt can be a page of 80 mm × 2 m. */
const MAX_CANVAS_SIDE = 16_384

/**
 * The canvas pixels of a page that shows at `size` CSS pixels: as sharp as the
 * screen (`ratio` is its devicePixelRatio), or as sharp as a canvas can be.
 */
export function canvasScale(data: { size: Size; ratio: number }): number {
  const { width, height } = data.size
  return Math.min(data.ratio, MAX_CANVAS_SIDE / Math.max(width, height), Math.sqrt(MAX_CANVAS_AREA / (width * height)))
}

/** The number of the page that covers `middle`, from the top edge of each page. */
export const pageAt = (data: { tops: readonly number[]; middle: number }) => Math.max(1, data.tops.findLastIndex((top) => top <= data.middle) + 1)
