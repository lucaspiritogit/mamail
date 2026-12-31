import { useSyncExternalStore } from 'react'

const KEY = 'mamail.always-load-images'
const listeners = new Set<() => void>()

const stored = (): boolean => {
  try {
    return localStorage.getItem(KEY) === 'yes'
  } catch {
    return false
  }
}
let alwaysLoadImages = stored()

function subscribe(listener: () => void): () => void {
  // Changed in another tab of the web client. The key is null when everything was cleared.
  const onStorage = ({ key }: StorageEvent): void => {
    if (key !== KEY && key !== null) return
    alwaysLoadImages = stored()
    listener()
  }
  listeners.add(listener)
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

/** Off unless the user turned it on, on this device. */
export const useAlwaysLoadImages = (): boolean => useSyncExternalStore(subscribe, () => alwaysLoadImages)

export function setAlwaysLoadImages(on: boolean): void {
  alwaysLoadImages = on
  try {
    if (on) localStorage.setItem(KEY, 'yes')
    else localStorage.removeItem(KEY)
  } catch {
    // Browsers that block storage keep it until the page is closed.
  }
  for (const listener of listeners) listener()
}
