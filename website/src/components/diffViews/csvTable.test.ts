import { describe, expect, it } from 'vitest'
import type { FileDiffHunk } from '../../api/fileDiffTypes'
import { buildDiffTables, columnName, delimiterFor, parseRecord, parseSide, patchLines } from './csvTable'

function hunk(index: number, oldStart: number, newStart: number, body: string[], sheet: string | null = null): FileDiffHunk {
  const oldLines = body.filter(l => !l.startsWith('+')).length
  const newLines = body.filter(l => !l.startsWith('-')).length
  const header = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`
  return { index, old_start: oldStart, old_lines: oldLines, new_start: newStart, new_lines: newLines, header, patch: [header, ...body].join('\n') + '\n', sheet }
}

describe('patchLines', () => {
  it('drops the header and the no-newline marker', () => {
    const lines = patchLines('@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n')
    expect(lines).toEqual([{ kind: 'removed', text: 'a' }, { kind: 'added', text: 'b' }])
  })
})

describe('parseSide', () => {
  it('parses one record per line: quoted commas, escaped quotes and the gateway newline escape', () => {
    const recs = parseSide(
      [
        { kind: 'context', text: 'id,"name, full","note"' },
        { kind: 'removed', text: String.raw`1,"Ann ""A"" Lee","line one\nline two"` },
        { kind: 'context', text: '2,Bob,x\r' },
      ],
      10, 'removed', ',',
    )
    expect(recs.map(r => r.cells)).toEqual([
      ['id', 'name, full', 'note'],
      ['1', 'Ann "A" Lee', 'line one\nline two'],
      ['2', 'Bob', 'x'],
    ])
    expect(recs.map(r => r.line)).toEqual([10, 11, 12])
    expect(recs.map(r => r.changed)).toEqual([false, true, false])
  })
})

describe('parseRecord', () => {
  it('unescapes \\n and \\\\ only inside a quoted field, and keeps any other backslash', () => {
    expect(parseRecord(String.raw`a\n,"C:\\new\nline","x\ty"`, ',')).toEqual([String.raw`a\n`, 'C:\\new\nline', String.raw`x\ty`])
  })

  it('reads a record whose quoted field held newlines as one record, never split', () => {
    // The old side of a change deep inside a multi-line field: the hunk's line is
    // the whole record, so the changed value stays in its own column.
    const tables = buildDiffTables([hunk(0, 7, 7, [' 3,ok,1', String.raw`-4,"a\nb\nc\nd\nold",2`, String.raw`+4,"a\nb\nc\nd\nnew",2`])], ',')
    const mod = tables[0].rows[2]
    if (mod.type !== 'modified') throw new Error('expected modified')
    expect(mod.oldCells).toEqual(['4', 'a\nb\nc\nd\nold', '2'])
    expect(mod.changed).toEqual([1])
  })
})

describe('buildDiffTables', () => {
  it('pairs a removed and an added row and marks only the changed cells', () => {
    const tables = buildDiffTables([hunk(0, 4, 4, [' a,b,c', '-1,2,3', '+1,9,3', '+4,5,6'])], ',')
    expect(tables).toHaveLength(1)
    const rows = tables[0].rows
    expect(rows.map(r => r.type)).toEqual(['gap', 'context', 'modified', 'added'])
    const mod = rows[2]
    if (mod.type !== 'modified') throw new Error('expected modified')
    expect(mod.changed).toEqual([1])
    expect([mod.oldLine, mod.newLine]).toEqual([5, 5])
    const added = rows[3]
    expect(added.type === 'added' && added.newLine).toBe(6)
    expect(tables[0].columns).toBe(3)
  })

  it('pairs a multi-line quoted record whose second line changed', () => {
    const tables = buildDiffTables([hunk(0, 1, 1, [String.raw`-k,"x\nold"`, String.raw`+k,"x\nnew"`, ' z,1'])], ',')
    const types = tables[0].rows.map(r => r.type)
    expect(types).toEqual(['gap', 'modified', 'context'])
    const mod = tables[0].rows[1]
    if (mod.type !== 'modified') throw new Error('expected modified')
    expect(mod.oldCells).toEqual(['k', 'x\nold'])
    expect(mod.newCells).toEqual(['k', 'x\nnew'])
    expect(mod.changed).toEqual([1])
  })

  it('starts a new table at each worksheet header and takes each hunk\'s sheet from the gateway', () => {
    const tables = buildDiffTables([
      hunk(0, 1, 1, [' ### Sheet: Alpha', '-a,1', '+a,2']),
      hunk(1, 20, 20, [' b,1', '-c,1', '+### Sheet: Beta', '+d,1'], 'Alpha'),
      hunk(2, 40, 41, ['-e,1', '+e,3'], 'Beta'),
    ], ',', true)
    expect(tables.map(t => [t.sheet, t.sheetChange])).toEqual([
      ['Alpha', 'context'],
      ['Beta', 'added'],
    ])
    // The second hunk's rows before the new sheet stay in Alpha.
    expect(tables[0].rows.map(r => r.type)).toEqual(['gap', 'modified', 'gap', 'context', 'removed'])
    expect(tables[1].rows.map(r => r.type)).toEqual(['added', 'gap', 'modified'])
  })

  it('reads a CSV record that starts like a worksheet header as a record', () => {
    const tables = buildDiffTables([hunk(0, 5, 5, ['-### Sheet: old,1', '+### Sheet: new,2'])], ',')
    expect(tables.map(t => t.sheet)).toEqual([null])
    const mod = tables[0].rows.find(r => r.type === 'modified')
    expect(mod?.type === 'modified' && [mod.oldCells, mod.newCells]).toEqual([
      ['### Sheet: old', '1'],
      ['### Sheet: new', '2'],
    ])
  })

  it('puts a later hunk in its own sheet when the header that names it is in no loaded hunk', () => {
    const tables = buildDiffTables([
      hunk(0, 2, 2, ['-a,1', '+a,2'], 'Alpha'),
      hunk(1, 900, 900, ['-z,1', '+z,2'], 'Beta'),
    ], ',')
    expect(tables.map(t => [t.sheet, t.sheetChange])).toEqual([['Alpha', 'context'], ['Beta', 'context']])
    expect(tables[1].rows.map(r => r.type)).toEqual(['gap', 'modified'])
  })

  it('keeps consecutive hunks of one sheet in one table', () => {
    const tables = buildDiffTables([
      hunk(0, 2, 2, ['-a,1', '+a,2'], 'Alpha'),
      hunk(1, 90, 90, ['-z,1', '+z,2'], 'Alpha'),
    ], ',')
    expect(tables).toHaveLength(1)
    expect(tables[0].rows.map(r => r.type)).toEqual(['gap', 'modified', 'gap', 'modified'])
  })

  it('uses tabs for a .tsv name and names columns like a spreadsheet', () => {
    expect(delimiterFor('data.TSV')).toBe('\t')
    expect(delimiterFor('data.csv')).toBe(',')
    expect([0, 25, 26, 27, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA'])
  })
})
