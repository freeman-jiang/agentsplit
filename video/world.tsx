import { useLayoutEffect, useRef } from 'react'
import { surfacePainter } from './shade'
import { ease, phase } from './motion'

const tau = 2 * Math.PI
const { sin, cos, max, min } = Math
const steps = 288
const rings = 100

// The pleats twist inwards from the belly to the pinched crown.
function surface({ u, v }: { u: number; v: number }) {
  const pleat = 16 * u + 14 * v ** 2
  const fold = (1 + cos(pleat) * 0.79 + sin(pleat * 2) * 0.27) / 2
  const crown = ease({ time: v, start: 0.74, end: 1 })
  const angle = Math.PI * 0.5 * v
  const height = sin(angle)
  const r = (0.79 + 0.28 * sin(4.43 * v) - 0.44 * v ** 2)
    * (1 - fold * (0.31 * v ** 1.15 + 0.21 * crown) + 0.016 * cos(3 * u + v * 4))
  const y = 1.18 * height - 0.56 + 0.13 * crown + v ** 2 * (0.026 * sin(u * 3) - fold * 0.106) - 0.19 * v ** 38
  return { x: r * cos(u), y, z: r * sin(u) }
}

const mesh = Array.from({ length: (rings + 1) * steps }, (_, i) =>
  surface({ u: (i % steps) * tau / steps, v: Math.floor(i / steps) / rings }))

type Ink = CanvasRenderingContext2D

function glow({ ctx, x, y, radius, color }: { ctx: Ink; x: number; y: number; radius: number; color: string }) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
  gradient.addColorStop(0, color)
  gradient.addColorStop(1, 'transparent')
  ctx.fillStyle = gradient
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
}

