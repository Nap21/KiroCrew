/**
 * Table view of a CSV/TSV or worksheet diff: the hunks of the CSV text drawn as
 * table rows. Removed and added rows are tinted; a modified row shows the row
 * before and the row after, with the cells that changed marked. Row numbers are
 * the line numbers of each side. Each worksheet is its own table, and a wide
 * table scrolls sideways inside its own box.
 */
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { TableDiffViewProps } from './types'
import { Badge } from '../ui'
import { buildDiffTables, columnName, delimiterFor, type DiffTable, type TableRow } from './csvTable'

const CELL = 'px-2 py-1 border-b border-r border-border/60 align-top whitespace-pre-wrap break-words max-w-[32rem] min-w-[3rem]'
const NUM = 'px-2 py-1 border-b border-r border-border/60 text-right text-muted font-mono tabular-nums select-none whitespace-nowrap'

function Marker({ kind }: { kind: 'removed' | 'added' | 'context' }) {
  const { t } = useTranslation()
  if (kind === 'context') return <td className={`${NUM} w-6`} aria-hidden="true" />
  return (
    <td className={`${NUM} w-6 ${kind === 'removed' ? 'text-diff-del-text' : 'text-diff-add-text'}`}>
      <span aria-hidden="true">{kind === 'removed' ? '-' : '+'}</span>
      <span className="sr-only">{kind === 'removed' ? t('components.diffViews.row_removed') : t('components.diffViews.row_added')}</span>
    </td>
  )
}

function DataRow({ kind, cells, columns, oldLine, newLine, changed, testId }: {
  kind: 'removed' | 'added' | 'context'
  cells: string[]
  columns: number
  oldLine?: number
  newLine?: number
  changed?: Set<number>
  testId: string
}) {
  const { t } = useTranslation()
  const tint = kind === 'removed' ? 'bg-diff-del/40' : kind === 'added' ? 'bg-diff-add/40' : ''
  const strong = kind === 'removed' ? 'bg-diff-del text-diff-del-text font-semibold' : 'bg-diff-add text-diff-add-text font-semibold'
  // The row's own cells, plus a changed cell the other side of the pair has.
  let drawn = Math.min(columns, cells.length)
  for (const i of changed ?? []) if (i < columns && i >= drawn) drawn = i + 1
  return (
    <tr className={tint} data-testid={testId} data-kind={kind}>
      <Marker kind={kind} />
      <td className={NUM}>{oldLine ?? ''}</td>
      <td className={NUM}>{newLine ?? ''}</td>
      {Array.from({ length: drawn }, (_, i) => {
        const isChanged = changed?.has(i) ?? false
        return (
          <td key={i} className={`${CELL} ${isChanged ? strong : 'text-text'}`} data-changed={isChanged || undefined}>
            {cells[i] ?? ''}
            {isChanged && <span className="sr-only"> {t('components.diffViews.cell_changed')}</span>}
          </td>
        )
      })}
      {/* One cell for the columns this row lacks, so the cells drawn grow with
          the file, never with the widest row times the row count. */}
      {drawn < columns && <td colSpan={columns - drawn} className="border-b border-border/60" data-filler="" aria-hidden="true" />}
    </tr>
  )
}

function rowsFor(row: TableRow, columns: number, key: string, totalCols: number) {
  switch (row.type) {
    case 'gap':
      return [
        <tr key={key} data-testid="table-diff-gap">
          <td colSpan={totalCols} className="px-2 py-1 border-b border-border/60 bg-diff-hunk text-diff-hunk-text font-mono text-[12px] whitespace-nowrap">{row.header}</td>
        </tr>,
      ]
    case 'context':
      return [<DataRow key={key} kind="context" cells={row.cells} columns={columns} oldLine={row.oldLine} newLine={row.newLine} testId="table-diff-row" />]
    case 'removed':
      return [<DataRow key={key} kind="removed" cells={row.cells} columns={columns} oldLine={row.oldLine} testId="table-diff-row" />]
    case 'added':
      return [<DataRow key={key} kind="added" cells={row.cells} columns={columns} newLine={row.newLine} testId="table-diff-row" />]
    case 'modified': {
      const changed = new Set(row.changed)
      return [
        <DataRow key={`${key}-o`} kind="removed" cells={row.oldCells} columns={columns} oldLine={row.oldLine} changed={changed} testId="table-diff-modified" />,
        <DataRow key={`${key}-n`} kind="added" cells={row.newCells} columns={columns} newLine={row.newLine} changed={changed} testId="table-diff-modified" />,
      ]
    }
  }
}

