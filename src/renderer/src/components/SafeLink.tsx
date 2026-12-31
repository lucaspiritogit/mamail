import { createContext, use, useCallback, type MouseEvent, type ReactNode } from 'react'
import { useApi } from '../api'
import { safeLinkUrl } from '../lib/links'
import { isMailto } from '../lib/mailto'

/** Starts a mail from a mailto: link. Without it, the system's mail program gets the link. */
export const MailtoContext = createContext<((url: string) => void) | null>(null)

/** Web links open in the system browser, and mail links in the composer. */
export function useOpenLink(): (url: string) => void {
  const api = useApi()
  const write = use(MailtoContext)
  return useCallback((url) => (write && isMailto(url) ? write(url) : void api.openExternal(url)), [api, write])
}

interface SafeLinkProps {
  url: string
  children: ReactNode
  onHover?: (url: string | null) => void
}

/** A link that never navigates the app window. */
export function SafeLink({ url, children, onHover }: SafeLinkProps) {
  const openLink = useOpenLink()
  const safe = safeLinkUrl(url)
  if (!safe) return <>{children}</>
  const open = (event: MouseEvent): void => {
    event.preventDefault()
    if (event.button !== 2) openLink(safe)
  }
  return (
    <a
      href={safe}
      rel="noopener noreferrer"
      title={onHover ? undefined : safe}
      draggable={false}
      onClick={open}
      onAuxClick={open}
      onMouseEnter={() => onHover?.(safe)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(safe)}
      onBlur={() => onHover?.(null)}
    >
      {children}
    </a>
  )
}
