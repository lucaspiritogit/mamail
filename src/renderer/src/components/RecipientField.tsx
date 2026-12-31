import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import type { EmailAddress } from '@shared/types'
import { useApi } from '../api'
import { completeEntry, displayName, entryAt, isAddress, queryFor } from '../lib/recipients'
import { settle } from '../lib/result'

export const SUGGEST_AFTER = 150

interface RecipientFieldProps {
  label: string
  value: string
  onChange: (value: string) => void
  readOnly: boolean
  inputRef?: Ref<HTMLInputElement>
  /** Shown at the end of the row. */
  children?: ReactNode
}

/** A line of addresses. Suggestions complete only the entry at the caret, and never without being asked. */
export function RecipientField({ label, value, onChange, readOnly, inputRef, children }: RecipientFieldProps) {
  const api = useApi()
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [people, setPeople] = useState<EmailAddress[]>([])
  const [active, setActive] = useState(-1)
  /** Changes with every key press, so that only the answer to the newest text is shown. */
  const request = useRef(0)
  /** The request that the people on screen answer. */
  const answered = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const caretAfter = useRef<number | null>(null)

  const close = (): void => {
    request.current++
    clearTimeout(timer.current)
    setPeople([])
    setActive(-1)
  }
  useEffect(
    () => () => {
      request.current++
      clearTimeout(timer.current)
    },
    []
  )
  useEffect(() => {
    if (caretAfter.current === null) return
    input.current?.setSelectionRange(caretAfter.current, caretAfter.current)
    caretAfter.current = null
  }, [value])

  const lookUp = (text: string, caret: number): void => {
    const current = ++request.current
    clearTimeout(timer.current)
    const query = queryFor(entryAt(text, caret))
    if (!query) return close()
    timer.current = setTimeout(() => {
      void settle(api.suggestRecipients(query)).then((result) => {
        if (current !== request.current) return
        answered.current = current
        // Without suggestions the field still works, so a failure is not worth a message.
        setPeople(result.ok ? result.value.filter((person) => isAddress(person.address)) : [])
        setActive(-1)
      })
    }, SUGGEST_AFTER)
  }

  const choose = (person: EmailAddress): void => {
    const next = completeEntry(value, entryAt(value, input.current?.selectionStart ?? value.length), person)
    caretAfter.current = next.caret
    onChange(next.value)
    close()
    input.current?.focus()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    const { key } = event
    if (key === 'Enter') {
      event.preventDefault()
      const query = queryFor(entryAt(value, input.current?.selectionStart ?? value.length))
      // A complete address is what the user means, even if a similar one is known. And people who were
      // found for fewer letters may not fit any more.
      const canGuess = query !== null && !isAddress(query) && answered.current === request.current
      const person = people[active] ?? (canGuess ? people[0] : undefined)
      if (person) choose(person)
      else close()
    } else if (people.length === 0) {
      return
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      // One more place than people: none chosen.
      const places = people.length + 1
      setActive(((active + 1 + (key === 'ArrowDown' ? 1 : places - 1)) % places) - 1)
    } else if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (key === 'Tab' && people[active]) {
      event.preventDefault()
      choose(people[active])
    } else if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End') close()
  }

  const isOpen = people.length > 0 && !readOnly
  return (
    <div className="compose-row">
      <label htmlFor={id}>{label}</label>
      <input
        ref={(element) => {
          input.current = element
          if (typeof inputRef === 'function') inputRef(element)
          else if (inputRef) inputRef.current = element
        }}
        id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
        role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={isOpen}
        aria-controls={isOpen ? `${id}-list` : undefined}
        aria-activedescendant={isOpen && active >= 0 ? `${id}-${active}` : undefined}
        value={value} readOnly={readOnly}
        onChange={(event) => {
          onChange(event.target.value)
          lookUp(event.target.value, event.target.selectionStart ?? event.target.value.length)
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
      />
      {children}
      {isOpen && (
        <ul className="suggestions" id={`${id}-list`} role="listbox" aria-label={`Suggestions for ${label}`}>
          {people.map((person, index) => (
            <li
              key={`${index} ${person.address}`} id={`${id}-${index}`} role="option" aria-selected={index === active}
              // Keeps the focus in the field, which would otherwise close the list before the click.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(person)}
            >
              {displayName(person) && <span className="suggestion-name">{displayName(person)}</span>}
              <span className="suggestion-address">{person.address}</span>
            </li>
          ))}
        </ul>
      )}
      <span className="visually-hidden" role="status">
        {isOpen ? `${people.length} ${people.length === 1 ? 'suggestion' : 'suggestions'}` : ''}
      </span>
    </div>
  )
}
