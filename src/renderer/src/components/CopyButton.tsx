import { useEffect, useRef, useState } from 'react'

/** Works without the clipboard permission too, which the desktop app denies to every page. */
async function copy(text: string, near: Element): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Everything outside an open dialog is inert, so the helper field has to be inside.
    const field = document.createElement('textarea')
    field.value = text
    field.readOnly = true
    field.className = 'visually-hidden'
    near.append(field)
    field.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      field.remove()
    }
  }
}

export function CopyButton({ text, label, primary = false }: { text: string; label: string; primary?: boolean }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 2500)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <>
      <button
        ref={button} type="button" className={`button small${primary ? ' primary' : ''}`}
        onClick={() => void copy(text, button.current!.parentElement!).then((done) => {
          button.current?.focus()
          setState(done ? 'copied' : 'failed')
        })}
      >
        {state === 'copied' ? 'Copied' : label}
      </button>
      <span className="visually-hidden" role="status">{state === 'copied' ? 'Copied' : ''}</span>
      {state === 'failed' && <span className="copy-failed" role="alert">Copying did not work. Select the text instead.</span>}
    </>
  )
}