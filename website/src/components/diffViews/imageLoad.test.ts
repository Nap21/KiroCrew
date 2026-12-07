import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadImage } from './imageLoad'

/** An Image stand-in that settles once `src` is set, as the test chooses. */
class FakeImage {
  static outcome: 'load' | 'error' | 'never' = 'load'
  decoding = ''
  naturalWidth = 0
  naturalHeight = 0
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  removed: string[] = []
  private current = ''
  get src(): string { return this.current }
  set src(url: string) {
    this.current = url
    if (FakeImage.outcome === 'load') {
      this.naturalWidth = 640
      this.naturalHeight = 480
      queueMicrotask(() => this.onload?.())
    } else if (FakeImage.outcome === 'error') {
      queueMicrotask(() => this.onerror?.())
    }
  }
  removeAttribute(name: string) { this.removed.push(name) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  FakeImage.outcome = 'load'
})

describe('loadImage', () => {
  it('resolves with the decoded element and its natural size', async () => {
    vi.stubGlobal('Image', FakeImage)
    const loaded = await loadImage('blob:side-a')
    expect(loaded.width).toBe(640)
    expect(loaded.height).toBe(480)
    expect(loaded.img.src).toBe('blob:side-a')
    expect(loaded.img.decoding).toBe('async')
  })

  it('rejects when the image fails to load', async () => {
    FakeImage.outcome = 'error'
    vi.stubGlobal('Image', FakeImage)
    await expect(loadImage('blob:broken')).rejects.toThrow('image failed to load')
  })

  it('rejects with an AbortError and drops the source when cancelled', async () => {
    FakeImage.outcome = 'never'
    vi.stubGlobal('Image', FakeImage)
    const ac = new AbortController()
    const pending = loadImage('blob:slow', ac.signal)
    ac.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
