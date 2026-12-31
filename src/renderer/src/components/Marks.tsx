const CLIP = 'M20 11l-8.500 8.500a5 5 0 0 1-7-7L13 4a3.300 3.300 0 0 1 4.700 4.700l-8.500 8.500a1.700 1.700 0 0 1-2.400-2.400L14 7.500'

/** A paper clip. The font has no sign for it; every other small mark in the app is a character. */
export function ClipIcon() {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={CLIP} /></svg>
}

/** A character used as a small mark, hidden from screen readers. */
export function Glyph({ children, className = '' }: { children: string; className?: string }) {
  return <span className={`glyph ${className}`} aria-hidden="true">{children}</span>
}

/** Turning block characters. The text next to it, or a hidden one, says what is going on. */
export function Spinner({ className = '' }: { className?: string }) {
  return <span className={`spinner ${className}`} aria-hidden="true" />
}

const ENVELOPE = String.raw`
.---------------.
|\             /|
| '\.       ./' |
|    '\. ./'    |
|      '-'      |
'---------------'`.slice(1)

export function EnvelopeArt() {
  return <pre className="ascii" aria-hidden="true">{ENVELOPE}</pre>
}
