// Main-thread client for `pixelDiff.worker.ts`. Loaded on demand (dynamic
// import) the first time the difference mode opens, so the image view's own
// chunk stays small. Where Worker or OffscreenCanvas is missing the same band
// loop runs on the main thread, yielding a macrotask after each band so the UI
// keeps answering input.
import type { PixelDiffMessage, PixelDiffRequest } from './pixelDiff.worker'
import pixelDiffWorkerUrl from './pixelDiff.worker.ts?worker&url'
import { canvasBandReader, runPixelDiff, tileSize, type PixelDiffResult } from './pixelDiff'
import { workerUrlWithBuildKey } from '../../utils/workerCacheKey'

export interface ImageDiffRequest {
  a: HTMLImageElement
  b: HTMLImageElement
  color: [number, number, number, number]
  tolerance?: number
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}

function abortError(): DOMException {
  return new DOMException('cancelled', 'AbortError')
}

async function viaWorker(req: ImageDiffRequest): Promise<PixelDiffResult> {
  const [a, b] = await Promise.all([createImageBitmap(req.a), createImageBitmap(req.b)])
  if (req.signal?.aborted) { a.close(); b.close(); throw abortError() }
  const worker = new Worker(workerUrlWithBuildKey(pixelDiffWorkerUrl), { type: 'module' })
  return new Promise<PixelDiffResult>((resolve, reject) => {
    const finish = () => {
      worker.terminate()
      req.signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => { finish(); reject(abortError()) }
    req.signal?.addEventListener('abort', onAbort)
    worker.onmessage = (e: MessageEvent<PixelDiffMessage>) => {
      const m = e.data
      if (m.type === 'progress') { req.onProgress?.(m.done / Math.max(1, m.total)); return }
      finish()
      if (m.type === 'error') reject(new Error(m.error))
      else resolve({ differing: m.differing, total: m.total, width: m.width, height: m.height, mask: m.mask, maskWidth: m.maskWidth, maskHeight: m.maskHeight })
    }
    worker.onerror = (e) => { finish(); reject(new Error(e.message || 'worker error')) }
    const msg: PixelDiffRequest = { a, b, tolerance: req.tolerance ?? 0, color: req.color }
    worker.postMessage(msg, [a, b])
  })
}

async function onMainThread(req: ImageDiffRequest): Promise<PixelDiffResult> {
  const width = Math.max(req.a.naturalWidth, req.b.naturalWidth)
  const height = Math.max(req.a.naturalHeight, req.b.naturalHeight)
  const tile = tileSize(width, height)
  const make = () => {
    const c = document.createElement('canvas')
    c.width = tile.w
    c.height = tile.h
    const ctx = c.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('2d context unavailable')
    return ctx
  }
  return runPixelDiff(canvasBandReader(make(), make(), req.a, req.b), {
    width, height, tolerance: req.tolerance, color: req.color,
    onProgress: (done, total) => req.onProgress?.(done / Math.max(1, total)),
    yieldBetweenBands: () => new Promise(resolve => setTimeout(resolve, 0)),
    isCancelled: () => req.signal?.aborted ?? false,
  })
}

/** Computes the pixel difference of two decoded images. */
export function computeImageDiff(req: ImageDiffRequest): Promise<PixelDiffResult> {
  const offThread = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function'
  if (!offThread) return onMainThread(req)
  // An SVG with no intrinsic size can refuse `createImageBitmap`; the band
  // loop on the main thread draws it through a canvas instead.
  return viaWorker(req).catch((err: unknown) => {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    return onMainThread(req)
  })
}