function SheetHeading({ table }: { table: DiffTable }) {
  const { t } = useTranslation()
  if (table.sheet === null) return null
  return (
    <div className="flex items-center gap-2 text-[13px]" data-testid="table-diff-sheet">
      <h4 className="font-semibold text-text">{t('components.diffViews.sheet_heading', { sheet: table.sheet })}</h4>
      {table.sheetChange === 'added' && <Badge variant="ok">{t('components.diffViews.sheet_added')}</Badge>}
      {table.sheetChange === 'removed' && <Badge variant="err">{t('components.diffViews.sheet_removed')}</Badge>}
    </div>
  )
}

function OneTable({ table, fileName, index }: { table: DiffTable; fileName: string; index: number }) {
  const { t } = useTranslation()
  const columns = Math.max(1, table.columns)
  const totalCols = columns + 3
  const label = table.sheet === null
    ? t('components.diffViews.table_label', { name: fileName })
    : t('components.diffViews.sheet_table_label', { name: fileName, sheet: table.sheet })
  return (
    <section className="flex min-w-0 flex-col gap-1" data-testid="table-diff-table">
      <SheetHeading table={table} />
      <div
        className="max-w-full overflow-x-auto rounded-md border border-border bg-bg-elevated focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        role="region"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a wide table holds nothing focusable, so the scroller needs its own tab stop for keyboard scrolling.
        tabIndex={0}
        aria-label={label}
      >
        {/* Separate borders: each cell already draws its own bottom and right
            edge, and a collapsed-border layout costs rows times columns. */}
        <table className="border-separate border-spacing-0 text-[13px] font-mono">
          <thead className="bg-chrome">
            <tr>
              <th scope="col" className={NUM}><span className="sr-only">{t('components.diffViews.col_change')}</span></th>
              <th scope="col" className={NUM}>{t('components.diffViews.col_old_line')}</th>
              <th scope="col" className={NUM}>{t('components.diffViews.col_new_line')}</th>
              {Array.from({ length: columns }, (_, i) => (
                <th key={i} scope="col" className={`${NUM} text-center font-semibold`}>{columnName(i)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.flatMap((row, i) => rowsFor(row, columns, `${index}-${i}`, totalCols))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/** Grid cells (rows x columns) the loaded tables may span before the view
 *  shows the text diff instead: a browser lays out a table in time that grows
 *  with its whole grid, however few cells each row draws. */
export const TABLE_MAX_GRID_CELLS = 250_000

function gridCells(tables: DiffTable[]): number {
  let cells = 0
  for (const table of tables) {
    const rows = table.rows.reduce((n, row) => n + (row.type === 'modified' ? 2 : 1), 1)
    cells += rows * (Math.max(1, table.columns) + 3)
  }
  return cells
}

export default function TableDiffView({ summary, hunks, fileName, complete = true, fallback }: TableDiffViewProps) {
  const { t } = useTranslation()
  const sheets = summary.kind === 'sheet'
  const tables = useMemo(() => buildDiffTables(hunks, delimiterFor(fileName), sheets), [hunks, fileName, sheets])
  if (gridCells(tables) > TABLE_MAX_GRID_CELLS) {
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="table-diff-too-large">
        <p className="text-[13px] text-muted" role="note">{t('components.diffViews.table_too_large')}</p>
        {fallback}
      </div>
    )
  }
  if (tables.length === 0) {
    // Pages are still to come: the paging frame around this view says so.
    if (!complete) return null
    return <p className="text-[13px] text-muted" role="note">{t('components.diffViews.no_rows')}</p>
  }
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="table-diff-view">
      {tables.map((table, i) => <OneTable key={i} table={table} fileName={fileName} index={i} />)}
    </div>
  )
}
