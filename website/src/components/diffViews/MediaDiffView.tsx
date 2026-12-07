/**
 * Compare view for the `media` diff of an image, SVG, PDF, video or audio
 * file. The two URLs serve the raw sides; a side that does not exist (an added
 * or deleted file) is left out and named. Images load their compare modes in a
 * separate chunk; PDFs use the browser's own PDF renderer, the way the Files
 * view's `PdfViewer` does.
 */
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MediaDiffViewProps } from './types'
import { Btn, ContentSkeleton } from '../ui'
import ErrorNotice from '../ErrorNotice'
import { DiffRecoveryContext } from '../largeDiff/diffRecovery'
import { downloadFileToDisk } from '../../utils/fileReadUrl'
import { fmtDuration, type FormatUnit } from '../../i18n/format'
import { MissingSideNote, SideCaption, presentSides, type SideKey } from './SideCaption'

const ImageDiffView = lazy(() => import('./ImageDiffView'))

type MediaMeta = { width: number; height: number; duration: number }

/** A media duration in seconds as h/min/s parts. */
export function fmtMediaDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const parts: Array<[number, FormatUnit]> = h > 0 ? [[h, 'hour'], [m, 'minute'], [s, 'second']] : m > 0 ? [[m, 'minute'], [s, 'second']] : [[s, 'second']]
  return fmtDuration(parts, { unitDisplay: 'narrow' })
}

function useVersionLabel(fileName: string) {
  const { t } = useTranslation()
  return (side: SideKey) => side === 'old'
    ? t('components.diffViews.old_version_of', { name: fileName })
    : t('components.diffViews.new_version_of', { name: fileName })
}

/**
 * The load state of a pair of media elements. A side fails when its element
 * reports an error (the blob read answered 404 `diff_expired` after the cache
 * entry was evicted, or the browser cannot decode the bytes). The failure is
 * held per URL, so a recovered summary that names a new `diff_id` clears it by
 * itself. `retry` runs the view's `diff_expired` recovery (refetch the summary,
 * which recomputes the entry) and then remounts the elements so they request
 * their bytes again; `attempt` is the remount key.
 */
function useMediaLoad(oldUrl: string | null, newUrl: string | null) {
  const recovery = useContext(DiffRecoveryContext)
  const [failed, setFailed] = useState<Partial<Record<SideKey, string>>>({})
  const [attempt, setAttempt] = useState(0)
  const urls: Record<SideKey, string | null> = { old: oldUrl, new: newUrl }
  const isFailed = (['old', 'new'] as const).some(side => failed[side] !== undefined && failed[side] === urls[side])
  const fail = (side: SideKey, url: string) => () => setFailed(f => ({ ...f, [side]: url }))
  const retry = async () => {
    try {
      if (recovery) await recovery.recover()
    } finally {
      setFailed({})
      setAttempt(a => a + 1)
    }
  }
  return { isFailed, fail, retry: () => { void retry() }, attempt }
}

/** A side that did not load leaves no comparison: the view's main read failed. */
function MediaLoadFailure({ path, canDownload, onRetry }: { path?: string; canDownload: boolean; onRetry: () => void }) {
  const { t } = useTranslation()
  const [downloadError, setDownloadError] = useState<string | null>(null)
  return (
    <div className="flex flex-col gap-2" data-testid="media-diff-failed">
      {/* No hand-off: the composer and the file panel beside this view may hold unsaved drafts. */}
      <ErrorNotice
        message={t('components.diffViews.media_failed')}
        impact="blocking"
        testId="media-diff-failed-notice"
        actions={(
          <>
            <Btn onClick={onRetry} data-testid="media-diff-retry">{t('components.largeDiff.retry')}</Btn>
            {canDownload && path && (
              <Btn onClick={() => { setDownloadError(null); void downloadFileToDisk(path, setDownloadError) }} data-testid="media-diff-download">
                {t('components.largeDiff.download')}
              </Btn>
            )}
          </>
        )}
      />
      {downloadError && <ErrorNotice variant="inline" message={downloadError} testId="media-diff-download-error" />}
    </div>
  )
}

/**
 * A frame's load event fires for an error answer too, so the frame reads what
 * it loaded: the gateway answers every refusal (`diff_expired` included) as
 * JSON, never a PDF. A document the browser's PDF viewer owns may be
 * unreadable from here; that one loaded.
 */
function frameLoadedError(frame: HTMLIFrameElement): boolean {
  try {
    return frame.contentDocument?.contentType === 'application/json'
  } catch {
    return false
  }
}

/** One PDF side. Its load and error listeners go on through the element: they
 *  are no user interaction, so they do not belong in JSX handler props. */