function dumpling({ ctx, time }: { ctx: Ink; time: number }) {
  const reveal = ease({ time, start: 0.1, end: 4.65 })
  const wire = ease({ time, start: 3.32, end: 4.98 })
  const dive = ease({ time, start: 6.04, end: 7.34 })
  const yaw = time * 0.28 + 0.64 * reveal + dive * 0.61
  const pitch = 0.03 + reveal * 0.28 + ease({ time, start: 4.22, end: 6.67 }) * 0.76 + dive * 0.29
  const radius = 382 + 2050 * (1 - reveal) + 2100 * dive
  const center = 636 + (1 - reveal) * 1580 + 760 * dive
  const cy = cos(yaw), sy = sin(yaw), cp = cos(pitch), sp = sin(pitch)
  const light = 0.05 + ease({ time, start: 0.52, end: 3.8 }) * 0.95
  const rimLight = (1 - reveal) * ease({ time, start: 0, end: 1.3 })
  ctx.globalAlpha = rimLight
  glow({ ctx, x: 450 + 1020 * reveal, y: 566, radius: 490, color: '#ffd6a3' })
  ctx.globalAlpha = 1
  ctx.strokeStyle = `rgb(${239 - 106 * wire}, ${186 + 16 * wire}, ${121 + 134 * wire})`
  for (let i = 0; i < 19; i++) {
    ctx.lineWidth = i % 5 === 0 ? 2 : 0.8
    ctx.globalAlpha = reveal * (0.2 + i % 5 * 0.05)
    ctx.beginPath()
    for (let j = 0; j <= steps; j++) {
      const u = j / steps * tau
      const r = 1.14 + (i % 5) * 0.008 + Math.floor(i / 5) * 0.085
      const z = sin(u) * r
      const s = radius / (1 - (z * cp - 0.56 * sp) * 0.17)
      ctx.lineTo(960 + cos(u) * r * s, center + (0.56 * cp + z * sp) * s)
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  const camera = mesh.map(p => {
    const z = p.z * cy + p.x * sy
    return { x: p.x * cy - p.z * sy, y: z * sp - p.y * cp, z: p.y * sp + z * cp }
  })
  const vertices = camera.map((p, i) => {
    const u = i % steps
    const v = Math.floor(i / steps)
    const left = camera[u > 0 ? i - 1 : i + steps - 1]!
    const right = camera[u + 1 < steps ? i + 1 : i + 1 - steps]!
    const above = camera[v < rings ? i + steps : i]!
    const below = camera[v > 0 ? i - steps : i]!
    const ux = right.x - left.x, uy = right.y - left.y, uz = right.z - left.z
    const vx = above.x - below.x, vy = above.y - below.y, vz = above.z - below.z
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz)
    const rim = (1 - min(1, Math.abs(nz) / len)) ** 3
    const direct = max(0, (-0.64 * nx - 0.76 * ny + nz * (light - 0.76)) / len)
    const tone = (0.16 + direct * 0.82 + rim * 0.28) * light * (0.41 + 0.59 * (v / rings) ** 0.55)
    const s = radius / (1 - p.z * 0.17)
    return { x: 1920 + p.x * s * 2, y: 2 * (center + p.y * s), depth: p.z, light: tone, u, v }
  })
  const painter = surfacePainter({ ctx, wire })
  for (let i = 0; i < steps * rings; i++) {
    const seam = i % steps === steps - 1
    const j = seam ? i + 1 - steps : i + 1
    const a = vertices[i]!, b = vertices[j]!, c = vertices[j + steps]!, d = vertices[i + steps]!
    const next = seam ? { ...b, u: steps } : b
    const top = seam ? { ...c, u: steps } : c
    painter.triangle({ a, b: next, c: d })
    painter.triangle({ a: top, b: d, c: next })
  }
  painter.finish()
}

function seed(i: number) {
  const n = sin(i * 98.71 + 12.24) * 5234.17
  return n - Math.floor(n)
}

const motes = Array.from({ length: 5400 }, (_, i) => ({
  x: seed(i) - 0.5, y: seed(i + 4200) - 0.5, z: seed(i + 7800), size: seed(i + 11400),
}))

function particles({ ctx, time, rush, white }: { ctx: Ink; time: number; rush: number; white: boolean }) {
  ctx.fillStyle = white ? '#215086' : time < 3.9 ? '#ffdfa7' : '#abd6ff'
  for (const [i, p] of motes.entries()) {
    if (rush === 0 && i > 375) break
    const z = (p.z + 3 - time * 0.032 - phase({ time, start: 10.32, end: 12.41 }) * 1.24) % 1 + 0.04
    const x = (p.x + 0.028 * sin(time * 0.52 + 6 * p.z)) * (600 + 450 * rush) / z
    const y = (p.y + 0.075 * cos(time * 0.55 + p.x * 16)) * (610 + 190 * rush) / z
    if (Math.abs(x) > 1030 || Math.abs(y) > 580) continue
    ctx.globalAlpha = min(1, (1.04 - z) * (0.12 + p.size * 0.75 + rush * 0.76)) * (i > 375 ? rush : 1)
    const size = (0.34 + 0.55 * p.size) / z
    if (i % 3 === 0 && rush > 0.05) {
      ctx.font = `500 ${min(130, size * 14)}px "Geist Mono Variable"`
      ctx.fillText('84.00$28.00$56.00'[i % 17]!, 960 + x, 540 + y)
    } else {
      ctx.beginPath()
      ctx.arc(960 + x, 540 + y, min(9, size), 0, tau)
      ctx.fill()
    }
  }
  ctx.globalAlpha = 1
}

function ocean({ ctx, time, white }: { ctx: Ink; time: number; white: boolean }) {
  const fly = time * 0.46
  ctx.strokeStyle = white ? '#4475ac' : '#8ac7ff'
  ctx.fillStyle = white ? '#3574af' : '#c1e6ff'
  for (let j = 0; j < 66; j++) {
    const z = (j + (fly * 8) % 1) / 66
    const scale = 0.29 / (1.24 - z)
    ctx.globalAlpha = (white ? 0.18 : 0.44) * sin(z * Math.PI) * ease({ time, start: 3.6, end: 4.48 })
    ctx.lineWidth = 0.5 + z
    ctx.beginPath()
    for (let i = -125; i <= 125; i++) {
      const x = i * 42
      const y = 385 + 575 * scale + scale * (160 * sin(x * 0.004 + fly + z * 8) + 92 * sin(x * 0.007 + z * 21 - fly))
      const px = 960 + x * scale
      ctx.lineTo(px, y)
      if (i % 2 === 0 && j % 2 === 0) ctx.fillRect(px, y, 3 * scale, 3 * scale)
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

// Fly through concentric traces of the steamer rim as the payments come into focus.
function tunnel({ ctx, time }: { ctx: Ink; time: number }) {
  const move = time - 17.15
  const slide = ease({ time, start: 21.32, end: 22.15 })
  const color = `rgb(${171 + 75 * slide}, ${201 - 10 * slide}, ${255 - 123 * slide})`
  glow({ ctx, x: 840 + slide * 600, y: 435, radius: 1160, color: `rgb(${48 + 67 * slide}, 57, ${112 - 80 * slide})` })
  ctx.strokeStyle = color
  for (let i = 0; i < 90; i++) {
    const z = (i / 90 + move * 0.062 + slide * 0.24) % 1
    const radius = 47 / (1.04 - z)
    const angle = z * 18 + move * 0.5
    ctx.lineWidth = 0.6 + z
    ctx.globalAlpha = (0.08 + z * 0.46) * min(1, z * 6)
    ctx.beginPath()
    for (let j = 0; j <= 144; j++) {
      const u = tau * j / 144
      const r = radius * (1 + 0.068 * cos(8 * u + angle))
      ctx.lineTo(960 + r * cos(u) * 1.8 + sin(angle / 3) * 70, 540 + r * sin(u) + 80 * cos(angle / 5))
    }
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function paint({ ctx, time }: { ctx: Ink; time: number }) {
  const white = time >= 11.15 && time < 17.15
  const cool = ease({ time, start: 3.1, end: 4.8 })
  ctx.fillStyle = white ? '#fff' : '#02040a'
  ctx.fillRect(0, 0, 1920, 1080)
  if (time >= 17.15) {
    tunnel({ ctx, time })
    particles({ ctx, time, rush: 0, white })
    return
  }
  if (!white) {
    ctx.globalAlpha = 0.8 * cool
    glow({ ctx, x: 950, y: 700, radius: 1230, color: '#17558d' })
    ctx.globalAlpha = 1 - cool
    glow({ ctx, x: 654, y: 805, radius: 820, color: '#995831' })
    ctx.globalAlpha = 1
  }
  if (time >= 3.6) ocean({ ctx, time, white })
  if (time < 7.3) dumpling({ ctx, time })
  if (time < 3.4) {
    ctx.fillStyle = `rgba(0,0,0,${0.5 * (1 - ease({ time, start: 2.65, end: 3.4 }))})`
    ctx.fillRect(0, 0, 1920, 1080)
  }
  const rush = ease({ time, start: 10.33, end: 11.2 }) - ease({ time, start: 11.2, end: 12.38 })
  particles({ ctx, time, rush, white })
}

export function World({ time }: { time: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d', { alpha: false, willReadFrequently: true })
    if (!ctx) throw new Error('Missing film canvas')
    ctx.setTransform(2, 0, 0, 2, 0, 0)
    paint({ ctx, time })
  }, [time])
  return <canvas width={3840} height={2160} ref={ref} style={{ width: 1920, height: 1080 }} />
}
