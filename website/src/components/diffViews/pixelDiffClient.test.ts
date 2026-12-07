import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PixelDiffResult } from './pixelDiff'

const runPixelDiff = vi.fn()
const canvasBandReader = vi.fn(() => 'reader')
vi.mock('./pixelDiff', () => ({
  runPixelDiff: (...args: unknown[]) => runPixelDiff(...args),
  canvasBandReader: (...args: unknown[]) => canvasBandReader(...(args as [])),
  tileSize: () => ({ w: 8, h: 4 }),
}))
vi.mock('./pixelDiff.worker.ts?worker&url', () => ({ default: '/assets/pixelDiff.worker.js' }))
vi.mock('../../utils/workerCacheKey', () => ({ workerUrlWithBuildKey: (u: string) => `${u}?v=test` }))

import { computeImageDiff } from './pixelDiffClient'

const RESULT: PixelDiffResult = {
  differing: 3, total: 12, width: 4, height: 3,
  mask: new Uint8ClampedArray(48), maskWidth: 4, maskHeight: 3,
}

function image(w: number, h: number): HTMLImageElement {
  return { naturalWidth: w, naturalHeight: h } as unknown as HTMLImageElement
}

/** A Worker stand-in; the test plays the worker's side through `reply`. */
class FakeWorker {
  static last: FakeWorker | null = null
  url: string
  options: unknown
  posted: unknown[] = []
  terminated = false
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: { message: string }) => void) | null = null
  constructor(url: string, options: unknown) {
    this.url = url
    this.options = options
    FakeWorker.last = this
  }
  postMessage(msg: unknown) { this.posted.push(msg) }
  terminate() { this.terminated = true }
  reply(data: unknown) { this.onmessage?.({ data }) }
}

function bitmap() {
  return { width: 4, height: 3, close: vi.fn() }
}

beforeEach(() => {
  runPixelDiff.mockReset()
  canvasBandReader.mockClear()
  FakeWorker.last = null
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubOffThread() {
  vi.stubGlobal('Worker', FakeWorker)
  vi.stubGlobal('OffscreenCanvas', class {})
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap()))
}

/** Lets the client's awaited `createImageBitmap` calls settle so the worker exists. */
async function workerStarted(): Promise<FakeWorker> {
  for (let i = 0; i < 10 && !FakeWorker.last; i++) await Promise.resolve()
  if (!FakeWorker.last) throw new Error('no worker was started')
  return FakeWorker.last
}

describe('computeImageDiff on the main thread', () => {
  it('runs the band loop over two canvases sized to one tile', async () => {
    const ctx = {} as CanvasRenderingContext2D
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
    runPixelDiff.mockImplementation(async (_read, opts) => {
      opts.onProgress(1, 2)
      await opts.yieldBetweenBands()
      expect(opts.isCancelled()).toBe(false)
      return RESULT
    })
    const onProgress = vi.fn()

    await expect(computeImageDiff({ a: image(4, 2), b: image(3, 3), color: [255, 0, 0, 255], onProgress })).resolves.toBe(RESULT)

    expect(getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true })
    expect(runPixelDiff.mock.calls[0][1]).toMatchObject({ width: 4, height: 3, color: [255, 0, 0, 255] })
    expect(onProgress).toHaveBeenCalledWith(0.5)
  })

  it('reports a missing 2d context', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    await expect(computeImageDiff({ a: image(1, 1), b: image(1, 1), color: [0, 0, 0, 255] })).rejects.toThrow('2d context unavailable')
  })
})

describe('computeImageDiff in a worker', () => {
  it('hands both bitmaps to the worker and resolves with its result', async () => {
    stubOffThread()
    const onProgress = vi.fn()
    const pending = computeImageDiff({ a: image(4, 3), b: image(4, 3), color: [1, 2, 3, 4], tolerance: 5, onProgress })
    const worker = await workerStarted()

    expect(worker.url).toBe('/assets/pixelDiff.worker.js?v=test')
    expect(worker.options).toEqual({ type: 'module' })
    expect(worker.posted[0]).toMatchObject({ tolerance: 5, color: [1, 2, 3, 4] })
    worker.reply({ type: 'progress', done: 1, total: 4 })
    worker.reply({ type: 'result', ...RESULT })

    await expect(pending).resolves.toEqual(RESULT)
    expect(onProgress).toHaveBeenCalledWith(0.25)
    expect(worker.terminated).toBe(true)
  })

  it('falls back to the main thread when the worker reports an error', async () => {
    stubOffThread()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
    runPixelDiff.mockResolvedValue(RESULT)
    const pending = computeImageDiff({ a: image(4, 3), b: image(4, 3), color: [0, 0, 0, 255] })
    const worker = await workerStarted()
    worker.reply({ type: 'error', error: 'decode failed' })

    await expect(pending).resolves.toBe(RESULT)
    expect(worker.terminated).toBe(true)
    expect(runPixelDiff).toHaveBeenCalledTimes(1)
  })

  it('falls back to the main thread when the worker itself fails', async () => {
    stubOffThread()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
    runPixelDiff.mockResolvedValue(RESULT)
    const pending = computeImageDiff({ a: image(4, 3), b: image(4, 3), color: [0, 0, 0, 255] })
    const worker = await workerStarted()
    worker.onerror?.({ message: '' })
    await expect(pending).resolves.toBe(RESULT)
  })

  it('rejects with an AbortError, and terminates the worker, when cancelled', async () => {
    stubOffThread()
    const ac = new AbortController()
    const pending = computeImageDiff({ a: image(4, 3), b: image(4, 3), color: [0, 0, 0, 255], signal: ac.signal })
    const worker = await workerStarted()
    ac.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker.terminated).toBe(true)
    expect(runPixelDiff).not.toHaveBeenCalled()
  })

  it('closes the bitmaps and starts no worker when cancelled before it starts', async () => {
    stubOffThread()
    const made: ReturnType<typeof bitmap>[] = []
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { const b = bitmap(); made.push(b); return b }))
    const ac = new AbortController()
    ac.abort()
    await expect(computeImageDiff({ a: image(4, 3), b: image(4, 3), color: [0, 0, 0, 255], signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(FakeWorker.last).toBeNull()
    expect(made.every(b => b.close.mock.calls.length === 1)).toBe(true)
  })
})
