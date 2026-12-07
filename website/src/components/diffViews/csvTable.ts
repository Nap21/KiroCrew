/**
 * Turns the unified hunks of a CSV/TSV `cells` diff into table rows.
 *
 * The gateway writes the `cells` view as exactly one physical line per CSV
 * record: a newline inside a quoted field is written as the two characters
 * `\n`, a backslash as `\\` (`file_diff/formats.py`). So every hunk line is one
 * whole record, parsed on its own (`parseRecord`), and a hunk never starts
 * inside a quoted field. Unchanged records are shared by both sides; the
 * changed records between two shared ones form a change block whose removed
 * and added records are paired in order, so a modified row shows the cells that
 * differ.
 *
 * A line `### Sheet: <name>` (how the gateway writes each worksheet of a
 * workbook) starts a new table. The sheet a hunk begins in is the gateway's
 * `hunk.sheet` (null: no sheet header precedes it), never inferred from the
 * hunks before it, which may be far away or not loaded.
 */
import type { FileDiffHunk } from '../../api/fileDiffTypes'

/** The worksheet header line the gateway writes; group 1 is the sheet name. */
export const SHEET_HEADER = /^### Sheet: (.*?)\r?$/

type LineKind = 'context' | 'removed' | 'added'

interface PatchLine {
  kind: LineKind
  text: string
}

/** One parsed record of one side of a hunk. */
interface SideRecord {
  cells: string[]
  /** Line number of the record on its side. */
  line: number
  changed: boolean
  /** Set when the record is a worksheet header line. */
  sheet?: string
}

export type TableRow =
  | { type: 'context'; cells: string[]; oldLine: number; newLine: number }
  | { type: 'removed'; cells: string[]; oldLine: number }
  | { type: 'added'; cells: string[]; newLine: number }
  | { type: 'modified'; oldCells: string[]; newCells: string[]; oldLine: number; newLine: number; changed: number[] }
  | { type: 'gap'; header: string; index: number }

export interface DiffTable {
  /** Worksheet name, or null for a plain CSV/TSV. */
  sheet: string | null
  /** How the worksheet header itself changed; `context` when it did not. */
  sheetChange: LineKind
  rows: TableRow[]
  /** Widest row's cell count, so every row renders the same columns. */
  columns: number
}

/** The lines of a hunk without its `@@` header and `\ No newline` markers. */
export function patchLines(patch: string): PatchLine[] {
  const raw = patch.split('\n')
  if (raw.length && raw[raw.length - 1] === '') raw.pop()
  const out: PatchLine[] = []
  raw.forEach((line, i) => {
    if (i === 0 && line.startsWith('@@')) return
    if (line.startsWith('\\')) return
    const mark = line[0]
    if (mark === '-') out.push({ kind: 'removed', text: line.slice(1) })
    else if (mark === '+') out.push({ kind: 'added', text: line.slice(1) })
    else out.push({ kind: 'context', text: line.slice(1) })
  })
  return out
}

/**
 * One CSV record from one line of the `cells` view. Inside a quoted field `""`
 * is a quote, and the gateway's escapes `\n` and `\\` are a newline and a
 * backslash; any other backslash stays as written. A trailing `\r` outside a
 * quote is a CRLF line ending. An unclosed quote keeps what was read.
 */
export function parseRecord(text: string, delimiter: string): string[] {
  const cells: string[] = []
  let cur = ''
  let inQuote = false
  for (let c = 0; c < text.length; c++) {
    const ch = text[c]
    if (inQuote) {
      if (ch === '"') {
        if (text[c + 1] === '"') { cur += '"'; c++ } else inQuote = false
      } else if (ch === '\\' && (text[c + 1] === 'n' || text[c + 1] === '\\')) {
        cur += text[c + 1] === 'n' ? '\n' : '\\'
        c++
      } else cur += ch
    } else if (ch === '"') {
      inQuote = true
    } else if (ch === delimiter) {
      cells.push(cur)
      cur = ''
    } else if (ch === '\r' && c === text.length - 1) {
      // A CRLF file's line ending; not part of the last cell.
    } else cur += ch
  }
  cells.push(cur)
  return cells
}

/** Parses one side's lines, one record per line. `start` is the side's first
 *  line number; `changedKind` is the line kind that marks a change on this side.
 *  `sheets` is true only for a workbook's text, the one input whose `### Sheet:`
 *  lines the gateway writes (it quotes a cell that would read as one); in a CSV
 *  such a line is an ordinary record. */
export function parseSide(lines: PatchLine[], start: number, changedKind: LineKind, delimiter: string, sheets = false): SideRecord[] {
  return lines.map((pl, i) => {
    const line = start + i
    const changed = pl.kind === changedKind
    const sheet = sheets ? SHEET_HEADER.exec(pl.text) : null
    if (sheet) return { cells: [], line, changed, sheet: sheet[1] }
    return { cells: parseRecord(pl.text, delimiter), line, changed }
  })
}

function changedCells(a: string[], b: string[]): number[] {
  const out: number[] = []
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? '') !== (b[i] ?? '') || (i >= a.length) !== (i >= b.length)) out.push(i)
  }
  return out
}

