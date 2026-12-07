/**
 * `components/largeDiff/PagedFileDiff`: the gateway-computed, paged diff view.
 *
 * The client (`api/fileDiff`) is a recorded stand-in answering from `state`,
 * and the Pierre surfaces print the patch text they are handed, so each case
 * reads what the view asked for and what it drew. The W5 views are stand-ins
 * of their module ids. Each case removes the setup's IntersectionObserver
 * stub (which reports every element visible as soon as it is observed), so
 * every hunk mounts and paging goes through the Load more button; the one case
 * about scrolling keeps the stub.
 */
// Every wait below that ends on a view behind `lazyRetry`'s dynamic import of
// `diffViews/MediaDiffView` or `diffViews/TableDiffView` (after the summary
// query settles) waits for that chunk, which a cold, loaded worker can take
// more than the 1000ms default to load.
const LAZY_VIEW_TIMEOUT_MS = 5000
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '../api/apiError'
import type { FileDiffHunk, FileDiffHunksPage, FileDiffReason, FileDiffSummary } from '../api/fileDiffTypes'
import type { FileDiffHunksQuery } from '../components/largeDiff/HunkPages'

const state = vi.hoisted(() => ({
  summaries: [] as Array<{ params: Record<string, unknown> }>,
  summary: null as unknown as (params: Record<string, unknown>) => FileDiffSummary,
  hunkCalls: [] as Array<[string, number, number]>,
  hunks: [] as FileDiffHunk[],
  lineCalls: [] as Array<[string, string, number, number]>,
  linesFail: false,
  /** Most lines one lines read answers with (the gateway's byte budget). */
  linesCap: Number.POSITIVE_INFINITY,
  /** Rejections the next hunks / lines reads answer with, in order. */
  hunkFailures: [] as Error[],
  lineFailures: [] as Error[],
  /** While set, hunk reads wait on it before they answer. */
  hunksGate: null as Promise<void> | null,
  branding: { remoteEditor: '', remoteEditorHost: '' },
  local: false,
  downloads: [] as string[],
}))

vi.mock('../api/fileDiff', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pollFileDiffSummary: (params: Record<string, unknown>) => {
    state.summaries.push({ params })
    return Promise.resolve(state.summary(params))
  },
  fetchFileDiffHunks: async (diffId: string, start: number, count: number): Promise<FileDiffHunksPage> => {
    state.hunkCalls.push([diffId, start, count])
    if (state.hunksGate) await state.hunksGate
    const failure = state.hunkFailures.shift()
    if (failure) throw failure
    return { hunks: state.hunks.slice(start, start + count), total: state.hunks.length }
  },
  fetchFileDiffLines: (diffId: string, side: string, start: number, count: number) => {
    state.lineCalls.push([diffId, side, start, count])
    const failure = state.lineFailures.shift()
    if (failure) return Promise.reject(failure)
    if (state.linesFail) return Promise.reject(new Error('boom'))
    // The gateway's response budget: a page may hold fewer lines than asked.
    const served = Math.min(count, state.linesCap)
    return Promise.resolve({ start, lines: Array.from({ length: served }, (_, i) => `ctx${start + i}`), total_lines: 10_000 })
  },
}))

vi.mock('../pierre', () => ({
  PierrePatch: ({ patch }: { patch: string }) => <pre data-testid="patch">{patch}</pre>,
  PierreFilePair: (p: { oldFile: { contents: string } | null; newFile: { contents: string } | null; autoLineByLine?: boolean }) => (
    <div data-testid="pair" data-auto={String(!!p.autoLineByLine)}>{p.oldFile?.contents}|{p.newFile?.contents}</div>
  ),
}))

vi.mock('../components/diffViews/MediaDiffView', () => ({
  default: (p: { oldUrl: string | null; newUrl: string | null }) => <div data-testid="media-view" data-old={p.oldUrl ?? ''} data-new={p.newUrl ?? ''} />,
}))
vi.mock('../components/diffViews/TableDiffView', () => ({
  default: (p: { hunks: unknown[]; complete?: boolean }) => <div data-testid="table-view" data-hunks={p.hunks.length} data-complete={String(p.complete ?? true)} />,
}))

