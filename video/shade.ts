// Shade the pleats between mesh vertices. The camera can get close enough for one
// triangle to fill a large part of the frame, so a flat color per face would show.
export type Vertex = { x: number; y: number; depth: number; light: number; u: number; v: number }

const width = 3840
const height = 2160
const depth = new Float32Array(width * height)

export function surfacePainter({ ctx, wire }: { ctx: CanvasRenderingContext2D; wire: number }) {
  const frame = ctx.getImageData(0, 0, width, height)
  const pixels = frame.data
  depth.fill(-10)
  const palette = Array.from({ length: 1024 }, (_, i) => {
    const tone = i / 850
    const gold = tone * (1 - wire)
    const blue = wire * (0.4 + tone)
    return {
      red: gold * 282 + 9 * blue,
      green: gold ** 1.15 * 220 + 34 * blue,
      blue: gold ** 1.35 * 171 + 61 * blue,
    }
  })

  function triangle({ a, b, c }: { a: Vertex; b: Vertex; c: Vertex }) {
    const dx = b.x - a.x, dy = b.y - a.y, ex = c.x - a.x, ey = c.y - a.y
    const area = dx * ey - dy * ex
    if (area < 0.00001) return
    const x0 = Math.max(0, Math.ceil(Math.min(a.x, b.x, c.x)))
    const x1 = Math.min(width - 1, Math.floor(Math.max(a.x, b.x, c.x)))
    const y0 = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y)))
    const y1 = Math.min(height - 1, Math.floor(Math.max(a.y, b.y, c.y)))
    const lineU = Math.hypot(ey, ex) / area
    const lineV = Math.hypot(dy, dx) / area
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const u = ((x - a.x) * ey - (y - a.y) * ex) / area
        if (u < -0.00001) continue
        const v = ((y - a.y) * dx - (x - a.x) * dy) / area
        const w = 1 - u - v
        if (v < -0.00001 || w < -0.00001) continue
        const index = y * width + x
        const z = w * a.depth + u * b.depth + v * c.depth
        if (z < depth[index]!) continue
        depth[index] = z
        const light = w * a.light + u * b.light + v * c.light
        const color = palette[Math.min(1023, Math.floor(light * 850))]!
        let line = 0
        if (wire > 0) {
          const s = (w * a.u + u * b.u + v * c.u) / 3
          const t = (w * a.v + u * b.v + v * c.v) / 3
          const distance = Math.min(Math.abs(s - Math.round(s)) / lineU, Math.abs(t - Math.round(t)) / lineV)
          line = Math.max(0, Math.min(1, 1.48 - distance * 3)) * wire * (0.36 + 0.46 * light)
        }
        pixels[index * 4] = color.red + line * 168
        pixels[index * 4 + 1] = color.green + line * 205
        pixels[index * 4 + 2] = color.blue + line * 238
      }
    }
  }
  return { triangle, finish: () => ctx.putImageData(frame, 0, 0) }
}
