import { forwardRef, useId, useState } from 'react'
import type { FileDiffBase } from '../../api/fileDiffTypes'
import { i18nT } from '../../i18n/t'
import { Btn } from '../ui'
import SimpleSelect from '../SimpleSelect'

/** A revision the picker sends as `ref:<rev>`: one token, never an option. The
 *  gateway validates it again; this only keeps an obvious typo off the wire. */
export function validRev(rev: string): boolean {
  return /^[^\s-][^\s]*$/.test(rev) && rev.length <= 256
}

type Choice = 'head' | 'index' | 'snapshot' | 'ref'

const CHOICE_LABEL_KEYS: Readonly<Record<Choice, string>> = {
  head: 'components.largeDiff.base_head',
  index: 'components.largeDiff.base_index',
  snapshot: 'components.largeDiff.base_snapshot',
  ref: 'components.largeDiff.base_ref',
}

function choiceOf(base: FileDiffBase): Choice {
  return base.startsWith('ref:') ? 'ref' : base as Choice
}

/**
 * "Compare with": the last commit, the staged copy, the copy before this chat's
 * edit (only when the view belongs to a chat), or a commit the reader names.
 * The select is the focus target of a notice's "Choose another base".
 */
const DiffBasePicker = forwardRef<HTMLElement, {
  base: FileDiffBase
  /** The chat that recorded the snapshot; without one there is no snapshot base. */
  slot?: string | null
  onChange: (base: FileDiffBase) => void
}>(function DiffBasePicker({ base, slot, onChange }, ref) {
  const id = useId()
  const [choice, setChoice] = useState<Choice>(choiceOf(base))
  const [rev, setRev] = useState(base.startsWith('ref:') ? base.slice(4) : '')
  const submitRev = () => { const r = rev.trim(); if (validRev(r)) onChange(`ref:${r}`) }
  const choices: Choice[] = slot ? ['head', 'index', 'snapshot', 'ref'] : ['head', 'index', 'ref']
  const labels = choices.map(c => i18nT(CHOICE_LABEL_KEYS[c]))
  return (
    <div className="flex items-center gap-1.5 min-w-0" data-testid="large-diff-base-picker">
      <label htmlFor={id} className="text-[12px] text-muted shrink-0">{i18nT('components.largeDiff.base_label')}</label>
      <SimpleSelect
        id={id}
        ref={ref}
        options={choices}
        optionLabels={labels}
        value={choice}
        aria-label={i18nT('components.largeDiff.base_label')}
        className="max-w-[14rem]"
        onChange={value => {
          const next = value as Choice
          setChoice(next)
          if (next !== 'ref') onChange(next)
        }}
      />
      {choice === 'ref' && (
        <form className="flex items-center gap-1.5 min-w-0" onSubmit={e => { e.preventDefault(); submitRev() }}>
          <input
            value={rev}
            onChange={e => setRev(e.target.value)}
            aria-label={i18nT('components.largeDiff.ref_label')}
            placeholder={i18nT('components.largeDiff.ref_placeholder')}
            data-testid="large-diff-ref"
            className="h-[26px] w-[10rem] min-w-0 rounded-md border border-border bg-bg text-text text-[12px] px-2 placeholder:text-muted"
          />
          <Btn type="submit" className="h-[26px] text-[12px]" disabled={!validRev(rev.trim())}>{i18nT('components.largeDiff.ref_apply')}</Btn>
        </form>
      )}
    </div>
  )
})

export default DiffBasePicker
