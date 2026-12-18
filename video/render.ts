import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import { parseArgs } from 'node:util'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright'

const WIDTH = 1920
const HEIGHT = 1080
const DEFAULT_FRAME_TIMEOUT_MS = 20_000
const BUILD_TIMEOUT_MS = 60_000
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
type Scale = 1 | 2

type CommonOptions = {
  scale: Scale
  workers: number
  timeoutMs: number
}

type VideoConfig = CommonOptions & {
  mode: 'video'
  outPath: string
  masterPath: string | undefined
  startSeconds: number
  durationSeconds: number
  fps: number
}

type StillsConfig = CommonOptions & {
  mode: 'stills'
  outTarget: string
  times: readonly number[]
}

type RenderConfig = VideoConfig | StillsConfig

type WorkerHandle = {
  context: BrowserContext
  page: Page
  cdp: CDPSession
}

function parseCli(args: string[]): RenderConfig {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      stills: { type: 'boolean' },
      workers: { type: 'string', default: '4' },
      master: { type: 'string' },
    },
  })
  const workers = Number(values.workers)
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error('Choose 1 to 8 workers.')
  const [output, start, duration, rate, factor] = positionals
  if (!output || !start) throw new Error('Supply the output path and start time. See video/README.md.')
  const scale = Number(values.stills ? duration ?? 1 : factor)
  if (scale !== 1 && scale !== 2) throw new Error('Choose a scale of 1 or 2.')
  const timeoutMs = DEFAULT_FRAME_TIMEOUT_MS
  if (values.stills) {
    if (values.master !== undefined) throw new Error('--master is only supported in video mode.')
    const times = start.split(',').map(Number)
    if (positionals.length > 3 || times.some(time => !Number.isFinite(time) || time < 0)) {
      throw new Error('Supply comma-separated timestamps and an optional scale.')
    }
    if (output.endsWith('.png') && times.length !== 1) throw new Error('Supply a directory for multiple frames.')
    return { mode: 'stills', outTarget: path.resolve(output), times, scale, workers: Math.min(workers, times.length), timeoutMs }
  }
  const startSeconds = Number(start)
  const durationSeconds = Number(duration)
  const fps = Number(rate)
  if (positionals.length !== 5 || !output.endsWith('.mp4') || ![startSeconds, durationSeconds, fps].every(Number.isFinite)
    || startSeconds < 0 || durationSeconds <= 0 || fps <= 0 || fps > 240) {
    throw new Error('Expected <output.mp4> <start seconds> <duration seconds> <fps> <scale>.')
  }
  const outPath = path.resolve(output)
  let masterPath: string | undefined
  if (values.master !== undefined) {
    if (scale !== 2) throw new Error('--master requires scale 2.')
    if (!values.master.endsWith('.mp4')) throw new Error('--master must be an .mp4 path.')
    masterPath = path.resolve(values.master)
    if (masterPath === outPath) throw new Error('--master path must differ from the output path.')
  }
  return { mode: 'video', outPath, masterPath, startSeconds, durationSeconds, fps, scale, workers, timeoutMs }
}

