import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '../../test/helpers'
import MediaDiffView, { fmtMediaDuration } from './MediaDiffView'
import { diffSummary } from './testFixtures'
import { DiffRecoveryContext } from '../largeDiff/diffRecovery'

vi.mock('./imageLoad', () => ({
  loadImage: vi.fn((url: string) => Promise.resolve({
    img: { src: url } as unknown as HTMLImageElement,
    width: url.includes('old') ? 40 : 60,
    height: url.includes('old') ? 30 : 30,
  })),
}))

const computeImageDiff = vi.fn()
vi.mock('./pixelDiffClient', () => ({ computeImageDiff: (...args: unknown[]) => computeImageDiff(...args) }))

// `renderImage` waits for `image-diff-view`, which exists only once
// MediaDiffView's `lazy(() => import('./ImageDiffView'))` chunk has loaded and
// committed; a cold, loaded worker can take longer than the 1000ms default.
const LAZY_IMAGE_VIEW_TIMEOUT_MS = 5000

const OLD = '/api/file-diff/blob?diff_id=d1&side=old'
const NEW = '/api/file-diff/blob?diff_id=d1&side=new'

beforeEach(() => {
  computeImageDiff.mockReset()
  computeImageDiff.mockResolvedValue({
    differing: 7, total: 1800, width: 60, height: 30,
    mask: new Uint8ClampedArray(60 * 30 * 4), maskWidth: 60, maskHeight: 30,
  })
})

afterEach(() => {
  vi.clearAllMocks()
})

async function renderImage(opts: { oldUrl?: string | null; newUrl?: string | null; oldExists?: boolean; newExists?: boolean } = {}) {
  const view = renderWithProviders(
    <MediaDiffView
      summary={diffSummary('image', { oldExists: opts.oldExists, newExists: opts.newExists })}
      oldUrl={opts.oldUrl === undefined ? OLD : opts.oldUrl}
      newUrl={opts.newUrl === undefined ? NEW : opts.newUrl}
      fileName="logo.png"
    />,
  )
  await screen.findByTestId('image-diff-view', undefined, { timeout: LAZY_IMAGE_VIEW_TIMEOUT_MS })
  return view
}

function mode(label: string) {
  fireEvent.click(screen.getByRole('radio', { name: label }))
}