vi.mock('../hooks/useBranding', () => ({ useBranding: () => state.branding }))
vi.mock('../lib/electron', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canPickFolderNatively: () => Promise.resolve(state.local),
}))
vi.mock('../utils/fileReadUrl', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  downloadFileToDisk: (path: string) => { state.downloads.push(path); return Promise.resolve() },
}))

const { default: PagedFileDiff } = await import('../components/largeDiff/PagedFileDiff')
const { default: HunkList } = await import('../components/largeDiff/HunkList')

function hunk(i: number, newStart: number, lines = 1): FileDiffHunk {
  return {
    index: i, old_start: newStart, old_lines: lines, new_start: newStart, new_lines: lines,
    header: `@@ -${newStart},${lines} +${newStart},${lines} @@`, patch: `@@ -${newStart},${lines} +${newStart},${lines} @@\n-old${i}\n+new${i}\n`,
  }
}

function make(over: Partial<FileDiffSummary> = {}): FileDiffSummary {
  return {
    diff_id: 'd1', status: 'modified', kind: 'text', view: 'text', views: ['text'], redacted: false,
    old: { exists: true, size: 10, lines: 500, sha256: 'a' }, new: { exists: true, size: 10, lines: 500, sha256: 'b' },
    stats: { additions: 1234, deletions: 5, hunks: 2 },
    ...over,
  }
}

/** The gateway's answer for a `diff_id` whose cache entry is gone. */
function expired(): ApiError {
  return new ApiError(404, 'This diff is no longer available', JSON.stringify({ error: 'This diff is no longer available', code: 'diff_expired' }))
}

const basePicker = () => screen.getByRole('combobox', { name: 'Compare with' })