async function withTimeout<T>(data: { promise: Promise<T>; ms: number; label: string }): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      data.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${data.ms}ms: ${data.label}`)), data.ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function buildAndServeFilm(): Promise<{
  url: string
  close: () => Promise<void>
}> {
  const repoRoot = path.resolve(import.meta.dirname, '..')
  const viteBin = path.resolve(repoRoot, 'node_modules/.bin/vite')
  const configPath = path.resolve(import.meta.dirname, 'vite.config.ts')
  const buildDir = await mkdtemp(path.join(os.tmpdir(), 'agentsplit-video-'))

  const proc = Bun.spawn(
    [viteBin, 'build', '--config', configPath, '--outDir', buildDir, '--emptyOutDir', '--logLevel', 'error'],
    { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' },
  )

  try {
    const [exitCode, stdoutText, stderrText] = await withTimeout({
      promise: Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      ms: BUILD_TIMEOUT_MS,
      label: 'vite build',
    })
    if (exitCode !== 0) {
      const details = [stderrText.trim(), stdoutText.trim()].filter(Boolean).join('\n')
      throw new Error(`Vite build failed (exit ${exitCode})${details ? `:\n${details}` : ''}`)
    }
  } catch (error) {
    try {
      proc.kill()
    } catch {
      // Process may already have exited.
    }
    await rm(buildDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname)
      const relative = pathname.replace(/^\/+/, '')
      const candidate = path.resolve(buildDir, relative)
      if (!candidate.startsWith(buildDir + path.sep) && candidate !== buildDir) {
        return new Response('Forbidden', { status: 403 })
      }
      const file = Bun.file(candidate)
      if (!(await file.exists())) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(file)
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}/video/index.html`,
    async close() {
      server.stop(true)
      await rm(buildDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

async function createWorkers(data: {
  browsers: Browser[]
  url: string
  count: number
  scale: Scale
  timeoutMs: number
  onFatal: (error: Error) => void
}): Promise<WorkerHandle[]> {
  return await Promise.all(
    Array.from({ length: data.count }, async (_, index) => {
      const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH']
      if (!executablePath) throw new Error('Start the renderer in the dev shell')
      const browser = await chromium.launch({
        executablePath,
        chromiumSandbox: true,
        args: ['--font-render-hinting=none', '--disable-dev-shm-usage'],
      })
      data.browsers.push(browser)
      const context = await browser.newContext({
        viewport: { width: WIDTH, height: HEIGHT },
        deviceScaleFactor: data.scale,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
      })
      const page = await context.newPage()
      page.setDefaultTimeout(data.timeoutMs)

      page.on('pageerror', (error) => {
        data.onFatal(new Error(`[worker ${index}] Uncaught page error: ${error.stack ?? error.message}`))
      })
      page.on('crash', () => {
        data.onFatal(new Error(`[worker ${index}] Chromium page crashed`))
      })
      page.on('console', (message) => {
        if (message.type() === 'error') {
          data.onFatal(new Error(`[worker ${index}] Console error: ${message.text()}`))
        }
      })
      page.on('requestfailed', (request) => {
        const reason = request.failure()?.errorText ?? 'unknown'
        data.onFatal(new Error(`[worker ${index}] Request failed: ${request.url()} (${reason})`))
      })
      page.on('response', (response) => {
        if (response.status() >= 400) {
          data.onFatal(new Error(`[worker ${index}] HTTP ${response.status()}: ${response.url()}`))
        }
      })

      await withTimeout({
        promise: page.goto(data.url, { waitUntil: 'load' }),
        ms: data.timeoutMs,
        label: `worker ${index} page load`,
      })
      await withTimeout({
        promise: page.evaluate(async () => {
          if (!window.__film) throw new Error('window.__film controller was not initialized')
          await window.__film.ready()
        }),
        ms: data.timeoutMs,
        label: `worker ${index} fonts and assets ready`,
      })

      const cdp = await context.newCDPSession(page)
      return { context, page, cdp }
    }),
  )
}

function readPngDimensions(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Captured buffer is not a valid PNG.')
  }
  const ihdrLength = png.readUInt32BE(8)
  const chunkType = png.toString('ascii', 12, 16)
  if (ihdrLength !== 13 || chunkType !== 'IHDR') {
    throw new Error(`Captured PNG has invalid IHDR header (type=${chunkType}, length=${ihdrLength}).`)
  }
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  }
}

async function captureFrame(data: {
  worker: WorkerHandle
  time: number
  scale: Scale
  timeoutMs: number
}): Promise<Buffer> {
  return await withTimeout({
    promise: (async () => {
      await data.worker.page.evaluate(async (t) => {
        if (!window.__film) throw new Error('window.__film controller is missing')
        await window.__film.setTime(t)
      }, data.time)
      const shot = await data.worker.cdp.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        optimizeForSpeed: true,
        clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: data.scale },
      })
      const png = Buffer.from(shot.data, 'base64')
      const expectedWidth = WIDTH * data.scale
      const expectedHeight = HEIGHT * data.scale
      const actual = readPngDimensions(png)
      if (actual.width !== expectedWidth || actual.height !== expectedHeight) {
        throw new Error(
          `Captured PNG dimensions ${actual.width}x${actual.height} do not match expected ${expectedWidth}x${expectedHeight} at t=${data.time.toFixed(3)}s`,
        )
      }
      return png
    })(),
    ms: data.timeoutMs,
    label: `capture t=${data.time.toFixed(3)}s`,
  })
}

