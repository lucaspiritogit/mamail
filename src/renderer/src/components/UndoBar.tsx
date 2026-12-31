import { useEffect, useState } from 'react'
import { Glyph } from './Marks'

const SHOWN_FOR = 8000

interface UndoBarProps {
  text: string
  onUndo: () => void
  onDismiss: () => void
}

/** Says what just happened. It waits while someone points at it or has focused it. */
export function UndoBar({ text, onUndo, onDismiss }: UndoBarProps) {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (held) return
    const timer = setTimeout(onDismiss, SHOWN_FOR)
    return () => clearTimeout(timer)
  }, [held, onDismiss])
  return (
    <div
      className="undo-bar"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <span>{text}</span>
      <button type="button" className="undo-button" title="Undo (z)" onClick={onUndo}>Undo</button>
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={onDismiss}><Glyph>×</Glyph></button>
    </div>
  )
}