describe('MediaDiffView: images', () => {
  it('renders side by side with sizes and pixel dimensions for both sides', async () => {
    await renderImage()
    expect(await screen.findByAltText('Earlier version of logo.png')).toBeTruthy()
    expect(await screen.findByAltText('Current version of logo.png')).toBeTruthy()
    expect(screen.getByTestId('diff-side-caption-old').textContent).toContain('40 × 30 px')
    expect(screen.getByTestId('diff-side-caption-new').textContent).toContain('60 × 30 px')
    expect(screen.getByTestId('diff-side-caption-old').textContent).toContain('2kB')
  })

  it('swipe mode moves the divider with the keyboard', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    mode('Swipe')
    const slider = await screen.findByRole('slider', { name: 'Swipe position' })
    const layer = screen.getByTestId('swipe-new-layer')
    expect(layer.style.clipPath).toBe('inset(0 0 0 50%)')
    slider.focus()
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(layer.style.clipPath).toBe('inset(0 0 0 51%)')
    fireEvent.keyDown(slider, { key: 'Home' })
    expect(layer.style.clipPath).toBe('inset(0 0 0 0%)')
  })

  it('swipe mode keeps the slider as wide as the image, so the handle sits under the line', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    mode('Swipe')
    await screen.findByRole('slider', { name: 'Swipe position' })
    const stage = screen.getByTestId('swipe-new-layer').parentElement as HTMLElement
    const track = screen.getByTestId('swipe-slider')
    expect(stage.style.width).not.toBe('')
    expect(track.style.width).toBe(stage.style.width)
    expect(track.style.maxWidth).toBe('100%')
  })

  it('onion skin mode sets the current version opacity from the slider', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    mode('Onion skin')
    const slider = await screen.findByRole('slider', { name: 'Opacity of the current version' })
    fireEvent.keyDown(slider, { key: 'End' })
    expect((screen.getByAltText('Current version of logo.png') as HTMLImageElement).style.opacity).toBe('1')
  })

  it('difference mode computes the pixel difference and reports the count', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    mode('Difference')
    expect((await screen.findByTestId('pixel-diff-result')).textContent).toContain('7 of 1,800 pixels differ')
    expect(computeImageDiff).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('pixel-diff-canvas')).toBeTruthy()
  })

  it('zoom buttons change the scale shown', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    const scale = within(screen.getByRole('radiogroup', { name: 'Image scale' }))
    expect(scale.getByRole('radio', { name: 'Fit' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(scale.getByRole('radio', { name: 'Actual size' }))
    expect(screen.getByText('100%')).toBeTruthy()
    expect(scale.getByRole('radio', { name: 'Actual size' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('125%')).toBeTruthy()
    // A zoom step leaves both named scales unchosen.
    expect(scale.getAllByRole('radio').map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false'])
  })

  it('keeps the zoom actions to one pair of buttons', async () => {
    await renderImage()
    await screen.findByAltText('Earlier version of logo.png')
    const zoom = within(screen.getByRole('group', { name: 'Zoom' }))
    expect(zoom.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Zoom out', 'Zoom in'])
  })

  it('says a side that failed to load as a blocking notice: there is no comparison left to show', async () => {
    const { loadImage } = await import('./imageLoad')
    const loads = vi.mocked(loadImage)
    const original = loads.getMockImplementation()
    // clearAllMocks keeps an implementation, so put the module's back for the next case.
    onTestFinished(() => { if (original) loads.mockImplementation(original) })
    loads.mockImplementation((url: string) => url.includes('new')
      ? Promise.reject(new Error('image failed to load'))
      : Promise.resolve({ img: { src: url } as unknown as HTMLImageElement, width: 40, height: 30 }))
    await renderImage()
    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent('An image could not be loaded.')
    expect(screen.queryByAltText('Current version of logo.png')).toBeNull()
  })

  it('an added file shows only the new side, labelled, with no mode picker', async () => {
    await renderImage({ oldUrl: null, oldExists: false })
    expect(await screen.findByAltText('Current version of logo.png')).toBeTruthy()
    expect(screen.queryByAltText('Earlier version of logo.png')).toBeNull()
    expect(screen.getByTestId('diff-missing-side').textContent).toBe('This file is new. There is no earlier version to compare.')
    expect(screen.queryByRole('radio', { name: 'Swipe' })).toBeNull()
  })
})

describe('MediaDiffView: other kinds', () => {
  it('pdf shows two frames side by side', () => {
    renderWithProviders(<MediaDiffView summary={diffSummary('pdf')} oldUrl={OLD} newUrl={NEW} fileName="r.pdf" />)
    expect(screen.getByTitle('Earlier version of r.pdf').getAttribute('src')).toBe(OLD)
    expect(screen.getByTitle('Current version of r.pdf').getAttribute('src')).toBe(NEW)
  })

  it('a deleted video shows only the old player with a note', () => {
    renderWithProviders(<MediaDiffView summary={diffSummary('video', { newExists: false })} oldUrl={OLD} newUrl={null} fileName="v.mp4" />)
    expect(screen.getByLabelText('Earlier version of v.mp4').tagName).toBe('VIDEO')
    expect(screen.queryByTestId('player-pane-new')).toBeNull()
    expect(screen.getByTestId('diff-missing-side').textContent).toBe('This file was deleted. Only the earlier version exists.')
  })

  it('audio shows two players', () => {
    renderWithProviders(<MediaDiffView summary={diffSummary('audio')} oldUrl={OLD} newUrl={NEW} fileName="a.wav" />)
    expect(screen.getByLabelText('Earlier version of a.wav').tagName).toBe('AUDIO')
    expect(screen.getByLabelText('Current version of a.wav').tagName).toBe('AUDIO')
  })

  it.each([['video', 'v.mp4'], ['audio', 'a.wav']] as const)('a %s side that fails to load is a blocking notice whose retry recovers and reloads', async (kind, name) => {
    const recover = vi.fn(() => Promise.resolve())
    renderWithProviders(
      <DiffRecoveryContext.Provider value={{ recover, recoverOnce: vi.fn() }}>
        <MediaDiffView summary={diffSummary(kind)} oldUrl={OLD} newUrl={NEW} fileName={name} path={`/w/${name}`} />
      </DiffRecoveryContext.Provider>,
    )
    const player = screen.getByLabelText(`Current version of ${name}`)
    fireEvent.error(player)
    const notice = screen.getByTestId('media-diff-failed-notice')
    expect(notice).toHaveAttribute('role', 'alert')
    expect(notice).toHaveTextContent('A version of this file could not be loaded.')
    expect(screen.queryByLabelText(`Current version of ${name}`)).toBeNull()
    expect(screen.getByTestId('media-diff-download')).toBeTruthy()
    fireEvent.click(screen.getByTestId('media-diff-retry'))
    expect(recover).toHaveBeenCalledTimes(1)
    const reloaded = await screen.findByLabelText(`Current version of ${name}`)
    expect(reloaded).not.toBe(player)
    expect(screen.queryByTestId('media-diff-failed')).toBeNull()
  })

  it('a failed side offers no download when the current file does not exist', () => {
    renderWithProviders(<MediaDiffView summary={diffSummary('video', { newExists: false })} oldUrl={OLD} newUrl={null} fileName="v.mp4" path="/w/v.mp4" />)
    fireEvent.error(screen.getByLabelText('Earlier version of v.mp4'))
    expect(screen.getByTestId('media-diff-failed-notice')).toBeTruthy()
    expect(screen.queryByTestId('media-diff-download')).toBeNull()
    expect(screen.getByTestId('media-diff-retry')).toBeTruthy()
  })

  it('a pdf frame that loaded the gateway\'s error answer is a blocking notice', () => {
    renderWithProviders(<MediaDiffView summary={diffSummary('pdf')} oldUrl={OLD} newUrl={NEW} fileName="r.pdf" path="/w/r.pdf" />)
    const ok = screen.getByTitle('Earlier version of r.pdf')
    Object.defineProperty(ok, 'contentDocument', { configurable: true, value: { contentType: 'application/pdf' } })
    fireEvent.load(ok)
    expect(screen.queryByTestId('media-diff-failed')).toBeNull()
    const gone = screen.getByTitle('Current version of r.pdf')
    Object.defineProperty(gone, 'contentDocument', { configurable: true, value: { contentType: 'application/json' } })
    fireEvent.load(gone)
    expect(screen.getByTestId('media-diff-failed-notice')).toHaveTextContent('A version of this file could not be loaded.')
    expect(screen.queryByTitle('Current version of r.pdf')).toBeNull()
  })

  it('formats a media duration', () => {
    expect(fmtMediaDuration(125)).toBe('2m 5s')
    expect(fmtMediaDuration(Number.NaN)).toBeNull()
  })
})
