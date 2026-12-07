import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const runPixelDiff = vi.fn()
vi.mock('./pixelDiff', () => ({
  runPixelDiff: (...args: unknown[]) => runPixelDiff(...args),
  canvasBandReader: () => 'reader',
  tileSize: () => ({ w: 8, h: 4 }),
}))

type Handler = (e: { data: unknown }) => Promise<void>

let getContext: () => unknown
class FakeOffscreenCanvas {
  constructor(public width: number, public height: number) {}
  getContext() { return getContext() }
}

function bitmap(width: number, height: number) {
  return { width, height, close: vi.fn() }
}

let handler: Handler
let posted: unknown[][]

beforeEach(async () => {
  vi.resetModules()
  runPixelDiff.mockReset()
  getContext = () => ({})
  posted = []
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  vi.spyOn(self, 'postMessage').mockImplementation(((...args: unknown[]) => { posted.push(args) }) as typeof self.postMessage)
  await import('./pixelDiff.worker')
  handler = (self as unknown as { onmessage: Handler }).onmessage
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ;(self as unknown as { onmessage: unknown }).onmessage = null
})

describe('pixelDiff worker', () => {
  it('diffs both bitmaps, reports progress, posts the result and closes the bitmaps', async () => {
    const mask = new Uint8ClampedArray(4)
    runPixelDiff.mockImplementation(async (_read, opts) => {
      opts.onProgress(1, 2)
      return { differing: 1, total: 6, width: 3, height: 2, mask, maskWidth: 3, maskHeight: 2 }
    })
    const a = bitmap(3, 1)
    const b = bitmap(2, 2)

    await handler({ data: { a, b, tolerance: 4, color: [9, 9, 9, 255] } })

    expect(runPixelDiff.mock.calls[0][1]).toMatchObject({ width: 3, height: 2, tolerance: 4, color: [9, 9, 9, 255] })
    expect(posted[0][0]).toEqual({ type: 'progress', done: 1, total: 2 })
    expect(posted[1][0]).toMatchObject({ type: 'result', differing: 1, total: 6, mask })
    expect(posted[1][1]).toEqual([mask.buffer])
    expect(a.close).toHaveBeenCalledTimes(1)
    expect(b.close).toHaveBeenCalledTimes(1)
  })

  it('posts an error when no 2d context is available, and still closes the bitmaps', async () => {
    getContext = () => null
    const a = bitmap(1, 1)
    const b = bitmap(1, 1)

    await handler({ data: { a, b, tolerance: 0, color: [0, 0, 0, 255] } })

    expect(posted[0][0]).toEqual({ type: 'error', error: '2d context unavailable' })
    expect(runPixelDiff).not.toHaveBeenCalled()
    expect(a.close).toHaveBeenCalledTimes(1)
    expect(b.close).toHaveBeenCalledTimes(1)
  })

  it('posts a non-Error failure as its text', async () => {
    runPixelDiff.mockRejectedValue('band failed')
    await handler({ data: { a: bitmap(1, 1), b: bitmap(1, 1), tolerance: 0, color: [0, 0, 0, 255] } })
    expect(posted[0][0]).toEqual({ type: 'error', error: 'band failed' })
  })
})
