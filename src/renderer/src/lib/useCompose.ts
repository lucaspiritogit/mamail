import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LEAVE_EVENT, type CreateDraftInput, type Draft } from '@shared/types'
import { useApi, useLoaded } from '../api'
import type { ComposeFocus } from '../components/Composer'
import { useWebClient } from '../components/WebGate'
import { isOnItsWay, needsAttention, whyNotSent } from './composeChecks'
import { DraftEditor, type DraftFields } from './draftEditor'
import { cleanText } from './format'
import { plainError, settle } from './result'

export interface OpenDraft {
  editor: DraftEditor
  focus: ComposeFocus
}

/** Something that happened to a mail after it left the composer. */
export interface News {
  key: number
  text: string
  /** The draft to look at. Null when there is nothing left to do. */
  draftId: number | null
  sticky: boolean
}

interface ComposeOptions {
  /** Makes room for the composer. */
  onShow: () => void
  /** Whether a draft may appear on its own: nothing else is being read or written. */
  isPaneFree: () => boolean
}

const quoted = (subject: string): string => (cleanText(subject) ? `“${cleanText(subject)}”` : 'Your mail')

/** In Electron a page that objects to closing cannot be closed at all, and no question appears. */
const canAskBeforeLeaving = (): boolean => !navigator.userAgent.includes('Electron')

