import { useEffect, useRef, useSyncExternalStore } from 'react'
import { NARROW_QUERY, type Pane } from './panes'

const query = (): MediaQueryList | null => (typeof matchMedia === 'function' ? matchMedia(NARROW_QUERY) : null)
const subscribe = (listener: () => void): (() => void) => {
  const media = query()
  media?.addEventListener('change', listener)
  return () => media?.removeEventListener('change', listener)
}
const isNarrow = (): boolean => query()?.matches ?? false

const PANE_SELECTOR: Record<Pane, string> = {
  folders: '.sidebar', list: '.list-scroll, .list-pane', message: '.reading', agent: '.agent'
}

/**
 * On phones the panes behave like pages: the browser's back button returns to the list, and the focus
 * follows to the pane that appears. Does nothing while the window is wide.
 */
export function useNarrowNavigation(pane: Pane, onBack: () => void): boolean {
  const narrow = useSyncExternalStore(subscribe, isNarrow)
  const pushed = useRef(false)
  const lastPane = useRef(pane)

  useEffect(() => {
    const onPopState = (): void => {
      if (!pushed.current) return
      pushed.current = false
      onBack()
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [onBack])

  useEffect(() => {
    const isDeep = narrow && pane !== 'list'
    if (isDeep && !pushed.current) {
      pushed.current = true
      history.pushState(null, '')
    } else if (!isDeep && pushed.current) {
      pushed.current = false
      history.back()
    }
  }, [narrow, pane])

  useEffect(() => {
    if (lastPane.current === pane) return
    lastPane.current = pane
    if (narrow) document.querySelector<HTMLElement>(PANE_SELECTOR[pane])?.focus({ preventScroll: true })
  }, [narrow, pane])
  return narrow
}
