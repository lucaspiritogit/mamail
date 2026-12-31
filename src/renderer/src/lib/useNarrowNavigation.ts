import { useEffect, useReducer, useRef, useSyncExternalStore } from 'react'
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
  const [pops, countPop] = useReducer((count: number) => count + 1, 0)

  useEffect(() => {
    const onPopState = (): void => {
      if (!pushed.current) return
      pushed.current = false
      onBack()
      // A draft that could not be saved stays open, and then the next "back" must work as well.
      countPop()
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
  }, [narrow, pane, pops])

  useEffect(() => {
    if (lastPane.current === pane) return
    lastPane.current = pane
    const element = document.querySelector<HTMLElement>(PANE_SELECTOR[pane])
    // The composer has chosen one of its fields already.
    if (narrow && !element?.contains(document.activeElement)) element?.focus({ preventScroll: true })
  }, [narrow, pane])
  return narrow
}
