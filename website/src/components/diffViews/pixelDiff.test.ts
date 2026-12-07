import { describe, expect, it, vi } from 'vitest'
import { CANVAS_MAX_SIDE, maskScale, runPixelDiff, tileSize, type BandReader } from './pixelDiff'

const COLOR: [number, number, number, number] = [255, 255, 255, 255]

/** A solid RGBA image of `w x h`, with the listed pixels set to another colour. */
function image(w: number, h: number, changed: Array<[number, number]> = []): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h; i++) px.set([10, 20, 30, 255], i * 4)
  for (const [x, y] of changed) px.set([200, 20, 30, 255], (y * w + x) * 4)
  return px
}

/** The `tw x th` tile at (`x0`, `y0`) of a `w`-wide image. */
function tileOf(px: Uint8ClampedArray, w: number, x0: number, y0: number, tw: number, th: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(tw * th * 4)
  for (let y = 0; y < th; y++) out.set(px.subarray(((y0 + y) * w + x0) * 4, ((y0 + y) * w + x0 + tw) * 4), y * tw * 4)
  return out
}

function reader(a: Uint8ClampedArray, b: Uint8ClampedArray, w: number): BandReader {
  return (x0, y0, tw, th) => [tileOf(a, w, x0, y0, tw, th), tileOf(b, w, x0, y0, tw, th)]
}

describe('runPixelDiff', () => {
  it('counts exactly the differing pixels of two tiny images and marks them in the mask', async () => {
    const w = 4
    const h = 3
    const a = image(w, h)
    const b = image(w, h, [[1, 0], [3, 2]])
    const res = await runPixelDiff(reader(a, b, w), { width: w, height: h, color: COLOR, bandPixels: 4 })
    expect(res.differing).toBe(2)
    expect(res.total).toBe(12)
    expect([res.maskWidth, res.maskHeight]).toEqual([4, 3])
    const set = []
    for (let i = 0; i < w * h; i++) if (res.mask[i * 4 + 3] === 255) set.push(i)
    expect(set).toEqual([1, 11])
  })

  it('treats a difference within the tolerance as equal', async () => {
    const a = image(2, 1)
    const b = a.slice()
    b[0] += 3
    const exact = await runPixelDiff(reader(a, b, 2), { width: 2, height: 1, color: COLOR })
    const loose = await runPixelDiff(reader(a, b, 2), { width: 2, height: 1, color: COLOR, tolerance: 3 })
    expect([exact.differing, loose.differing]).toEqual([1, 0])
  })

  it('reads one band at a time, reports progress and yields between bands', async () => {
    const w = 2
    const h = 5
    const a = image(w, h)
    const read = vi.fn(reader(a, image(w, h, [[0, 4]]), w))
    const progress: number[] = []
    const yieldFn = vi.fn(() => Promise.resolve())
    const res = await runPixelDiff(read, { width: w, height: h, color: COLOR, bandPixels: 4, onProgress: d => progress.push(d), yieldBetweenBands: yieldFn })
    expect(read.mock.calls).toEqual([[0, 0, 2, 2], [0, 2, 2, 2], [0, 4, 2, 1]])
    expect(progress).toEqual([4, 8, 10])
    expect(yieldFn).toHaveBeenCalledTimes(2)
    expect(res.differing).toBe(1)
  })

  it('stops with an AbortError when cancelled', async () => {
    const a = image(1, 1)
    await expect(runPixelDiff(reader(a, a, 1), { width: 1, height: 1, color: COLOR, isCancelled: () => true }))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('downscales the display mask for a 50-megapixel image', () => {
    const s = maskScale(10_000, 5_000)
    expect(s).toBe(4)
    expect(Math.ceil(10_000 / s) * Math.ceil(5_000 / s)).toBeLessThanOrEqual(4_000_000)
    expect(maskScale(100, 100)).toBe(1)
  })

  it('keeps the mask within its budget for a very thin image', () => {
    // 16,000,000 x 1: the square-root scale (2) leaves 8,000,000 mask pixels.
    const s = maskScale(16_000_000, 1)
    expect(Math.ceil(16_000_000 / s) * Math.ceil(1 / s)).toBeLessThanOrEqual(4_000_000)
  })

  it('keeps every tile and mask side within what a browser canvas can hold', () => {
    // Past its side limit a canvas reads back transparent without an error.
    for (const [w, h] of [[16_000_000, 1], [70_000, 4], [4, 200_000], [10, 70_000]]) {
      const tile = tileSize(w, h)
      expect(Math.max(tile.w, tile.h)).toBeLessThanOrEqual(CANVAS_MAX_SIDE)
      expect(tile.w * tile.h).toBeLessThanOrEqual(1_000_000)
      const s = maskScale(w, h)
      expect(Math.max(Math.ceil(w / s), Math.ceil(h / s))).toBeLessThanOrEqual(CANVAS_MAX_SIDE)
      expect(Math.ceil(w / s) * Math.ceil(h / s)).toBeLessThanOrEqual(4_000_000)
    }
    expect(tileSize(70_000, 4)).toEqual({ w: CANVAS_MAX_SIDE, h: 4 })
    expect(maskScale(100, 100)).toBe(1)
    expect(maskScale(10_000, 5_000)).toBe(4)
  })

  it('cuts a row wider than the tile budget across, so no read is wider than it', async () => {
    expect(tileSize(2_000, 3_000)).toEqual({ w: 2_000, h: 500 })
    const w = 10
    const a = image(w, 2)
    const read = vi.fn(reader(a, image(w, 2, [[7, 1]]), w))
    const res = await runPixelDiff(read, { width: w, height: 2, color: COLOR, bandPixels: 4, maskMaxPixels: 100 })
    for (const [, , tw, th] of read.mock.calls) expect(tw * th).toBeLessThanOrEqual(4)
    expect(res.differing).toBe(1)
    // The changed pixel is marked at its own column, not at its column in the tile.
    expect(res.mask[(1 * res.maskWidth + 7) * 4 + 3]).toBe(255)
    expect(res.mask.reduce((n, v, i) => n + (i % 4 === 3 && v ? 1 : 0), 0)).toBe(1)
  })
})
