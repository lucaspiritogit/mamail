import { useEffect, useMemo, useRef } from 'react'
import { buildEmailDocument, EMAIL_FRAME_SANDBOX } from '../lib/emailDocument'
import { safeLinkUrl } from '../lib/links'
import type { SanitizedEmail } from '../lib/sanitize'
import { useOpenLink } from './SafeLink'

interface EmailFrameProps {
  email: SanitizedEmail
  allowRemote: boolean
  onLinkHover: (url: string | null) => void
}

/** The only place where email HTML is rendered. Mount it with a key per message and image choice. */
export function EmailFrame({ email, allowRemote, onLinkHover }: EmailFrameProps) {
  const openLink = useOpenLink()
  const ref = useRef<HTMLIFrameElement>(null)
  const srcDoc = useMemo(() => buildEmailDocument(email, allowRemote), [email, allowRemote])

  useEffect(() => {
    const frame = ref.current!
    const stop = new AbortController()
    let attached: Document | null = null
    let animation = 0

    const attach = (): void => {
      const doc = frame.contentDocument
      if (!doc || doc.URL !== 'about:srcdoc' || doc === attached) return
      attached = doc
      connectLinks(doc, stop.signal, openLink, onLinkHover)
      // Key presses stay inside the frame, so pass on the ones that move through the list or start a mail.
      const passOn = ({ key, ctrlKey, altKey, metaKey }: KeyboardEvent): void => {
        if (!['j', 'k', 'c', 'r', 'a', 'f'].includes(key)) return
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, altKey, metaKey, bubbles: true }))
      }
      doc.addEventListener('keydown', passOn, { signal: stop.signal })
    }
    // The load event waits for every image, so also attach as soon as the document exists.
    const poll = (): void => {
      attach()
      if (!attached) animation = requestAnimationFrame(poll)
    }
    frame.addEventListener('load', attach, { signal: stop.signal })
    poll()
    return () => {
      stop.abort()
      cancelAnimationFrame(animation)
      onLinkHover(null)
    }
  }, [openLink, srcDoc, onLinkHover])

  return (
    <iframe ref={ref} className="email-frame" title="Message content" sandbox={EMAIL_FRAME_SANDBOX} srcDoc={srcDoc} />
  )
}

/** Listeners run in the app, not in the frame, so they work although the frame has no scripts. */
export function connectLinks(
  doc: Document,
  signal: AbortSignal,
  open: (url: string) => void,
  hover: (url: string | null) => void
): void {
  // Nodes belong to the frame's realm, so instanceof checks would fail here.
  const linkAt = (event: Event): Element | null =>
    (event.target as Element | null)?.closest?.('a[href], area[href]') ?? null

  const activate = (event: Event): void => {
    const link = linkAt(event)
    if (!link) return
    event.preventDefault()
    if ((event as MouseEvent).button === 2) return
    const href = link.getAttribute('href') ?? ''
    if (href.startsWith('#')) {
      const name = href.slice(1)
      const target = doc.getElementById(name) ?? doc.getElementsByName(name)[0]
      target?.scrollIntoView()
      return
    }
    const url = safeLinkUrl(href)
    if (url) open(url)
  }
  const show = (event: Event): void => hover(safeLinkUrl(linkAt(event)?.getAttribute('href')))
  const hide = (): void => hover(null)

  doc.addEventListener('click', activate, { signal, capture: true })
  doc.addEventListener('auxclick', activate, { signal, capture: true })
  for (const type of ['dragstart', 'dragover', 'drop']) doc.addEventListener(type, (event) => event.preventDefault(), { signal })
  doc.addEventListener('submit', (event) => event.preventDefault(), { signal, capture: true })
  doc.addEventListener('mouseover', show, { signal })
  doc.addEventListener('mouseleave', hide, { signal })
  doc.addEventListener('focusin', show, { signal })
  doc.addEventListener('focusout', hide, { signal })
}