type Item = { sheet: string; change: LineKind } | TableRow

function blockItems(removed: SideRecord[], added: SideRecord[]): Item[] {
  const hasSheet = removed.some(r => r.sheet !== undefined) || added.some(r => r.sheet !== undefined)
  const items: Item[] = []
  if (hasSheet) {
    // A worksheet boundary inside the change: rows on either side of it belong
    // to different tables, so nothing is paired across it.
    for (const r of removed) items.push(r.sheet !== undefined ? { sheet: r.sheet, change: 'removed' } : { type: 'removed', cells: r.cells, oldLine: r.line })
    for (const r of added) items.push(r.sheet !== undefined ? { sheet: r.sheet, change: 'added' } : { type: 'added', cells: r.cells, newLine: r.line })
    return items
  }
  const paired = Math.min(removed.length, added.length)
  for (let i = 0; i < paired; i++) {
    const o = removed[i]
    const n = added[i]
    items.push({ type: 'modified', oldCells: o.cells, newCells: n.cells, oldLine: o.line, newLine: n.line, changed: changedCells(o.cells, n.cells) })
  }
  for (const r of removed.slice(paired)) items.push({ type: 'removed', cells: r.cells, oldLine: r.line })
  for (const r of added.slice(paired)) items.push({ type: 'added', cells: r.cells, newLine: r.line })
  return items
}

/** The rows of one hunk in display order, worksheet boundaries included. */
export function hunkItems(hunk: FileDiffHunk, delimiter: string, sheets = false): Item[] {
  const lines = patchLines(hunk.patch)
  const oldSide = parseSide(lines.filter(l => l.kind !== 'added'), hunk.old_start, 'removed', delimiter, sheets)
  const newSide = parseSide(lines.filter(l => l.kind !== 'removed'), hunk.new_start, 'added', delimiter, sheets)
  const items: Item[] = [{ type: 'gap', header: hunk.header, index: hunk.index }]
  let oi = 0
  let ni = 0
  while (oi < oldSide.length || ni < newSide.length) {
    const removed: SideRecord[] = []
    const added: SideRecord[] = []
    while (oi < oldSide.length && oldSide[oi].changed) removed.push(oldSide[oi++])
    while (ni < newSide.length && newSide[ni].changed) added.push(newSide[ni++])
    if (removed.length || added.length) items.push(...blockItems(removed, added))
    if (oi < oldSide.length && ni < newSide.length) {
      const o = oldSide[oi++]
      const n = newSide[ni++]
      if (n.sheet !== undefined) items.push({ sheet: n.sheet, change: 'context' })
      else items.push({ type: 'context', cells: n.cells, oldLine: o.line, newLine: n.line })
    } else {
      // Only one side has unchanged records left: the two sides disagree on
      // what is shared, so show the rest as plain removals and additions.
      items.push(...blockItems(oldSide.slice(oi), newSide.slice(ni)))
      oi = oldSide.length
      ni = newSide.length
    }
  }
  return items
}

function rowWidth(row: TableRow): number {
  if (row.type === 'gap') return 0
  if (row.type === 'modified') return Math.max(row.oldCells.length, row.newCells.length)
  return row.cells.length
}

/** Builds the tables for a run of hunks (in file order); `sheets` as for `parseSide`. */
export function buildDiffTables(hunks: FileDiffHunk[], delimiter: string, sheets = false): DiffTable[] {
  const tables: DiffTable[] = []
  const startTable = (name: string | null, change: LineKind): DiffTable => {
    const table: DiffTable = { sheet: name, sheetChange: change, rows: [], columns: 0 }
    tables.push(table)
    return table
  }
  let table: DiffTable | null = null
  for (const hunk of hunks) {
    // The sheet this hunk starts in is the gateway's to say: the header that
    // names it may sit far above, outside every loaded hunk.
    const opening = hunk.sheet ?? null
    if (table === null || table.sheet !== opening) table = startTable(opening, 'context')
    for (const item of hunkItems(hunk, delimiter, sheets)) {
      if ('sheet' in item && !('type' in item)) {
        table = startTable(item.sheet, item.change)
        continue
      }
      const row = item as TableRow
      table.rows.push(row)
      table.columns = Math.max(table.columns, rowWidth(row))
    }
  }
  // A hunk that starts a new sheet leaves the gap row alone at the end of the
  // previous table; move it so it heads the table it introduces.
  for (let i = 0; i + 1 < tables.length; i++) {
    const rows = tables[i].rows
    const last = rows[rows.length - 1]
    if (last?.type === 'gap') {
      rows.pop()
      tables[i + 1].rows.unshift(last)
    }
  }
  // A table left with no rows says nothing, unless its sheet itself was added
  // or removed.
  return tables.filter(t => t.rows.some(r => r.type !== 'gap') || t.sheetChange !== 'context')
}

/** The delimiter a file name implies. */
export function delimiterFor(fileName: string): string {
  return /\.tsv$/i.test(fileName) ? '\t' : ','
}

/** Spreadsheet column name for a 0-based index: A, B, ..., Z, AA, AB, ... */
export function columnName(index: number): string {
  let n = index + 1
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}
