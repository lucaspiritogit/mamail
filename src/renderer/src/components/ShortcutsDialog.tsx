import { SHORTCUTS } from '../lib/shortcuts'
import { Dialog } from './Dialog'

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose}>
      <p className="muted">
        Actions apply to the selected messages, or to the open one when none are selected. Click with Ctrl or Shift to
        select several.
      </p>
      <dl className="shortcuts">
        {SHORTCUTS.map(([keys, meaning]) => (
          <div key={meaning}>
            <dt>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
      <div className="dialog-actions">
        <button type="button" className="button primary" data-autofocus onClick={onClose}>Close</button>
      </div>
    </Dialog>
  )
}