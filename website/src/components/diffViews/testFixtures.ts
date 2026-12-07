import type { FileDiffKind, FileDiffSummary } from '../../api/fileDiffTypes'

/** A media or table diff summary for the view tests. */
export function diffSummary(kind: FileDiffKind, opts: { oldExists?: boolean; newExists?: boolean } = {}): FileDiffSummary {
  const isMedia = ['image', 'svg', 'pdf', 'video', 'audio'].includes(kind)
  return {
    diff_id: 'd1',
    status: 'modified',
    kind,
    view: isMedia ? 'media' : 'cells',
    views: isMedia ? ['media'] : ['cells', 'text'],
    redacted: false,
    old: { exists: opts.oldExists ?? true, size: 2048, sha256: 'a'.repeat(64) },
    new: { exists: opts.newExists ?? true, size: 4096, sha256: 'b'.repeat(64) },
    stats: { additions: 1, deletions: 1, hunks: 1 },
  }
}
