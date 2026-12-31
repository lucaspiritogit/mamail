/** Below this width there is room for one pane at a time. Must match the media query in styles.css. */
export const NARROW_QUERY = '(max-width: 899px)'

export type Pane = 'folders' | 'list' | 'message' | 'agent'

export interface PaneState {
  /** The sidebar was opened with the menu button. */
  menuOpen: boolean
  area: 'mail' | 'agent'
  hasMessage: boolean
}

/** The one pane that is shown when the window is narrow. Wide windows ignore it. */
export function visiblePane({ menuOpen, area, hasMessage }: PaneState): Pane {
  if (menuOpen) return 'folders'
  if (area === 'agent') return 'agent'
  return hasMessage ? 'message' : 'list'
}
