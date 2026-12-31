import type { KeyboardEvent, Ref } from 'react'
import { Glyph } from './Marks'

interface SearchFieldProps {
  value: string
  onChange: (value: string) => void
  /** Moves the focus to the results. */
  onLeave: () => void
  inputRef: Ref<HTMLInputElement>
}

export function SearchField({ value, onChange, onLeave, inputRef }: SearchFieldProps) {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onChange('')
      onLeave()
    } else if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault()
      onLeave()
    }
  }
  return (
    <div className="search" role="search">
      <Glyph>/</Glyph>
      <input
        ref={inputRef} type="text" inputMode="search" enterKeyHint="search" aria-label="Search mail" placeholder="Search mail"
        aria-keyshortcuts="/ Control+K" autoComplete="off" spellCheck={false} maxLength={200}
        value={value} onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown}
      />
      {value ? (
        <button type="button" className="icon-button" aria-label="Clear search" onClick={() => { onChange(''); onLeave() }}>
          <Glyph>×</Glyph>
        </button>
      ) : (
        <span className="search-keys" aria-hidden="true">Ctrl K</span>
      )}
    </div>
  )
}