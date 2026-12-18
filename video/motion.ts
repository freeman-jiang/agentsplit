import type { CSSProperties } from 'react'

type Interval = { time: number; start: number; end: number }

export function phase({ time, start, end }: Interval) {
  return Math.min(1, Math.max(0, (time - start) / (end - start)))
}

export function ease(interval: Interval) {
  const x = phase(interval)
  return x * x * x * (10 + x * (6 * x - 15))
}

export function rise({ time, start, duration = 0.55 }: { time: number; start: number; duration?: number }) {
  const x = 1 - (1 - phase({ time, start, end: start + duration })) ** 4
  return { opacity: x, transform: `translateY(${(1 - x) * 52}px)` }
}

export type Pose = { x: number; y: number; scale: number; yaw: number; pitch: number; roll?: number }
export function plane({ x, y, scale, yaw, pitch, roll = 0 }: Pose): CSSProperties {
  // Rasterize the text near its final size. Compensate in the camera to keep the same framing.
  const zoom = 3
  return {
    // Keep the layout origin fixed. Chromium rounds moving left/top before it applies the camera.
    zoom, left: 0, top: 0,
    transform: `translate3d(${x / zoom}px, ${y / zoom}px, 0) translate(-50%, -50%) perspective(${3100 / zoom}px) rotateZ(${roll}deg) rotateY(${yaw}deg) rotateX(${pitch}deg) scale(${scale / zoom})`,
  }
}