/** The open draft, the drafts that wait, and the mail that is on its way. */
export function useCompose(options: ComposeOptions) {
  const api = useApi()
  const web = useWebClient()
  const drafts = useLoaded(api.listDrafts)
  const { reload, value: list } = drafts
  const [open, setOpen] = useState<OpenDraft | null>(null)
  const [news, setNews] = useState<News[]>([])
  /** The news of a sent mail can be faster than the list of drafts. */
  const [sentIds, setSentIds] = useState<ReadonlySet<number>>(new Set())
  const current = useRef<OpenDraft | null>(null)
  const onItsWay = useRef(new Set<number>())
  const lastSent = useRef<number | null>(null)
  const working = useRef(false)
  const stopping = useRef(new Set<number>())
  const nextKey = useRef(1)
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })

  const show = useCallback((next: OpenDraft | null) => {
    current.current = next
    setOpen(next)
    if (!next) return
    setNews((old) => old.filter((item) => item.draftId !== next.editor.id))
    latest.current.onShow()
  }, [])
  const tell = useCallback((text: string, draftId: number | null = null, sticky = true) => {
    setNews((old) => [...old, { key: nextKey.current++, text, draftId, sticky }])
  }, [])
  const dismiss = useCallback((key: number) => setNews((old) => old.filter((item) => item.key !== key)), [])

  /** Saves and closes the open draft. False when it has to stay; the composer then says why. */
  const leave = useCallback(async (): Promise<boolean> => {
    const leaving = current.current
    if (!leaving) return true
    if (!(await leaving.editor.close())) return false
    if (current.current === leaving) show(null)
    return true
  }, [show])
  /** Goes somewhere else once the open draft is safe. At once when there is none. */
  const whenFree = useCallback((go: () => void) => {
    if (!current.current) return go()
    void leave().then((free) => {
      if (free) go()
    })
  }, [leave])

  /** One at a time, so that a double click cannot open two drafts. */
  const exclusively = useCallback(async (work: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    try {
      await work()
    } finally {
      working.current = false
    }
  }, [])

  const start = useCallback(
    (input: CreateDraftInput, fill?: Partial<DraftFields>) =>
      exclusively(async () => {
        if (!(await leave())) return
        const result = await settle(api.createDraft(input))
        if (!result.ok) return tell(`A new draft could not be opened. ${plainError(result.error)}`)
        const editor = new DraftEditor(api, result.value, true)
        if (fill) editor.change(fill)
        const isAnswer = input.kind === 'reply' || input.kind === 'reply-all'
        show({ editor, focus: isAnswer || fill?.to ? 'text' : 'to' })
      }),
    [api, exclusively, leave, show, tell]
  )

  const openDraft = useCallback(
    (id: number, byItself = false) =>
      exclusively(async () => {
        if (current.current?.editor.id === id) return
        if (!(await leave())) return
        // The list on screen may be older than the last save, and its text must not win over that.
        const result = await settle(api.listDrafts())
        if (!result.ok) return tell(`The draft could not be opened. ${plainError(result.error)}`, id)
        const draft = result.value.find((item) => item.id === id)
        if (!draft) {
          reload()
          return tell('This draft does not exist any more.')
        }
        if (isOnItsWay(draft)) return reload()
        show({ editor: new DraftEditor(api, draft), focus: byItself ? null : draft.to ? 'text' : 'to' })
      }),
    [api, exclusively, leave, reload, show, tell]
  )

  const sent = useCallback((draft: Draft) => {
    onItsWay.current.add(draft.id)
    lastSent.current = draft.id
    show(null)
    reload()
  }, [reload, show])

  const undoSend = useCallback(
    async (id: number) => {
      // Not in turn with the rest: this one cannot wait, and must not be ignored.
      if (stopping.current.has(id)) return
      stopping.current.add(id)
      try {
        const result = await settle(api.cancelSend(id))
        reload()
        if (!result.ok) return tell(`This mail could not be stopped. ${plainError(result.error)}`)
        onItsWay.current.delete(id)
        if (await leave()) show({ editor: new DraftEditor(api, result.value), focus: 'text' })
        else tell(`${quoted(result.value.subject)} was not sent and is in Drafts.`, id)
      } finally {
        stopping.current.delete(id)
      }
    },
    [api, leave, reload, show, tell]
  )

  const drop = useCallback(() => {
    current.current?.editor.abandon()
    show(null)
    reload()
  }, [reload, show])

  useEffect(
    () =>
      api.onEvent((event) => {
        if (event.type === 'mail-sent') {
          onItsWay.current.delete(event.draftId)
          setSentIds((old) => new Set(old).add(event.draftId))
          const text = `Sent: ${cleanText(event.subject) || '(No subject)'}`
          tell(event.warning ? `${text}. ${cleanText(event.warning)}` : text, null, event.warning !== null)
        }
        if (event.type === 'drafts-changed' || event.type === 'mail-sent' || event.type === 'accounts-changed') {
          reload()
          // Also the first sign that a server, or a login, is back.
          const editor = current.current?.editor
          if (editor?.getState().saving === 'failed') void editor.flush()
        }
      }),
    [api, reload, tell]
  )

  // Mail that did not make it
  useEffect(() => {
    if (!list) return
    const ids = new Set(list.map((draft) => draft.id))
    for (const id of onItsWay.current) if (!ids.has(id)) onItsWay.current.delete(id)
    for (const draft of list) {
      if (isOnItsWay(draft)) {
        onItsWay.current.add(draft.id)
        // Sent from another window, or the answer to "send" was lost on the way here.
        const editor = current.current?.editor
        if (editor?.id === draft.id && !editor.getState().busy && !editor.hasUnsaved) drop()
        continue
      }
      if (!onItsWay.current.delete(draft.id) || !needsAttention(draft)) continue
      if (!current.current && latest.current.isPaneFree()) void openDraft(draft.id, true)
      else {
        tell(
          draft.status === 'unconfirmed'
            ? `${quoted(draft.subject)} may have been sent. Check before you send it again.`
            : `${quoted(draft.subject)} was not sent. ${whyNotSent(draft.error)}`,
          draft.id
        )
      }
    }
  }, [list, drop, openDraft, tell])

  // A page that goes away
  useEffect(() => {
    const onPageHide = (): void => current.current?.editor.saveNow()
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') void current.current?.editor.flush()
    }
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const editor = current.current?.editor
      if (!editor || !(editor.hasUnsaved || editor.isUploading)) return
      void editor.flush()
      event.preventDefault()
    }
    const onLeave = (event: Event): void => {
      const editor = current.current?.editor
      if (editor) (event as CustomEvent<Promise<boolean>[]>).detail.push(editor.flush())
    }
    window.addEventListener(LEAVE_EVENT, onLeave)
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onVisibility)
    const asks = web !== null && canAskBeforeLeaving()
    if (asks) window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener(LEAVE_EVENT, onLeave)
      window.removeEventListener('pagehide', onPageHide)
      document.removeEventListener('visibilitychange', onVisibility)
      if (asks) window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [web !== null])
  const beforeLogOut = web?.beforeLogOut
  useEffect(
    () => beforeLogOut?.(async () => ((await leave()) ? null : 'You are not logged out, because the open draft could not be saved.')),
    [beforeLogOut, leave]
  )

  const waiting = useMemo(
    () => (list ?? []).filter((draft) => !isOnItsWay(draft) && !(open?.editor.id === draft.id && open.editor.isUntouched)),
    [list, open]
  )
  const sending = useMemo(() => (list ?? []).filter((draft) => isOnItsWay(draft) && !sentIds.has(draft.id)), [list, sentIds])

  return {
    open, waiting, sending, news, error: drafts.error,
    /** The mail that "undo" is about, if it can still be stopped. */
    stoppable: () => sending.find((draft) => draft.id === lastSent.current && draft.status === 'queued')?.id ?? null,
    start, openDraft, leave, whenFree, sent, undoSend, drop, dismiss, reload
  }
}
