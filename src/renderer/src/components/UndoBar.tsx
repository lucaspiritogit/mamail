import { useEffect, useState } from 'react'
import type { Draft } from '@shared/types'
import { Glyph, Spinner } from './Marks'

const SHOWN_FOR = 8000

interface UndoBarProps {
  text: string
  onDismiss: () => void
  /** Without it there is only the text. */
  onAction?: (() => void) | undefined
  action?: string
  title?: string | undefined
  /** For news that must not disappear before someone has seen it. */
  sticky?: boolean
}

/** Says what just happened. It waits while someone points at it or has focused it. */
export function UndoBar({ text, onDismiss, onAction, action = 'Undo', title, sticky = false }: UndoBarProps) {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (held || sticky) return
    const timer = setTimeout(onDismiss, SHOWN_FOR)
    return () => clearTimeout(timer)
  }, [held, sticky, onDismiss])
  return (
    <div
      className="undo-bar"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <span>{text}</span>
      {onAction && <button type="button" className="undo-button" title={title} onClick={onAction}>{action}</button>}
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={onDismiss}><Glyph>×</Glyph></button>
    </div>
  )
}

const USUAL_DELAY = 10_000
const LONGEST_DELAY = 60_000

/** When the mail leaves by the clock of this device, which may differ from the clock of a Mamail server. */
export const localDeadline = (sendAt: number, now: number): number =>
  sendAt > now && sendAt - now <= LONGEST_DELAY ? sendAt : now + USUAL_DELAY

/** Counts down until a mail leaves. */
export function SendingBar({ draft, onUndo }: { draft: Draft; onUndo: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  const [deadline] = useState(() => localDeadline(draft.sendAt ?? now, now))
  const isQueued = draft.status === 'queued'
  useEffect(() => {
    if (!isQueued) return
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [isQueued])
  const seconds = Math.ceil((deadline - now) / 1000)
  const canUndo = isQueued && seconds > 0
  return (
    <div className="undo-bar">
      {canUndo ? (
        <>
          {/* Read out once, and not every second. */}
          <span className="countdown" aria-hidden="true">Sending in {seconds} s</span>
          <span className="visually-hidden">Sending in a few seconds.</span>
          <button type="button" className="undo-button" title="Do not send (z)" onClick={onUndo}>Undo</button>
        </>
      ) : (
        <span className="sending-now"><Spinner />Sending…</span>
      )}
    </div>
  )
}
