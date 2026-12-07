/**
 * Pixel difference of two images, computed tile by tile so memory stays
 * bounded by one tile and the caller can yield between tiles. A tile spans the
 * whole width when a row fits the tile budget, so most images are read in
 * bands of full rows; a very wide image is also cut across.
 *
 * Both images are laid out from the top-left corner over the larger width and
 * height; a pixel one image does not cover is transparent there, so a size
 * change counts as a difference. The full-resolution count is exact. The mask
 * returned for display is downscaled by an integer factor so it never holds
 * more than `MASK_MAX_PIXELS` pixels: a mask pixel is set when any source pixel
 * of its block differs.
 */

/** Upper bound on the display mask, in pixels (RGBA, 4 bytes each). */
export const MASK_MAX_PIXELS = 4_000_000
/** Longest side of any canvas this module draws on: past a browser's limit
 *  (65,535 in Chromium, less elsewhere) a canvas reads back as transparent
 *  without an error, so two different images would compare as identical. */
export const CANVAS_MAX_SIDE = 16_384
/** Most pixels one tile read holds. */
export const BAND_PIXELS = 1_000_000

export interface PixelDiffResult {
  /** Pixels that differ, at full resolution. */
  differing: number
  /** Pixels compared: width x height of the union box. */
  total: number
  width: number
  height: number
  /** The display mask: RGBA, `maskWidth x maskHeight`, coloured where pixels differ. */
  mask: Uint8ClampedArray
  maskWidth: number
  maskHeight: number
}

/** Reads the `w x h` tile at (`x0`, `y0`) of both images as RGBA. */
export type BandReader = (x0: number, y0: number, w: number, h: number) => [Uint8ClampedArray, Uint8ClampedArray]

export interface PixelDiffOptions {
  width: number
  height: number
  /** Largest per-channel difference still treated as equal (0 = exact). */
  tolerance?: number
  /** Mask colour, RGBA 0-255. */
  color: [number, number, number, number]
  maskMaxPixels?: number
  bandPixels?: number
  onProgress?: (done: number, total: number) => void
  /** Awaited between bands so a main-thread run gives the UI a turn. */
  yieldBetweenBands?: () => Promise<void>
  /** Checked between bands; a true value stops the run with an AbortError. */
  isCancelled?: () => boolean
}

/** The integer downscale whose rounded-up mask holds at most `maxPixels` and
 *  has no side over `CANVAS_MAX_SIDE` (the mask is drawn on a canvas). */
export function maskScale(width: number, height: number, maxPixels = MASK_MAX_PIXELS): number {
  const fits = (s: number) => {
    const w = Math.ceil(width / s)
    const h = Math.ceil(height / s)
    return w * h <= maxPixels && w <= CANVAS_MAX_SIDE && h <= CANVAS_MAX_SIDE
  }
  let scale = Math.max(1, Math.ceil(Math.sqrt((width * height) / maxPixels)),
    Math.ceil(Math.max(width, height) / CANVAS_MAX_SIDE))
  if (scale > 1 && fits(scale - 1)) scale-- // the square root can overshoot by one
  if (fits(1)) return 1
  // A thin image rounds one side up to 1 at every scale, so grow until it fits.
  while (!fits(scale)) scale++
  return scale
}

/** The tile `runPixelDiff` reads: at most `tilePixels` pixels and
 *  `CANVAS_MAX_SIDE` on either side, whole rows when one row fits. */
export function tileSize(width: number, height: number, tilePixels = BAND_PIXELS): { w: number; h: number } {
  const w = Math.max(1, Math.min(width, tilePixels, CANVAS_MAX_SIDE))
  const h = Math.max(1, Math.min(height, Math.floor(tilePixels / w), CANVAS_MAX_SIDE))
  return { w, h }
}

/** Compares one `width x rows` tile at (`x0`, `y0`); marks `mask` and returns
 *  the count of differing pixels. */
export function diffBand(
  a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, rows: number, y0: number,
  tolerance: number, mask: Uint8ClampedArray, maskWidth: number, scale: number,
  color: [number, number, number, number], x0 = 0,
): number {
  let count = 0
  for (let y = 0; y < rows; y++) {
    const rowOff = y * width * 4
    const my = Math.floor((y0 + y) / scale) * maskWidth
    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 4
      if (
        Math.abs(a[p] - b[p]) > tolerance || Math.abs(a[p + 1] - b[p + 1]) > tolerance
        || Math.abs(a[p + 2] - b[p + 2]) > tolerance || Math.abs(a[p + 3] - b[p + 3]) > tolerance
      ) {
        count++
        const m = (my + Math.floor((x0 + x) / scale)) * 4
        mask[m] = color[0]
        mask[m + 1] = color[1]
        mask[m + 2] = color[2]
        mask[m + 3] = color[3]
      }
    }
  }
  return count
}

export async function runPixelDiff(read: BandReader, opts: PixelDiffOptions): Promise<PixelDiffResult> {
  const { width, height } = opts
  const tolerance = opts.tolerance ?? 0
  const scale = maskScale(width, height, opts.maskMaxPixels)
  const maskWidth = Math.max(1, Math.ceil(width / scale))
  const maskHeight = Math.max(1, Math.ceil(height / scale))
  const mask = new Uint8ClampedArray(maskWidth * maskHeight * 4)
  const tile = tileSize(width, height, opts.bandPixels ?? BAND_PIXELS)
  const total = width * height
  let differing = 0
  let done = 0
  for (let y0 = 0; y0 < height; y0 += tile.h) {
    const rows = Math.min(tile.h, height - y0)
    for (let x0 = 0; x0 < width; x0 += tile.w) {
      if (opts.isCancelled?.()) throw new DOMException('cancelled', 'AbortError')
      const cols = Math.min(tile.w, width - x0)
      const [a, b] = read(x0, y0, cols, rows)
      differing += diffBand(a, b, cols, rows, y0, tolerance, mask, maskWidth, scale, opts.color, x0)
      done += cols * rows
      opts.onProgress?.(done, total)
      if (opts.yieldBetweenBands && done < total) await opts.yieldBetweenBands()
    }
  }
  return { differing, total, width, height, mask, maskWidth, maskHeight }
}

/** Minimal 2D context surface the band reader needs (canvas or offscreen). */
interface Band2D {
  clearRect(x: number, y: number, w: number, h: number): void
  drawImage(image: CanvasImageSource, dx: number, dy: number): void
  getImageData(x: number, y: number, w: number, h: number): ImageData
}

/** A tile reader that draws each image onto its own tile-sized context. */
export function canvasBandReader(ctxA: Band2D, ctxB: Band2D, a: CanvasImageSource, b: CanvasImageSource): BandReader {
  return (x0, y0, w, h) => {
    ctxA.clearRect(0, 0, w, h)
    ctxB.clearRect(0, 0, w, h)
    ctxA.drawImage(a, -x0, -y0)
    ctxB.drawImage(b, -x0, -y0)
    return [ctxA.getImageData(0, 0, w, h).data, ctxB.getImageData(0, 0, w, h).data]
  }
}