function formatStillName(time: number): string {
  const fixed = time.toFixed(3)
  const [whole = '0', frac = '000'] = fixed.split('.')
  return `t${whole.padStart(4, '0')}.${frac}.png`
}

async function runStills(data: {
  config: StillsConfig
  workers: readonly WorkerHandle[]
  getFatal: () => Error | null
  setFatal: (error: Error) => void
}): Promise<void> {
  const { config, workers, getFatal, setFatal } = data
  const singlePng = config.outTarget.endsWith('.png')
  if (singlePng) {
    await mkdir(path.dirname(config.outTarget), { recursive: true })
  } else {
    await mkdir(config.outTarget, { recursive: true })
  }

  let nextIndex = 0
  const written: string[] = new Array<string>(config.times.length)

  await Promise.all(
    workers.map(async (worker) => {
      while (true) {
        const fatal = getFatal()
        if (fatal) throw fatal
        const idx = nextIndex
        if (idx >= config.times.length) return
        nextIndex += 1
        const time = config.times[idx]!
        try {
          const png = await captureFrame({ worker, time, scale: config.scale, timeoutMs: config.timeoutMs })
          const checkFatal = getFatal()
          if (checkFatal) throw checkFatal
          const filePath = singlePng ? config.outTarget : path.join(config.outTarget, formatStillName(time))
          await Bun.write(filePath, png)
          written[idx] = filePath
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          setFatal(err)
          throw err
        }
      }
    }),
  )

  const fatal = getFatal()
  if (fatal) throw fatal

  for (const filePath of written) {
    process.stdout.write(`${filePath}\n`)
  }
}

function computeFfmpegThreads(hasMaster: boolean): {
  decoder: number
  filter: number
  output1080: number
  output4k: number
} {
  // Bound FFmpeg threads so dual x264 encodes and Chromium workers do not oversubscribe CPU or RAM.
  const cpus = Math.max(1, os.availableParallelism())
  return {
    decoder: Math.min(2, cpus),
    filter: Math.min(2, cpus),
    output1080: hasMaster ? Math.max(1, Math.min(3, Math.floor(cpus / 4))) : Math.max(1, Math.min(4, Math.floor(cpus / 2))),
    output4k: Math.max(1, Math.min(4, Math.floor(cpus / 3))),
  }
}

function buildH264OutputArgs(data: {
  fps: number
  preset: 'medium' | 'veryfast'
  crf: number
  threads: number
  outPath: string
  maxrate?: string
  bufsize?: string
}): string[] {
  const rateArgs =
    data.maxrate !== undefined && data.bufsize !== undefined
      ? ['-maxrate', data.maxrate, '-bufsize', data.bufsize]
      : []
  return [
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    data.preset,
    '-crf',
    String(data.crf),
    ...rateArgs,
    '-threads',
    String(data.threads),
    '-pix_fmt',
    'yuv420p',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    '+faststart',
    '-r',
    String(data.fps),
    data.outPath,
  ]
}

function buildFfmpegArgs(config: VideoConfig): string[] {
  const threads = computeFfmpegThreads(config.masterPath !== undefined)
  const vf1080 =
    config.scale > 1
      ? `scale=${WIDTH}:${HEIGHT}:flags=lanczos:out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`
      : 'scale=out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'

  const baseArgs = [
    'ffmpeg',
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-filter_threads',
    String(threads.filter),
  ]

  const inputArgs = [
    '-threads',
    String(threads.decoder),
    '-framerate',
    String(config.fps),
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-i',
    'pipe:0',
  ]

  if (config.masterPath === undefined) {
    return [
      ...baseArgs,
      ...inputArgs,
      '-vf',
      vf1080,
      ...buildH264OutputArgs({
        fps: config.fps,
        preset: 'medium',
        crf: 16,
        threads: threads.output1080,
        outPath: config.outPath,
      }),
    ]
  }

  const vf4k = 'scale=out_color_matrix=bt709,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv'
  const filterComplex = `[0:v]split=2[src1080][src4k];[src1080]${vf1080}[v1080];[src4k]${vf4k}[v4k]`

  return [
    ...baseArgs,
    '-filter_complex_threads',
    String(threads.filter),
    ...inputArgs,
    '-filter_complex',
    filterComplex,
    '-map',
    '[v1080]',
    ...buildH264OutputArgs({
      fps: config.fps,
      preset: 'medium',
      crf: 16,
      threads: threads.output1080,
      outPath: config.outPath,
    }),
    '-map',
    '[v4k]',
    ...buildH264OutputArgs({
      fps: config.fps,
      preset: 'veryfast',
      crf: 15,
      // Cap 4K bitrate so a 30s master stays within 95 MiB.
      maxrate: '22M',
      bufsize: '20M',
      threads: threads.output4k,
      outPath: config.masterPath,
    }),
  ]
}