function mount(props: Partial<React.ComponentProps<typeof PagedFileDiff>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PagedFileDiff path="/repo/big.ts" {...props} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  state.summaries.length = 0
  state.hunkCalls.length = 0
  state.lineCalls.length = 0
  state.linesFail = false
  state.linesCap = Number.POSITIVE_INFINITY
  state.hunkFailures = []
  state.lineFailures = []
  state.hunksGate = null
  state.hunks = [hunk(0, 10), hunk(1, 100)]
  state.summary = () => make()
  state.branding = { remoteEditor: '', remoteEditorHost: '' }
  state.local = false
  state.downloads.length = 0
  vi.stubGlobal('IntersectionObserver', undefined)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('PagedFileDiff', () => {
  it('draws each hunk with its header and the summary stats', async () => {
    mount()
    const hunks = await screen.findAllByTestId('large-diff-hunk')
    expect(hunks).toHaveLength(2)
    expect(within(hunks[0]).getByTestId('patch').textContent).toContain('+new0')
    expect(screen.getByTestId('large-diff-stats').textContent).toContain('+1,234')
    expect(state.summaries[0].params).toMatchObject({ path: '/repo/big.ts', base: 'head' })
  })

  it('fetches the next page of hunks only when asked', async () => {
    state.hunks = Array.from({ length: 150 }, (_, i) => hunk(i, 10 + i * 10))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('large-diff-hunk')).toHaveLength(100))
    expect(state.hunkCalls).toEqual([['d1', 0, 100]])
    fireEvent.click(screen.getByTestId('large-diff-load-more'))
    await waitFor(() => expect(screen.getAllByTestId('large-diff-hunk')).toHaveLength(150))
    expect(state.hunkCalls[1]).toEqual(['d1', 100, 100])
    expect(screen.queryByTestId('large-diff-load-more')).not.toBeInTheDocument()
  })

  it('expands the unchanged lines between two hunks through the lines API', async () => {
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    const gaps = screen.getAllByTestId('large-diff-gap')
    // Lines 1-9 before the first hunk, 11-99 between, 101-500 after.
    expect(gaps).toHaveLength(3)
    fireEvent.click(within(gaps[1]).getByRole('button', { name: 'Show 20 more lines' }))
    await waitFor(() => expect(within(gaps[1]).getByTestId('patch').textContent).toContain(' ctx11\n'))
    expect(state.lineCalls).toEqual([['d1', 'new', 11, 20]])
    expect(within(gaps[1]).getByTestId('patch').textContent).toContain('@@ -11,20 +11,20 @@')
    fireEvent.click(within(gaps[1]).getByRole('button', { name: 'Show all hidden lines' }))
    await waitFor(() => expect(state.lineCalls[1]).toEqual(['d1', 'new', 31, 69]))
    await waitFor(() => expect(within(gaps[1]).queryByRole('button', { name: 'Show 20 more lines' })).not.toBeInTheDocument())
  })

  it('advances a gap by the lines the gateway returned, not by the lines it asked for', async () => {
    state.linesCap = 30
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    const gap = () => screen.getAllByTestId('large-diff-gap')[1]
    // Lines 11-99: 89 hidden lines, one press asks for all of them.
    fireEvent.click(within(gap()).getByRole('button', { name: 'Show all hidden lines' }))
    await waitFor(() => expect(within(gap()).getByTestId('patch').textContent).toContain(' ctx40\n'))
    expect(state.lineCalls).toEqual([['d1', 'new', 11, 89]])
    // The budget cut the page at 30 lines, so 59 are still hidden and the next press starts after the last one shown.
    fireEvent.click(within(gap()).getByRole('button', { name: 'Show all hidden lines' }))
    await waitFor(() => expect(state.lineCalls[1]).toEqual(['d1', 'new', 41, 59]))
    const pageText = () => within(gap()).getAllByTestId('patch').map(p => p.textContent ?? '')
    await waitFor(() => expect(pageText()).toHaveLength(2))
    // Each page is its own surface at its own lines, so no patch string grows with the pages.
    expect(pageText()[0]).toContain('@@ -11,30 +11,30 @@')
    expect(pageText()[1]).toContain('@@ -41,30 +41,30 @@')
    expect(pageText()[1]).toContain(' ctx70\n')
    expect(pageText()[1]).not.toContain(' ctx40\n')
    fireEvent.click(within(gap()).getByRole('button', { name: 'Show all hidden lines' }))
    await waitFor(() => expect(state.lineCalls[2]).toEqual(['d1', 'new', 71, 29]))
    await waitFor(() => expect(within(gap()).queryByRole('button', { name: 'Show 20 more lines' })).not.toBeInTheDocument())
    expect(pageText()).toHaveLength(3)
    expect(pageText()[2]).toContain('@@ -71,29 +71,29 @@')
    expect(pageText()[2]).toContain(' ctx99\n')
  })

  it('starts a gap of another comparison with nothing expanded', async () => {
    // Two cached comparisons of one file whose first hunk ends at a different line:
    // the middle gap is 11-99 in d1 and 21-99 in d2.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const hunksOf = (list: FileDiffHunk[]) => ({ hunks: list, hasNextPage: false, isPending: false, error: null }) as unknown as FileDiffHunksQuery
    const view = (diffId: string, list: FileDiffHunk[]) => (
      <QueryClientProvider client={qc}>
        <HunkList summary={make({ diff_id: diffId })} hunks={hunksOf(list)} fileName="big.ts" path="/repo/big.ts" options={{}} editor={null} />
      </QueryClientProvider>
    )
    const { rerender } = render(view('d1', [hunk(0, 10), hunk(1, 100)]))
    const gap = () => screen.getAllByTestId('large-diff-gap')[1]
    fireEvent.click(within(gap()).getByRole('button', { name: 'Show 20 more lines' }))
    await waitFor(() => expect(within(gap()).getByTestId('patch').textContent).toContain('@@ -11,20 +11,20 @@'))
    rerender(view('d2', [hunk(0, 10, 11), hunk(1, 100)]))
    expect(within(gap()).queryByTestId('patch')).not.toBeInTheDocument()
    fireEvent.click(within(gap()).getByRole('button', { name: 'Show 20 more lines' }))
    await waitFor(() => expect(within(gap()).getByTestId('patch').textContent).toContain(' ctx21\n'))
    expect(within(gap()).getByTestId('patch').textContent).toContain('@@ -21,20 +21,20 @@')
    // The new comparison read its own gap from its own first line, never d1's offsets.
    expect(state.lineCalls).toEqual([['d1', 'new', 11, 20], ['d2', 'new', 21, 20]])
  })

  it('reads a fresh summary when the tab is re-opened for a newer recorded edit', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (change: string) => (
      <QueryClientProvider client={qc}>
        <PagedFileDiff path="/repo/big.ts" slot="chat-1" initialBase="snapshot" change={change} />
      </QueryClientProvider>
    )
    const { rerender } = render(view('edit-1'))
    await screen.findAllByTestId('large-diff-hunk')
    expect(state.summaries).toHaveLength(1)
    // The same mounted body, as the side panel keeps it: only the edit's identity changed.
    rerender(view('edit-2'))
    await waitFor(() => expect(state.summaries).toHaveLength(2))
    expect(state.summaries[1].params).toMatchObject({ base: 'snapshot', slot: 'chat-1', change: 'edit-2' })
  })

  it('says a failed lines read as itself, with a retry', async () => {
    state.linesFail = true
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    fireEvent.click(within(screen.getAllByTestId('large-diff-gap')[0]).getByRole('button', { name: 'Show 20 more lines' }))
    expect(await screen.findByTestId('large-diff-lines-error')).toBeInTheDocument()
  })

  it('keeps the in-panel pair when the gateway sent both texts', async () => {
    state.summary = () => make({ small: { original: 'a\n', current: 'b\n' } })
    mount()
    const pair = await screen.findByTestId('pair')
    expect(pair.textContent).toBe('a\n|b\n')
    expect(pair.dataset.auto).toBe('true')
    expect(state.hunkCalls).toEqual([])
  })

  it('mounts the media view with the blob URL of each side', async () => {
    state.summary = () => make({ kind: 'image', view: 'media', views: ['media'], old: { exists: false, size: 0, sha256: '' } })
    mount({ path: '/repo/a.png' })
    const view = await screen.findByTestId('media-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    expect(view.dataset.old).toBe('')
    expect(view.dataset.new).toBe('/api/file-diff/blob?diff_id=d1&side=new')
    // Line counts mean nothing for a picture: no "+0 -0" in the header.
    expect(screen.queryByTestId('large-diff-stats')).toBeNull()
  })

  it('asks no blob for an empty side, so the other side renders on its own', async () => {
    // A committed empty logo.png replaced with a real image: the empty side
    // exists but has no bytes to decode.
    state.summary = () => make({ kind: 'image', view: 'media', views: ['media'], old: { exists: true, size: 0, sha256: 'e' } })
    mount({ path: '/repo/logo.png' })
    const view = await screen.findByTestId('media-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    expect(view.dataset.old).toBe('')
    expect(view.dataset.new).toBe('/api/file-diff/blob?diff_id=d1&side=new')
  })

  it('mounts the table view for the cells of a csv and offers the other views', async () => {
    state.summary = p => make({ kind: 'csv', view: (p.view as 'text' | null) ?? 'cells', views: ['cells', 'text'] })
    mount({ path: '/repo/a.csv' })
    const view = await screen.findByTestId('table-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    await waitFor(() => expect(view.dataset.hunks).toBe('2'))
    fireEvent.click(within(screen.getByTestId('large-diff-views')).getByRole('radio', { name: 'Text' }))
    await waitFor(() => expect(screen.getAllByTestId('large-diff-hunk')).toHaveLength(2))
    expect(state.summaries[state.summaries.length - 1].params).toMatchObject({ view: 'text' })
  })

  it('pages the table view like the hunk list, and says the rows are not all in yet', async () => {
    state.hunks = Array.from({ length: 150 }, (_, i) => hunk(i, 10 + i * 10))
    state.summary = () => make({ kind: 'csv', view: 'cells', views: ['cells', 'text'] })
    mount({ path: '/repo/a.csv' })
    const view = await screen.findByTestId('table-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    await waitFor(() => expect(view.dataset.hunks).toBe('100'))
    expect(view.dataset.complete).toBe('false')
    fireEvent.click(screen.getByTestId('large-diff-load-more'))
    await waitFor(() => expect(screen.getByTestId('table-view').dataset.hunks).toBe('150'))
    expect(screen.getByTestId('table-view').dataset.complete).toBe('true')
    expect(state.hunkCalls[1]).toEqual(['d1', 100, 100])
  })

  it('reads the next table page by itself when its sentinel is in view', async () => {
    // The setup's stub reports the page sentinel visible as soon as it is observed.
    vi.unstubAllGlobals()
    state.hunks = Array.from({ length: 150 }, (_, i) => hunk(i, 10 + i * 10))
    state.summary = () => make({ kind: 'csv', view: 'cells', views: ['cells', 'text'] })
    mount({ path: '/repo/a.csv' })
    const view = await screen.findByTestId('table-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    await waitFor(() => expect(view.dataset.hunks).toBe('150'))
    expect(state.hunkCalls).toEqual([['d1', 0, 100], ['d1', 100, 100]])
    expect(screen.queryByTestId('large-diff-load-more')).not.toBeInTheDocument()
  })

  it('says a failed table page as itself with a retry, never as no changed rows', async () => {
    state.hunkFailures = [new Error('boom')]
    state.summary = () => make({ kind: 'csv', view: 'cells', views: ['cells', 'text'] })
    mount({ path: '/repo/a.csv' })
    const notice = await screen.findByTestId('large-diff-hunks-error')
    expect(screen.queryByTestId('table-view')).not.toBeInTheDocument()
    fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }))
    const view = await screen.findByTestId('table-view', undefined, { timeout: LAZY_VIEW_TIMEOUT_MS })
    await waitFor(() => expect(view.dataset.hunks).toBe('2'))
  })

  it('shows a loading state while the first page of hunks is read', async () => {
    let open = () => {}
    state.hunksGate = new Promise<void>(resolve => { open = resolve })
    mount()
    expect(await screen.findByTestId('large-diff-hunks-loading')).toHaveTextContent('Loading changes…')
    open()
    expect(await screen.findAllByTestId('large-diff-hunk')).toHaveLength(2)
    expect(screen.queryByTestId('large-diff-hunks-loading')).not.toBeInTheDocument()
  })

  it('recomputes an expired diff and reads its hunks again, even under the same diff_id', async () => {
    state.hunkFailures = [expired()]
    mount()
    expect(await screen.findAllByTestId('large-diff-hunk')).toHaveLength(2)
    expect(state.summaries).toHaveLength(2)
    expect(state.hunkCalls).toEqual([['d1', 0, 100], ['d1', 0, 100]])
  })

  it('recovers an expired diff from the retry once the automatic attempt is spent', async () => {
    state.hunkFailures = [expired(), expired()]
    mount()
    // The second read starts only after the automatic recovery reset the pages,
    // so the notice found after it is the one that read left.
    await waitFor(() => expect(state.hunkCalls).toHaveLength(2))
    const notice = await screen.findByTestId('large-diff-hunks-error')
    expect(state.summaries).toHaveLength(2)
    fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }))
    expect(await screen.findAllByTestId('large-diff-hunk')).toHaveLength(2)
    expect(state.summaries).toHaveLength(3)
  })

  it('recomputes an expired diff when a context read finds it gone', async () => {
    state.lineFailures = [expired()]
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    fireEvent.click(within(screen.getAllByTestId('large-diff-gap')[1]).getByRole('button', { name: 'Show 20 more lines' }))
    await waitFor(() => expect(within(screen.getAllByTestId('large-diff-gap')[1]).getByTestId('patch').textContent).toContain(' ctx11\n'))
    expect(state.summaries).toHaveLength(2)
    expect(state.lineCalls).toEqual([['d1', 'new', 11, 20], ['d1', 'new', 11, 20]])
    expect(screen.queryByTestId('large-diff-lines-error')).not.toBeInTheDocument()
  })

  it('says a cut line as itself, with the file download', async () => {
    state.hunks = [{ ...hunk(0, 10), line_cut: true, line_bytes: 600 * 1024 * 1024 }, hunk(1, 100)]
    mount()
    const [first, second] = await screen.findAllByTestId('large-diff-hunk')
    const note = within(first).getByTestId('large-diff-line-cut')
    expect(note).toHaveTextContent('so only its start is shown.')
    expect(within(second).queryByTestId('large-diff-line-cut')).not.toBeInTheDocument()
    fireEvent.click(within(note).getByTestId('large-diff-line-cut-download'))
    expect(state.downloads).toEqual(['/repo/big.ts'])
  })

  it('says a clean file has no changes', async () => {
    state.summary = () => make({ status: 'clean' })
    mount()
    expect(await screen.findByTestId('large-diff-clean')).toBeInTheDocument()
  })

  const ACTIONS: Array<[FileDiffReason, string]> = [
    ['timeout', 'large-diff-retry'],
    ['unreadable', 'large-diff-retry'],
    ['unsafe_repo_driver', 'large-diff-download'],
    ['too_large', 'large-diff-download'],
    ['unsupported', 'large-diff-download'],
    ['not_git', 'large-diff-choose-base'],
    ['base_missing', 'large-diff-choose-base'],
    ['snapshot_expired', 'large-diff-choose-base'],
  ]
  it.each(ACTIONS)('says %s as itself with its action', async (reason, action) => {
    state.summary = () => make({ status: 'error', reason, reason_detail: 'gateway detail' })
    mount()
    const notice = await screen.findByTestId('large-diff-reason')
    expect(notice.dataset.reason).toBe(reason)
    // The main read failed, so there is no diff: blocking, whatever the action.
    expect(within(notice).getByTestId('large-diff-reason-notice')).toHaveAttribute('role', 'alert')
    expect(notice.textContent).not.toContain('The diff could not be computed.')
    expect(notice.textContent).toContain('gateway detail')
    fireEvent.click(within(notice).getByTestId(action))
    if (action === 'large-diff-retry') await waitFor(() => expect(state.summaries.length).toBe(2))
    if (action === 'large-diff-download') expect(state.downloads).toEqual(['/repo/big.ts'])
    if (action === 'large-diff-choose-base') expect(document.activeElement).toBe(basePicker())
  })

  it('offers the snapshot base only with a chat, and asks for it', async () => {
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    fireEvent.click(basePicker())
    expect(await screen.findByRole('option', { name: 'Last commit (HEAD)' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: "Before this chat's edit" })).not.toBeInTheDocument()
    cleanup()
    mount({ slot: 'chat-1', initialBase: 'snapshot' })
    await screen.findAllByTestId('large-diff-hunk')
    expect(state.summaries[state.summaries.length - 1].params).toMatchObject({ base: 'snapshot', slot: 'chat-1' })
    expect(basePicker()).toHaveTextContent("Before this chat's edit")
  })

  it('compares with a named commit and refuses an option-shaped one', async () => {
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    fireEvent.click(basePicker())
    fireEvent.click(await screen.findByRole('option', { name: 'A commit…' }))
    const input = screen.getByTestId('large-diff-ref')
    fireEvent.change(input, { target: { value: '--output=/x' } })
    expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled()
    fireEvent.change(input, { target: { value: 'main~2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
    await waitFor(() => expect(state.summaries[state.summaries.length - 1].params).toMatchObject({ base: 'ref:main~2' }))
  })

  it('opens the current file at each hunk in the remote editor', async () => {
    state.branding = { remoteEditor: 'kiro', remoteEditorHost: 'dev-box' }
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    expect(screen.getByTestId('large-diff-open-editor').getAttribute('href')).toBe('kiro://vscode-remote/ssh-remote+dev-box/repo/big.ts:10')
    const lines = screen.getAllByTestId('large-diff-open-line')
    expect(lines.map(a => a.getAttribute('href'))).toEqual([
      'kiro://vscode-remote/ssh-remote+dev-box/repo/big.ts:10',
      'kiro://vscode-remote/ssh-remote+dev-box/repo/big.ts:100',
    ])
    expect(lines[1].getAttribute('aria-label')).toBe('Open line 100 in Kiro IDE')
  })

  it('opens locally in Kiro IDE when the gateway runs on this machine and no remote editor is set', async () => {
    state.local = true
    mount()
    await waitFor(() => expect(screen.getByTestId('large-diff-open-editor').getAttribute('href')).toBe('kiro://file/repo/big.ts:10'))
  })

  it('shows no editor action when no link can be built, or the file is deleted', async () => {
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    expect(screen.queryByTestId('large-diff-open-editor')).not.toBeInTheDocument()
    expect(screen.queryByTestId('large-diff-open-line')).not.toBeInTheDocument()
    cleanup()
    state.branding = { remoteEditor: 'vscode', remoteEditorHost: 'dev-box' }
    state.summary = () => make({ new: { exists: false, size: 0, sha256: '' } })
    mount()
    await screen.findAllByTestId('large-diff-hunk')
    expect(screen.queryByTestId('large-diff-open-editor')).not.toBeInTheDocument()
    expect(screen.queryByTestId('large-diff-open-line')).not.toBeInTheDocument()
  })
})
