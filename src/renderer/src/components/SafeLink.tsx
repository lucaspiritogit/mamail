import type { MouseEvent, ReactNode } from 'react'
import { useApi } from '../api'
import { safeLinkUrl } from '../lib/links'

interface SafeLinkProps {
  url: string
  children: ReactNode
  onHover?: (url: string | null) => void
}

/** A link that always opens in the system browser and never navigates the app window. */
export function SafeLink({ url, children, onHover }: SafeLinkProps) {
  const api = useApi()
  const safe = safeLinkUrl(url)
  if (!safe) return <>{children}</>
  const open = (event: MouseEvent): void => {
    event.preventDefault()
    if (event.button !== 2) void api.openExternal(safe)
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