async function runVideo(data: {
  config: VideoConfig
  workers: readonly WorkerHandle[]
  getFatal: () => Error | null
  setFatal: (error: Error) => void
  onFatalSignal: (listener: () => void) => () => void
}): Promise<void> {
  const { config, workers, getFatal, setFatal, onFatalSignal } = data
  if (!Bun.which('ffmpeg')) {
    throw new Error('ffmpeg not found on PATH; run inside `nix shell --inputs-from . nixpkgs#ffmpeg`')
  }

  await mkdir(path.dirname(config.outPath), { recursive: true })
  if (config.masterPath !== undefined) {
    await mkdir(path.dirname(config.masterPath), { recursive: true })
  }

  const totalFrames = Math.max(1, Math.round(config.durationSeconds * config.fps))
  const outWidth = WIDTH
  const outHeight = HEIGHT
  const ffmpegArgs = buildFfmpegArgs(config)

  const ffmpeg = Bun.spawn(ffmpegArgs, {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const stderrPromise = new Response(ffmpeg.stderr).text()

  const maxBuffered = workers.length * 2
  const readyFrames = new Map<number, Buffer>()
  const waiters: Array<() => void> = []
  let nextAssign = 0
  let nextWrite = 0
  let draining = false
  let drainDone: Promise<void> = Promise.resolve()
  const startedAt = performance.now()
  let lastProgressAt = startedAt

  const notifyWaiters = (): void => {
    while (waiters.length > 0) {
      const wake = waiters.shift()
      wake?.()
    }
  }
  const unsubscribeFatal = onFatalSignal(notifyWaiters)
  let stdinClosed = false
  void ffmpeg.exited.then(async (code) => {
    if (!stdinClosed && !getFatal()) {
      const stderrText = (await stderrPromise).trim()
      setFatal(new Error(`ffmpeg exited early with code ${code}${stderrText ? `:\n${stderrText}` : ''}`))
    }
  })

  const waitForSlot = async (frameIndex: number): Promise<void> => {
    while (frameIndex - nextWrite >= maxBuffered && !getFatal()) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    }
  }

  const scheduleDrain = (): void => {
    if (draining) return
    draining = true
    drainDone = (async () => {
      try {
        while (!getFatal() && readyFrames.has(nextWrite)) {
          const frame = readyFrames.get(nextWrite)!
          readyFrames.delete(nextWrite)
          nextWrite += 1
          notifyWaiters()
          ffmpeg.stdin.write(frame)
          await ffmpeg.stdin.flush()

          const now = performance.now()
          if (nextWrite === totalFrames || now - lastProgressAt >= 1500) {
            lastProgressAt = now
            const elapsedSec = (now - startedAt) / 1000
            const rate = elapsedSec > 0 ? nextWrite / elapsedSec : 0
            const pct = Math.round((nextWrite / totalFrames) * 100)
            process.stderr.write(
              `[render] ${nextWrite}/${totalFrames} (${pct}%) · ${rate.toFixed(1)} fps · ${elapsedSec.toFixed(1)}s\n`,
            )
          }
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        setFatal(err)
        notifyWaiters()
      } finally {
        draining = false
      }
    })()
  }

  try {
    await Promise.all(
      workers.map(async (worker) => {
        while (true) {
          const fatal = getFatal()
          if (fatal) throw fatal
          const frameIndex = nextAssign
          if (frameIndex >= totalFrames) return
          nextAssign += 1
          await waitForSlot(frameIndex)
          const afterWaitFatal = getFatal()
          if (afterWaitFatal) throw afterWaitFatal

          const time = config.startSeconds + frameIndex / config.fps
          try {
            const png = await captureFrame({ worker, time, scale: config.scale, timeoutMs: config.timeoutMs })
            const postFatal = getFatal()
            if (postFatal) throw postFatal
            readyFrames.set(frameIndex, png)
            scheduleDrain()
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error))
            setFatal(err)
            notifyWaiters()
            throw err
          }
        }
      }),
    )

    await drainDone
    if (readyFrames.size > 0 && !getFatal()) {
      scheduleDrain()
      await drainDone
    }

    const fatal = getFatal()
    if (fatal) throw fatal

    if (nextWrite !== totalFrames) {
      throw new Error(`Incomplete frame write: wrote ${nextWrite}/${totalFrames} frames`)
    }

    stdinClosed = true
    await ffmpeg.stdin.end()
    const exitCode = await ffmpeg.exited
    const stderrText = (await stderrPromise).trim()
    if (exitCode !== 0) {
      throw new Error(`ffmpeg exited with code ${exitCode}${stderrText ? `:\n${stderrText}` : ''}`)
    }

    const info = await stat(config.outPath)
    const elapsedSec = (performance.now() - startedAt) / 1000
    process.stderr.write(
      `[render] Done: ${config.outPath} (${outWidth}x${outHeight}, ${totalFrames} frames @ ${config.fps} fps, scale=${config.scale}, ${(info.size / (1024 * 1024)).toFixed(2)} MB in ${elapsedSec.toFixed(1)}s)\n`,
    )
    if (config.masterPath !== undefined) {
      const masterInfo = await stat(config.masterPath)
      process.stderr.write(
        `[render] Master: ${config.masterPath} (${WIDTH * config.scale}x${HEIGHT * config.scale}, ${totalFrames} frames @ ${config.fps} fps, ${(masterInfo.size / (1024 * 1024)).toFixed(2)} MB)\n`,
      )
    }
  } catch (error) {
    try {
      ffmpeg.kill()
    } catch {
      // Process may already have exited.
    }
    throw error
  } finally {
    unsubscribeFatal()
  }
}

