import { useRef, useState, type KeyboardEvent } from 'react'
import type { AgentRun } from '@shared/types'
import type { Loaded } from '../../api'
import { Glyph } from '../Marks'
import { ActivityTab } from './ActivityTab'
import { ConnectionsTab } from './ConnectionsTab'
import { RunsTab } from './RunsTab'

const TABS = [['runs', 'Runs'], ['connections', 'Connections'], ['activity', 'Activity']] as const
type Tab = (typeof TABS)[number][0]

interface AgentPageProps {
  runs: Loaded<AgentRun[]>
  now: number
  onMenu: () => void
  /** Undoes one activity entry and says what went wrong, or null. */
  onUndo: (activityId: number) => Promise<string | null>
}

export function AgentPage({ runs, now, onMenu, onUndo }: AgentPageProps) {
  const [tab, setTab] = useState<Tab>('runs')
  const tabs = useRef<HTMLDivElement>(null)

  const onKeyDown = (event: KeyboardEvent): void => {
    const index = TABS.findIndex(([id]) => id === tab)
    const target = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: TABS.length - 1 }[event.key]
    if (target === undefined) return
    event.preventDefault()
    const next = (target + TABS.length) % TABS.length
    setTab(TABS[next]![0])
    ;(tabs.current!.children[next] as HTMLElement).focus()
  }

  return (
    <main className="agent" aria-label="Agent" tabIndex={-1}>
      <header className="agent-header">
        <button type="button" className="icon-button menu-button" aria-label="Show mailboxes" onClick={onMenu}><Glyph>≡</Glyph></button>
        <h1>Agent</h1>
        <div ref={tabs} className="tabs" role="tablist" aria-label="Agent" onKeyDown={onKeyDown}>
          {TABS.map(([id, label]) => (
            <button
              key={id} type="button" role="tab" id={`tab-${id}`} aria-controls="agent-panel" aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>
      <div className={`agent-panel ${tab}`} id="agent-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'runs' && <RunsTab runs={runs} now={now} onShowActivity={() => setTab('activity')} />}
        {tab === 'connections' && <ConnectionsTab now={now} />}
        {tab === 'activity' && <ActivityTab now={now} onUndo={onUndo} />}
      </div>
    </main>
  )
}