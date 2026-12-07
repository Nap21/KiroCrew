import type { ReactNode } from 'react'
import type { FileDiffHunk, FileDiffSummary } from '../../api/fileDiffTypes'

/** Props of a media compare view (image, svg, pdf, video, audio). The two URLs
 *  serve the raw sides (`/api/file-diff/blob?diff_id=..&side=old|new`); a side
 *  that does not exist has a null URL. */
export interface MediaDiffViewProps {
  summary: FileDiffSummary
  oldUrl: string | null
  newUrl: string | null
  fileName: string
  /** Absolute path of the file, for the download a failed side offers. */
  path?: string
}

/** Props of the table view for `csv` and `sheet` (`cells`) diffs: the hunks of
 *  the CSV text, rendered as table rows with the changed cells marked. */
export interface TableDiffViewProps {
  summary: FileDiffSummary
  hunks: FileDiffHunk[]
  fileName: string
  /** Every hunk of the diff is in `hunks` (no page left to read), so an empty
   *  table means no row changed. Defaults to true. */
  complete?: boolean
  /** Drawn instead of the tables when they are too large to lay out. */
  fallback?: ReactNode
}
