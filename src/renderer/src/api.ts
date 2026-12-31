import { createContext, use, useCallback, useEffect, useRef, useState } from 'react'
import type { MessageDetail, MamailApi, Result } from '@shared/types'
import { settle } from './lib/result'

export const ApiContext = createContext<MamailApi | null>(null)

export function useApi(): MamailApi {
  const api = use(ApiContext)
  if (!api) throw new Error('ApiContext is missing')
  return api
}

export interface Loaded<T> {
  value: T | null
  error: string | null
  reload: () => void
}

/** Loads a value and reloads it on demand. Only the newest answer counts; old data stays meanwhile. */
export function useLoaded<T>(load: () => Promise<Result<T>>): Loaded<T> {
  const [state, setState] = useState<{ value: T | null; error: string | null }>({ value: null, error: null })
  const latest = useRef(0)
  const reload = useCallback(() => {
    const request = ++latest.current
    void settle(load()).then((result) => {
      if (request !== latest.current) return
      setState((old) => (result.ok ? { value: result.value, error: null } : { ...old, error: result.error }))
    })
  }, [load])
  useEffect(() => {
    reload()
    return () => {
      latest.current++
    }
  }, [reload])
  return { ...state, reload }
}

export type DetailState =
  | { status: 'none' }
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; message: MessageDetail }

/** Loads the selected message. The short delay skips messages passed while a key is held down. */
export function useMessage(id: number | null): DetailState & { retry: () => void } {
  const api = useApi()
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ id: number; attempt: number; result: Result<MessageDetail> } | null>(null)
  useEffect(() => {
    if (id === null) return
    let current = true
    const timer = setTimeout(() => {
      void settle(api.getMessage(id)).then((result) => {
        if (current) setAnswer({ id, attempt, result })
      })
    }, 60)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [api, id, attempt])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  if (id === null) return { status: 'none', retry }
  // An answer for another message is never shown, not even for one frame.
  if (!answer || answer.id !== id || answer.attempt !== attempt) return { status: 'loading', retry }
  return answer.result.ok
    ? { status: 'ready', message: answer.result.value, retry }
    : { status: 'error', error: answer.result.error, retry }
}

/** The current time, updated every minute so that relative dates stay true. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}
