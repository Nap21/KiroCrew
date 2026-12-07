import { useTranslation } from 'react-i18next'
import type { FileDiffSide } from '../../api/fileDiffTypes'
import { fmtBytes, fmtNumber } from '../../i18n/format'

export type SideKey = 'old' | 'new'

/** "Before" / "After" with the side's size and, when known, its pixel size
 *  and duration. */
export function SideCaption({ side, info, dims, extra }: {
  side: SideKey
  info: FileDiffSide
  dims?: { width: number; height: number } | null
  extra?: string | null
}) {
  const { t } = useTranslation()
  const parts = [fmtBytes(info.size)]
  if (dims && dims.width > 0 && dims.height > 0) {
    parts.push(t('components.diffViews.dimensions', { width: fmtNumber(dims.width), height: fmtNumber(dims.height) }))
  }
  if (extra) parts.push(extra)
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px] min-w-0" data-testid={`diff-side-caption-${side}`}>
      <span className={`font-semibold ${side === 'old' ? 'text-diff-del-text' : 'text-diff-add-text'}`}>
        {side === 'old' ? t('components.diffViews.before') : t('components.diffViews.after')}
      </span>
      <span className="text-muted truncate">{parts.join(' · ')}</span>
    </div>
  )
}

/** Which sides a media pair can show: a side exists and has a URL. */
export function presentSides(oldUrl: string | null, newUrl: string | null, oldExists: boolean, newExists: boolean) {
  return { hasOld: oldUrl !== null && oldExists, hasNew: newUrl !== null && newExists }
}

/** The note shown when only one side exists. */
export function MissingSideNote({ missing }: { missing: SideKey }) {
  const { t } = useTranslation()
  return (
    <p className="text-[13px] text-muted" role="note" data-testid="diff-missing-side">
      {missing === 'old' ? t('components.diffViews.missing_old') : t('components.diffViews.missing_new')}
    </p>
  )
}
