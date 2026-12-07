import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { FileDiffHunk } from '../../api/fileDiffTypes'
import TableDiffView from './TableDiffView'
import { diffSummary } from './testFixtures'

const HUNK: FileDiffHunk = {
  index: 0,
  old_start: 1,
  old_lines: 3,
  new_start: 1,
  new_lines: 3,
  header: '@@ -1,3 +1,3 @@',
  patch: '@@ -1,3 +1,3 @@\n id,name,city\n-1,"Lee, Ann",Oslo\n+1,"Lee, Ann",Bergen\n 2,Bob,Rome\n',
}

describe('TableDiffView', () => {
  it('renders a modified row pair with only the changed cell highlighted', () => {
    render(<TableDiffView summary={diffSummary('csv')} hunks={[HUNK]} fileName="people.csv" />)
    const pair = screen.getAllByTestId('table-diff-modified')
    expect(pair).toHaveLength(2)
    const [before, after] = pair
    expect(before.getAttribute('data-kind')).toBe('removed')
    expect(after.getAttribute('data-kind')).toBe('added')
    // The quoted cell keeps its comma and is not split.
    expect(within(before).getByText('Lee, Ann')).toBeTruthy()
    const changed = after.querySelectorAll('td[data-changed]')
    expect(changed).toHaveLength(1)
    expect(changed[0].textContent).toContain('Bergen')
    expect(changed[0].className).toContain('bg-diff-add')
    expect(before.querySelector('td[data-changed]')?.className).toContain('bg-diff-del')
  })

  it('shows row numbers from the hunk start and a scrollable labelled region', () => {
    render(<TableDiffView summary={diffSummary('csv')} hunks={[{ ...HUNK, old_start: 40, new_start: 42 }]} fileName="people.csv" />)
    const rows = screen.getAllByTestId('table-diff-row')
    const firstCells = rows[0].querySelectorAll('td')
    expect([firstCells[1].textContent, firstCells[2].textContent]).toEqual(['40', '42'])
    const region = screen.getByRole('region', { name: 'Table changes in people.csv' })
    expect(region.className).toContain('overflow-x-auto')
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(screen.getByText('@@ -1,3 +1,3 @@')).toBeTruthy()
  })

  it('draws only the cells a row has, so one wide row does not widen every other row', () => {
    // One 500-cell row, then 100 one-cell rows: padding every row to the widest
    // would draw 50,500 cells for 600 real ones.
    const wide = Array.from({ length: 500 }, (_, i) => `c${i}`).join(',')
    const lines = ['+' + wide, ...Array.from({ length: 100 }, (_, i) => `+r${i}`)]
    const hunk: FileDiffHunk = {
      index: 0, old_start: 0, old_lines: 0, new_start: 1, new_lines: 101,
      header: '@@ -0,0 +1,101 @@',
      patch: `@@ -0,0 +1,101 @@\n${lines.join('\n')}\n`,
    }
    const { container } = render(<TableDiffView summary={diffSummary('csv')} hunks={[hunk]} fileName="wide.csv" />)
    const cells = container.querySelectorAll('tbody td').length
    // 3 leading cells per row, the real cells, one filler per short row and
    // the hunk header row's one cell.
    expect(cells).toBeLessThanOrEqual(101 * 3 + 600 + 100 + 1)
    const short = screen.getAllByTestId('table-diff-row')[1]
    const filler = short.querySelector('td[data-filler]') as HTMLTableCellElement
    expect(filler.colSpan).toBe(499)
  })

  it('shows the text fallback when the grid is too large for the browser to lay out', () => {
    // One 20,000-field row widens the grid of every row below it.
    const wide = Array.from({ length: 20_000 }, (_, i) => `${i}`).join(',')
    const lines = ['+' + wide, ...Array.from({ length: 20 }, (_, i) => `+r${i}`)]
    const hunk: FileDiffHunk = {
      index: 0, old_start: 0, old_lines: 0, new_start: 1, new_lines: 21,
      header: '@@ -0,0 +1,21 @@',
      patch: `@@ -0,0 +1,21 @@\n${lines.join('\n')}\n`,
    }
    render(
      <TableDiffView summary={diffSummary('csv')} hunks={[hunk]} fileName="wide.csv"
        fallback={<div data-testid="text-fallback" />} />,
    )
    expect(screen.getByTestId('table-diff-too-large')).toBeTruthy()
    expect(screen.getByTestId('text-fallback')).toBeTruthy()
    expect(screen.queryByTestId('table-diff-table')).toBeNull()
  })

  it('lays the table out with separate borders, whose cost does not grow with the whole grid', () => {
    const { container } = render(<TableDiffView summary={diffSummary('csv')} hunks={[HUNK]} fileName="people.csv" />)
    expect(container.querySelector('table')?.className).toContain('border-separate')
  })

  it('keeps a changed cell that one side no longer has, highlighted', () => {
    const hunk: FileDiffHunk = {
      ...HUNK,
      patch: '@@ -1,3 +1,3 @@\n id,name,city\n-1,Ann,Oslo\n+1,Ann\n 2,Bob,Rome\n',
    }
    render(<TableDiffView summary={diffSummary('csv')} hunks={[hunk]} fileName="people.csv" />)
    const [, after] = screen.getAllByTestId('table-diff-modified')
    expect(after.querySelectorAll('td[data-changed]')).toHaveLength(1)
  })

  it('splits worksheets into their own tables', () => {
    const sheetHunk: FileDiffHunk = {
      ...HUNK,
      patch: '@@ -1,4 +1,4 @@\n ### Sheet: Q1\n-a,1\n+a,2\n ### Sheet: Q2\n b,1\n',
    }
    render(<TableDiffView summary={diffSummary('sheet')} hunks={[sheetHunk]} fileName="book.xlsx" />)
    expect(screen.getAllByTestId('table-diff-table')).toHaveLength(2)
    expect(screen.getByText('Sheet: Q1')).toBeTruthy()
    expect(screen.getByText('Sheet: Q2')).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Changes to sheet Q2 in book.xlsx' })).toBeTruthy()
  })

  it('says so when there are no rows', () => {
    render(<TableDiffView summary={diffSummary('csv')} hunks={[]} fileName="x.csv" />)
    expect(screen.getByText('No table rows changed.')).toBeTruthy()
  })

  it('does not say no rows changed while pages are still to come', () => {
    render(<TableDiffView summary={diffSummary('csv')} hunks={[]} fileName="x.csv" complete={false} />)
    expect(screen.queryByText('No table rows changed.')).toBeNull()
  })

  it('draws a cell newline the gateway escaped inside one record', () => {
    const escaped: FileDiffHunk = {
      ...HUNK,
      patch: '@@ -1,1 +1,1 @@\n-1,"a\\nb",x\n+1,"a\\nc",x\n',
    }
    render(<TableDiffView summary={diffSummary('csv')} hunks={[escaped]} fileName="people.csv" />)
    const [, after] = screen.getAllByTestId('table-diff-modified')
    expect(after.querySelector('td[data-changed]')?.textContent).toContain('a\nc')
  })
})