function PdfFrame({ url, title, onFail }: { url: string; title: string; onFail: () => void }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const failRef = useRef(onFail)
  failRef.current = onFail
  useEffect(() => {
    const frame = ref.current
    if (!frame) return
    const onLoad = () => { if (frameLoadedError(frame)) failRef.current() }
    const onError = () => failRef.current()
    frame.addEventListener('load', onLoad)
    frame.addEventListener('error', onError)
    return () => {
      frame.removeEventListener('load', onLoad)
      frame.removeEventListener('error', onError)
    }
  }, [])
  return <iframe ref={ref} src={url} title={title} className="h-[70vh] w-full rounded-md border border-border bg-bg-elevated" />
}

function PdfPair({ summary, oldUrl, newUrl, fileName, path }: MediaDiffViewProps) {
  const { t } = useTranslation()
  const label = useVersionLabel(fileName)
  const load = useMediaLoad(oldUrl, newUrl)
  const { hasOld, hasNew } = presentSides(oldUrl, newUrl, summary.old.exists, summary.new.exists)
  if (load.isFailed) return <MediaLoadFailure path={path} canDownload={summary.new.exists} onRetry={load.retry} />
  const pane = (side: SideKey, url: string) => (
    <div className="flex min-w-0 flex-col gap-1" data-testid={`pdf-pane-${side}`}>
      <div className="flex items-center gap-2">
        <SideCaption side={side} info={summary[side]} />
        <Btn className="ml-auto" onClick={() => window.open(url, '_blank', 'noopener')}>{t('components.diffViews.open_in_new_tab')}</Btn>
      </div>
      <PdfFrame key={`${side}-${load.attempt}`} url={url} title={label(side)} onFail={load.fail(side, url)} />
    </div>
  )
  return (
    <div className="flex flex-col gap-2">
      {!hasOld && <MissingSideNote missing="old" />}
      {!hasNew && <MissingSideNote missing="new" />}
      <div className={`grid gap-3 ${hasOld && hasNew ? 'md:grid-cols-2' : 'grid-cols-1'}`}>
        {hasOld && oldUrl && pane('old', oldUrl)}
        {hasNew && newUrl && pane('new', newUrl)}
      </div>
    </div>
  )
}

function PlayerPair({ summary, oldUrl, newUrl, fileName, path }: MediaDiffViewProps) {
  const label = useVersionLabel(fileName)
  const [meta, setMeta] = useState<Partial<Record<SideKey, MediaMeta>>>({})
  const load = useMediaLoad(oldUrl, newUrl)
  const { hasOld, hasNew } = presentSides(oldUrl, newUrl, summary.old.exists, summary.new.exists)
  const isVideo = summary.kind === 'video'
  if (load.isFailed) return <MediaLoadFailure path={path} canDownload={summary.new.exists} onRetry={load.retry} />
  const onMeta = (side: SideKey) => (e: React.SyntheticEvent<HTMLMediaElement>) => {
    const el = e.currentTarget
    const video = el as HTMLVideoElement
    setMeta(m => ({ ...m, [side]: { width: video.videoWidth ?? 0, height: video.videoHeight ?? 0, duration: el.duration } }))
  }
  const pane = (side: SideKey, url: string) => {
    const m = meta[side]
    return (
      <div className="flex min-w-0 flex-col gap-1" data-testid={`player-pane-${side}`}>
        <SideCaption side={side} info={summary[side]} dims={isVideo && m ? m : null} extra={m ? fmtMediaDuration(m.duration) : null} />
        {isVideo
          // eslint-disable-next-line jsx-a11y/media-has-caption -- the user's own files carry no caption track
          ? <video key={`${side}-${load.attempt}`} src={url} controls preload="metadata" aria-label={label(side)} onLoadedMetadata={onMeta(side)} onError={load.fail(side, url)} className="max-h-[60vh] w-full rounded-md border border-border bg-bg-elevated" />
          // eslint-disable-next-line jsx-a11y/media-has-caption -- the user's own files carry no caption track
          : <audio key={`${side}-${load.attempt}`} src={url} controls preload="metadata" aria-label={label(side)} onLoadedMetadata={onMeta(side)} onError={load.fail(side, url)} className="w-full" />}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      {!hasOld && <MissingSideNote missing="old" />}
      {!hasNew && <MissingSideNote missing="new" />}
      <div className={`grid gap-3 ${hasOld && hasNew ? 'md:grid-cols-2' : 'grid-cols-1'}`}>
        {hasOld && oldUrl && pane('old', oldUrl)}
        {hasNew && newUrl && pane('new', newUrl)}
      </div>
    </div>
  )
}

export default function MediaDiffView(props: MediaDiffViewProps) {
  const { t } = useTranslation()
  const { kind } = props.summary
  if (kind === 'image' || kind === 'svg') {
    return (
      <Suspense fallback={<ContentSkeleton rows={3} />}>
        <ImageDiffView {...props} />
      </Suspense>
    )
  }
  if (kind === 'pdf') return <PdfPair {...props} />
  if (kind === 'video' || kind === 'audio') return <PlayerPair {...props} />
  return <p className="text-[13px] text-muted" role="note">{t('components.diffViews.unsupported')}</p>
}