async function main(): Promise<void> {
  const config = parseCli(process.argv.slice(2))
  const startedAt = performance.now()

  if (config.mode === 'video' && !Bun.which('ffmpeg')) {
    throw new Error('ffmpeg not found on PATH; run inside `nix shell --inputs-from . nixpkgs#ffmpeg`')
  }

  let fatalError: Error | null = null
  const fatalListeners = new Set<() => void>()
  const setFatal = (error: Error): void => {
    if (!fatalError) {
      fatalError = error
      for (const listener of fatalListeners) listener()
    }
  }
  const getFatal = (): Error | null => fatalError
  const onFatalSignal = (listener: () => void): (() => void) => {
    fatalListeners.add(listener)
    return () => {
      fatalListeners.delete(listener)
    }
  }

  const served = await buildAndServeFilm()
  const browsers: Browser[] = []
  let workers: WorkerHandle[] = []

  const onSignal = (signal: string): void => {
    setFatal(new Error(`Interrupted by ${signal}`))
  }
  process.once('SIGINT', () => onSignal('SIGINT'))
  process.once('SIGTERM', () => onSignal('SIGTERM'))

  try {
    workers = await createWorkers({
      browsers,
      url: served.url,
      count: config.workers,
      scale: config.scale,
      timeoutMs: config.timeoutMs,
      onFatal: setFatal,
    })

    if (config.mode === 'stills') {
      await runStills({ config, workers, getFatal, setFatal })
      const elapsedSec = (performance.now() - startedAt) / 1000
      process.stderr.write(
        `[stills] Captured ${config.times.length} frame(s) at scale=${config.scale} (${WIDTH * config.scale}x${HEIGHT * config.scale}) in ${elapsedSec.toFixed(1)}s\n`,
      )
    } else {
      await runVideo({ config, workers, getFatal, setFatal, onFatalSignal })
    }
  } finally {
    await Promise.allSettled(workers.map((w) => w.context.close()))
    await Promise.all(browsers.map(browser => browser.close()))
    await served.close().catch(() => undefined)
  }
}

await main().catch((error: Error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`[render] FAILED: ${message}\n`)
  process.exit(1)
})
