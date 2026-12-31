import { setAlwaysLoadImages, useAlwaysLoadImages } from '../lib/preferences'
import { Dialog } from './Dialog'

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const alwaysLoadImages = useAlwaysLoadImages()
  return (
    <Dialog title="Settings" onClose={onClose}>
      <label className="choice">
        <input
          type="checkbox" data-autofocus checked={alwaysLoadImages}
          onChange={(event) => setAlwaysLoadImages(event.target.checked)}
        />
        <span>
          <strong>Always load images in mail</strong>
          Senders can then see that you opened their mail, when, and roughly where you are. Images in spam stay blocked.
          This applies to this device only.
        </span>
      </label>
      <div className="dialog-actions">
        <button type="button" className="button primary" onClick={onClose}>Close</button>
      </div>
    </Dialog>
  )
}
