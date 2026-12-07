/**
 * Image and SVG compare: side by side, swipe, onion skin and a pixel
 * difference overlay. Every mode draws both images from their top-left corner
 * at one shared scale, so a pixel of one sits over the same pixel of the other
 * even when their sizes differ. "Fit" scales the pair to the panel; zooming
 * scrolls inside the stage.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react'
import type { FileDiffSummary } from '../../api/fileDiffTypes'
import { Btn, IconButton, Slider } from '../ui'
import SegmentedControl from '../SegmentedControl'
import ErrorNotice from '../ErrorNotice'
import { fmtNumber, fmtPercent, fmtPercentFloor } from '../../i18n/format'
import { loadImage } from './imageLoad'
import { MissingSideNote, SideCaption, presentSides, type SideKey } from './SideCaption'
import type { PixelDiffResult } from './pixelDiff'

export type ImageMode = 'side' | 'swipe' | 'onion' | 'difference'
/** The scales a reader picks by name; `custom` (no segment) is any zoom step
 *  away from them. */
type ZoomPreset = 'fit' | 'actual'

const ZOOM_MIN = 0.05
const ZOOM_MAX = 16
const ZOOM_STEP = 1.25
/** The alpha mask the worker writes; the theme colour is applied on draw. */
const MASK_OPAQUE: [number, number, number, number] = [255, 255, 255, 255]

type Dims = { width: number; height: number }

function useImage(url: string | null) {
  return useQuery({
    queryKey: ['diffViews', 'image', url],
    queryFn: ({ signal }) => loadImage(url as string, signal),
    enabled: url !== null,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  })
}

/** Width of the element, tracked while it is mounted. */
function useElementWidth() {
  const [width, setWidth] = useState(0)
  const observer = useRef<ResizeObserver | null>(null)
  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect()
    observer.current = null
    if (!el) return
    setWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    observer.current = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? el.clientWidth))
    observer.current.observe(el)
  }, [])
  useEffect(() => () => observer.current?.disconnect(), [])
  return [ref, width] as const
}

function Stage({ box, scale, label, children }: { box: Dims; scale: number; label: string; children: React.ReactNode }) {
  return (
    <div
      className="overflow-auto max-h-[75vh] max-w-full rounded-md border border-border bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a zoomed image holds nothing focusable, so the scroller needs its own tab stop for keyboard scrolling.
      tabIndex={0}
      role="group"
      aria-label={label}
    >
      <div className="relative" style={{ width: Math.max(1, box.width * scale), height: Math.max(1, box.height * scale) }}>
        {children}
      </div>
    </div>
  )
}

function Layer({ url, dims, scale, alt, style }: { url: string; dims: Dims; scale: number; alt: string; style?: React.CSSProperties }) {
  return (
    <img
      src={url}
      alt={alt}
      draggable={false}
      className="absolute left-0 top-0 max-w-none select-none"
      style={{ width: dims.width * scale, height: dims.height * scale, ...style }}
    />
  )
}

function DifferenceLayer({ oldImg, newImg, box, scale, cacheKey }: {
  oldImg: HTMLImageElement; newImg: HTMLImageElement; box: Dims; scale: number; cacheKey: [string, string]
}) {
  const { t } = useTranslation()
  const [progress, setProgress] = useState(0)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const colorProbe = useRef<HTMLSpanElement>(null)
  const diff = useQuery({
    queryKey: ['diffViews', 'pixelDiff', ...cacheKey],
    queryFn: async ({ signal }): Promise<PixelDiffResult> => {
      setProgress(0)
      const { computeImageDiff } = await import('./pixelDiffClient')
      return computeImageDiff({ a: oldImg, b: newImg, color: MASK_OPAQUE, signal, onProgress: setProgress })
    },
    staleTime: Infinity,
    gcTime: 30_000,
    retry: false,
  })

  useEffect(() => {
    const res = diff.data
    const canvas = canvasRef.current
    if (!res || !canvas) return
    canvas.width = res.maskWidth
    canvas.height = res.maskHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.putImageData(new ImageData(new Uint8ClampedArray(res.mask), res.maskWidth, res.maskHeight), 0, 0)
    // Tint the alpha mask with the theme's danger colour as the browser
    // resolved it, so the overlay follows the active palette.
    ctx.globalCompositeOperation = 'source-in'
    ctx.fillStyle = colorProbe.current ? getComputedStyle(colorProbe.current).color : ctx.fillStyle
    ctx.fillRect(0, 0, res.maskWidth, res.maskHeight)
    ctx.globalCompositeOperation = 'source-over'
  }, [diff.data])

  const res = diff.data
  return (
    <>
      <span ref={colorProbe} className="text-danger hidden" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className="absolute left-0 top-0"
        style={{ width: box.width * scale, height: box.height * scale, imageRendering: 'pixelated' }}
        aria-hidden="true"
        data-testid="pixel-diff-canvas"
      />
      <div className="sr-only" aria-live="polite">
        {diff.isPending ? t('components.diffViews.diff_computing', { percent: fmtPercent(progress) }) : null}
      </div>
      <DifferenceStatus
        pending={diff.isPending}
        progress={progress}
        error={diff.isError}
        onRetry={() => void diff.refetch()}
        result={res ?? null}
      />
    </>
  )
}

