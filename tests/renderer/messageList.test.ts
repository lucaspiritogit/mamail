import { describe, expect, it } from 'vitest'
import type { MessagePage, MessageQuery, MessageSummary, MessageView, Result } from '@shared/types'
import { MessageListController } from '../../src/renderer/src/lib/messageList'

const ALL: MessageView = { kind: 'unified', filter: 'all' }
const UNREAD: MessageView = { kind: 'unified', filter: 'unread' }
const flush = () => new Promise((resolve) => setTimeout(resolve))

const message = (id: number, change: Partial<MessageSummary> = {}): MessageSummary => ({
  id, accountId: 1, folderId: 1, subject: `S${id}`, fromName: '', fromAddress: 'a@b.test', date: id * 1000, snippet: '',
  seen: true, flagged: false, hasAttachments: false, ...change
})

/** Serves pages from an array, like the engine. */
function server(count: number) {
  const store = { messages: Array.from({ length: count }, (_, index) => message(count - index)), queries: [] as MessageQuery[], fail: false }
  const listMessages = async (query: MessageQuery): Promise<Result<MessagePage>> => {
    store.queries.push(query)
    if (store.fail) return { ok: false, error: 'broken' }
    const rest = store.messages.filter((item) => !query.before || item.date < query.before.date)
    const messages = rest.slice(0, query.limit)
    const last = messages.at(-1)
    return { ok: true, value: { messages, next: rest.length > query.limit && last ? { date: last.date, id: last.id } : null } }
  }
  return { store, api: { listMessages } }
}

/** Lets the test decide when each request is answered. */
function manual() {
  const requests: { query: MessageQuery; answer: (messages: MessageSummary[], next?: MessagePage['next']) => Promise<unknown> }[] = []
  const listMessages = (query: MessageQuery) =>
    new Promise<Result<MessagePage>>((resolve) => {
      requests.push({
        query,
        answer: (messages, next = null) => {
          resolve({ ok: true, value: { messages, next } })
          return flush()
        }
      })
    })
  return { requests, api: { listMessages } }
}

const ids = (list: MessageListController) => list.getState().messages.map((item) => item.id)

describe('pagination', () => {
  it('follows next until the end without gaps or duplicates', async () => {
    const { api, store } = server(25)
    const list = new MessageListController(api, 10)
    list.setView(ALL)
    await flush()
    expect(ids(list)).toHaveLength(10)
    await list.loadMore()
    await list.loadMore()
    expect(ids(list)).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index))
    expect(list.getState().next).toBeNull()
    await list.loadMore()
    expect(store.queries).toHaveLength(3)
  })

  it('sends one request at a time', async () => {
    const { api, store } = server(25)
    const list = new MessageListController(api, 10)
    list.setView(ALL)
    await flush()
    await Promise.all([list.loadMore(), list.loadMore(), list.loadMore()])
    expect(store.queries).toHaveLength(2)
  })

  it('keeps the list and allows another try when a page fails', async () => {
    const { api, store } = server(25)
    const list = new MessageListController(api, 10)
    list.setView(ALL)
    await flush()
    store.fail = true
    await list.loadMore()
    expect(list.getState()).toMatchObject({ status: 'ready', moreError: 'broken', loadingMore: false })
    store.fail = false
    await list.loadMore()
    expect(ids(list)).toHaveLength(20)
    expect(list.getState().moreError).toBeNull()
  })

  it('reports a failed first load, also when the call rejects', async () => {
    const list = new MessageListController({ listMessages: () => Promise.reject(new Error('gone')) })
    list.setView(ALL)
    await flush()
    expect(list.getState()).toMatchObject({ status: 'error', error: 'gone' })
  })
})

describe('stale responses', () => {
  it('ignores an answer for a view that was left', async () => {
    const { api, requests } = manual()
    const list = new MessageListController(api)
    list.setView(ALL)
    list.setView(UNREAD)
    await requests[1]!.answer([message(2)])
    await requests[0]!.answer([message(1)])
    expect(ids(list)).toEqual([2])
    expect(list.getState().viewKey).toBe('unified:unread')
  })

  it('ignores the first answer after going away and back', async () => {
    const { api, requests } = manual()
    const list = new MessageListController(api)
    list.setView(ALL)
    list.setView(UNREAD)
    list.setView(ALL)
    await requests[0]!.answer([message(1)])
    expect(list.getState().status).toBe('loading')
    await requests[2]!.answer([message(3)])
    expect(ids(list)).toEqual([3])
  })

  it('ignores an older page and a refresh for a view that was left', async () => {
    const { api, requests } = manual()
    const list = new MessageListController(api)
    list.setView(ALL)
    await requests[0]!.answer([message(9)], { date: 9000, id: 9 })
    void list.loadMore()
    void list.refresh()
    list.setView(UNREAD)
    await requests[3]!.answer([message(5)])
    await requests[1]!.answer([message(8)])
    await requests[2]!.answer([message(10)])
    expect(ids(list)).toEqual([5])
  })
})

describe('refresh', () => {
  it('adds new mail, updates rows and keeps everything that was loaded', async () => {
    const { api, store } = server(500)
    const list = new MessageListController(api, 50)
    list.setView(ALL)
    await flush()
    for (let page = 0; page < 6; page++) await list.loadMore()
    expect(ids(list)).toHaveLength(350)
    store.messages = [message(501), ...store.messages.filter((item) => item.id !== 499)]
    store.messages[1] = message(500, { flagged: true })
    await list.refresh()
    expect(ids(list).slice(0, 3)).toEqual([501, 500, 498])
    expect(list.getState().messages[1]!.flagged).toBe(true)
    expect(ids(list).length).toBeGreaterThanOrEqual(350)
    expect(ids(list)).toContain(151)
  })

  it('joins events that arrive during a refresh into one more refresh', async () => {
    const { api, requests } = manual()
    const list = new MessageListController(api)
    list.setView(ALL)
    await requests[0]!.answer([message(1)])
    for (let event = 0; event < 5; event++) void list.refresh()
    await requests[1]!.answer([message(2), message(1)])
    expect(requests).toHaveLength(3)
    await requests[2]!.answer([message(3), message(2), message(1)])
    expect(requests).toHaveLength(3)
    expect(ids(list)).toEqual([3, 2, 1])
  })

  it('keeps an older page that arrives while refreshing', async () => {
    const { api, requests } = manual()
    const list = new MessageListController(api)
    list.setView(ALL)
    await requests[0]!.answer([message(9)], { date: 9000, id: 9 })
    void list.refresh()
    void list.loadMore()
    await requests[1]!.answer([message(10), message(9)], { date: 9000, id: 9 })
    await requests[2]!.answer([message(8)], null)
    expect(ids(list)).toEqual([10, 9, 8])
    expect(list.getState().next).toBeNull()
  })

  it('leaves the list alone when a refresh fails', async () => {
    const { api, store } = server(5)
    const list = new MessageListController(api)
    list.setView(ALL)
    await flush()
    store.fail = true
    await list.refresh()
    expect(list.getState().status).toBe('ready')
    expect(ids(list)).toHaveLength(5)
  })
})
