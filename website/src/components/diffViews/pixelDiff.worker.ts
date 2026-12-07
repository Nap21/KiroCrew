/// <reference lib="webworker" />
// Pixel-difference worker: draws both images tile by tile on OffscreenCanvas
// and runs `runPixelDiff` off the renderer thread, so a 50-megapixel pair
// never blocks the UI. One worker serves one request and is terminated after.
import { canvasBandReader, runPixelDiff, tileSize } from './pixelDiff'

export interface PixelDiffRequest {
  a: ImageBitmap
  b: ImageBitmap
  tolerance: number
  color: [number, number, number, number]
}

export type PixelDiffMessage =
  | { type: 'progress'; done: number; total: number }
  | { type: 'result'; differing: number; total: number; width: number; height: number; mask: Uint8ClampedArray; maskWidth: number; maskHeight: number }
  | { type: 'error'; error: string }

const ctx = self as unknown as DedicatedWorkerGlobalScope

ctx.onmessage = async (e: MessageEvent<PixelDiffRequest>) => {
  const { a, b, tolerance, color } = e.data
  try {
    const width = Math.max(a.width, b.width)
    const height = Math.max(a.height, b.height)
    const tile = tileSize(width, height)
    const ca = new OffscreenCanvas(tile.w, tile.h).getContext('2d', { willReadFrequently: true })
    const cb = new OffscreenCanvas(tile.w, tile.h).getContext('2d', { willReadFrequently: true })
    if (!ca || !cb) throw new Error('2d context unavailable')
    const res = await runPixelDiff(canvasBandReader(ca, cb, a, b), {
      width, height, tolerance, color,
      onProgress: (done, total) => ctx.postMessage({ type: 'progress', done, total } satisfies PixelDiffMessage),
    })
    ctx.postMessage({ type: 'result', ...res } satisfies PixelDiffMessage, [res.mask.buffer])
  } catch (err) {
    ctx.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) } satisfies PixelDiffMessage)
  } finally {
    a.close()
    b.close()
  }
}