function DifferenceStatus({ pending, progress, error, onRetry, result }: {
  pending: boolean; progress: number; error: boolean; onRetry: () => void; result: PixelDiffResult | null
}) {
  const { t } = useTranslation()
  let body: React.ReactNode = null
  if (error) {
    body = (
      <ErrorNotice
        message={t('components.diffViews.diff_failed')}
        variant="inline"
        impact="partial"
        askAgent
        actions={<Btn onClick={onRetry}>{t('components.diffViews.retry')}</Btn>}
      />
    )
  } else if (pending) {
    body = <span>{t('components.diffViews.diff_computing', { percent: fmtPercent(progress) })}</span>
  } else if (result) {
    body = result.differing === 0
      ? <span>{t('components.diffViews.diff_none')}</span>
      : (
        <span data-testid="pixel-diff-result">
          {t('components.diffViews.diff_result', {
            differing: fmtNumber(result.differing),
            total: fmtNumber(result.total),
            percent: fmtPercentFloor(result.differing / Math.max(1, result.total), 2),
          })}
        </span>
      )
  }
  return <div className="sticky left-0 top-0 z-10 m-2 inline-block rounded-md border border-border bg-bg/90 px-2 py-1 text-[12px] text-text">{body}</div>
}

export default function ImageDiffView({ summary, oldUrl, newUrl, fileName }: {
  summary: FileDiffSummary; oldUrl: string | null; newUrl: string | null; fileName: string
}) {
  const { t } = useTranslation()
  const { hasOld, hasNew } = presentSides(oldUrl, newUrl, summary.old.exists, summary.new.exists)
  const oldQ = useImage(hasOld ? oldUrl : null)
  const newQ = useImage(hasNew ? newUrl : null)
  const [mode, setMode] = useState<ImageMode>('side')
  const [zoom, setZoom] = useState<'fit' | number>('fit')
  const [swipe, setSwipe] = useState(50)
  const [opacity, setOpacity] = useState(50)
  const [measureRef, panelWidth] = useElementWidth()

  const oldDims: Dims | null = oldQ.data ? { width: oldQ.data.width, height: oldQ.data.height } : null
  const newDims: Dims | null = newQ.data ? { width: newQ.data.width, height: newQ.data.height } : null
  const both = hasOld && hasNew
  const effectiveMode: ImageMode = both ? mode : 'side'
  const box: Dims = {
    width: Math.max(oldDims?.width ?? 0, newDims?.width ?? 0, 1),
    height: Math.max(oldDims?.height ?? 0, newDims?.height ?? 0, 1),
  }
  const columns = effectiveMode === 'side' && both ? 2 : 1
  const fitScale = useMemo(() => {
    const avail = panelWidth > 0 ? (panelWidth - (columns - 1) * 12) / columns - 2 : box.width
    const availH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight * 0.7 : box.height
    return Math.min(1, avail / box.width, availH / box.height)
  }, [panelWidth, columns, box.width, box.height])
  const scale = zoom === 'fit' ? fitScale : zoom
  const zoomBy = (factor: number) => setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale * factor)))

  const altFor = (side: SideKey) => side === 'old'
    ? t('components.diffViews.old_version_of', { name: fileName })
    : t('components.diffViews.new_version_of', { name: fileName })

  // A side that failed to load leaves no comparison to draw: the view's main
  // read failed, so the notice is blocking.
  const loadError = (oldQ.isError || newQ.isError) && (
    <ErrorNotice message={t('components.diffViews.image_failed')} variant="inline" impact="blocking" askAgent />
  )

  const pane = (side: SideKey) => {
    const url = side === 'old' ? oldUrl : newUrl
    const dims = side === 'old' ? oldDims : newDims
    return (
      <div className="flex min-w-0 flex-col gap-1" data-testid={`image-pane-${side}`}>
        <SideCaption side={side} info={summary[side]} dims={dims} />
        {url && dims && (
          <Stage box={dims} scale={scale} label={altFor(side)}>
            <Layer url={url} dims={dims} scale={scale} alt={altFor(side)} />
          </Stage>
        )}
      </div>
    )
  }

  const ready = (!hasOld || oldDims) && (!hasNew || newDims)
  const zoomPreset: ZoomPreset | 'custom' = zoom === 'fit' ? 'fit' : zoom === 1 ? 'actual' : 'custom'
  const zoomPresets: Array<{ key: ZoomPreset; label: string; icon?: React.ReactNode }> = [
    { key: 'fit', label: t('components.diffViews.zoom_fit'), icon: <Maximize size={13} aria-hidden="true" /> },
    { key: 'actual', label: t('components.diffViews.zoom_actual') },
  ]
  const segments = [
    { key: 'side' as const, label: t('components.diffViews.mode_side_by_side') },
    { key: 'swipe' as const, label: t('components.diffViews.mode_swipe') },
    { key: 'onion' as const, label: t('components.diffViews.mode_onion') },
    { key: 'difference' as const, label: t('components.diffViews.mode_difference') },
  ]

  return (
    <div className="flex flex-col gap-2 min-w-0" data-testid="image-diff-view" data-mode={effectiveMode}>
      <div className="flex flex-wrap items-center gap-2">
        {both && (
          <SegmentedControl<ImageMode>
            segments={segments}
            value={mode}
            onChange={setMode}
            layoutId="diff-views-image-mode"
            ariaLabel={t('components.diffViews.modes_label')}
            collapse={false}
            wrap="hug"
          />
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {/* Fit and Actual size are a mode, so a single choice; a zoom step
              leaves neither chosen. The two step buttons are the only actions. */}
          <SegmentedControl<ZoomPreset | 'custom'>
            segments={zoomPresets}
            value={zoomPreset}
            onChange={key => setZoom(key === 'fit' ? 'fit' : 1)}
            layoutId="diff-views-image-zoom"
            ariaLabel={t('components.diffViews.zoom_mode_label')}
            collapse={false}
            wrap="hug"
          />
          <div className="flex items-center gap-1" role="group" aria-label={t('components.diffViews.zoom_label')}>
            <IconButton aria-label={t('components.diffViews.zoom_out')} onClick={() => zoomBy(1 / ZOOM_STEP)}><ZoomOut size={14} aria-hidden="true" /></IconButton>
            <span className="min-w-[3.5em] text-center text-[12px] text-muted" aria-live="polite">{fmtPercent(scale)}</span>
            <IconButton aria-label={t('components.diffViews.zoom_in')} onClick={() => zoomBy(ZOOM_STEP)}><ZoomIn size={14} aria-hidden="true" /></IconButton>
          </div>
        </div>
      </div>
      {!hasOld && <MissingSideNote missing="old" />}
      {!hasNew && <MissingSideNote missing="new" />}
      {loadError}
      <div ref={measureRef} className="min-w-0">
        {ready && effectiveMode === 'side' && (
          <div className={`grid gap-3 ${columns === 2 ? 'grid-cols-2' : 'grid-cols-1'}`}>
            {hasOld && pane('old')}
            {hasNew && pane('new')}
          </div>
        )}
        {ready && both && effectiveMode !== 'side' && oldUrl && newUrl && oldDims && newDims && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              <SideCaption side="old" info={summary.old} dims={oldDims} />
              <SideCaption side="new" info={summary.new} dims={newDims} />
            </div>
            <Stage box={box} scale={scale} label={t('components.diffViews.stage_label', { name: fileName })}>
              {effectiveMode === 'swipe' && (
                <>
                  <Layer url={oldUrl} dims={oldDims} scale={scale} alt={altFor('old')} />
                  <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${swipe}%)` }} data-testid="swipe-new-layer">
                    <Layer url={newUrl} dims={newDims} scale={scale} alt={altFor('new')} />
                  </div>
                  <div className="absolute top-0 bottom-0 w-0.5 -translate-x-1/2 bg-accent pointer-events-none" style={{ left: `${swipe}%` }} aria-hidden="true" />
                </>
              )}
              {effectiveMode === 'onion' && (
                <>
                  <Layer url={oldUrl} dims={oldDims} scale={scale} alt={altFor('old')} />
                  <Layer url={newUrl} dims={newDims} scale={scale} alt={altFor('new')} style={{ opacity: opacity / 100 }} />
                </>
              )}
              {effectiveMode === 'difference' && oldQ.data && newQ.data && (
                <>
                  <Layer url={newUrl} dims={newDims} scale={scale} alt={altFor('new')} style={{ opacity: 0.3, filter: 'grayscale(1)' }} />
                  <DifferenceLayer oldImg={oldQ.data.img} newImg={newQ.data.img} box={box} scale={scale} cacheKey={[oldUrl, newUrl]} />
                </>
              )}
            </Stage>
            {effectiveMode === 'swipe' && (
              // As wide as the stage, so the handle sits under the swipe line.
              <div style={{ width: Math.max(1, box.width * scale), maxWidth: '100%' }} data-testid="swipe-slider">
                <Slider value={swipe} onChange={setSwipe} min={0} max={100} step={1} ticks={false}
                  aria-label={t('components.diffViews.swipe_position')} formatValue={v => fmtPercent(v / 100)} />
              </div>
            )}
            {effectiveMode === 'onion' && (
              <Slider value={opacity} onChange={setOpacity} min={0} max={100} step={1} ticks={false}
                aria-label={t('components.diffViews.onion_opacity')} formatValue={v => fmtPercent(v / 100)} />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
