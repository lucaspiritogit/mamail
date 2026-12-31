// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_ATTACHMENT_BYTES, type AddDraftAttachmentInput, type Draft, type MamailApi, type Result, type SaveDraftInput } from '@shared/types'
import { DraftEditor, readBase64, RETRY_AFTER, SAVE_AFTER, SAVE_AT_LEAST } from '../../src/renderer/src/lib/draftEditor'
import { draft, fail, ok } from './harness'

/** Answers in the order and at the time the test wants. */
function deferred<I, O>() {
  const calls: { input: I; answer: (result: Result<O>) => Promise<void> }[] = []
  const call = vi.fn((input: I) => new Promise<Result<O>>((resolve) => {
    calls.push({ input, answer: async (result) => {
      resolve(result)
      for (let step = 0; step < 10; step++) await Promise.resolve()
    } })
  }))
  return { calls, call }
}
const api = (change: Partial<MamailApi> = {}) => ({ ...fakes(), ...change }) as ReturnType<typeof fakes>
const fakes = () => ({
  saveDraft: vi.fn<MamailApi['saveDraft']>(async (input) => ok(draft(input))),
  addDraftAttachment: vi.fn<MamailApi['addDraftAttachment']>(async () => fail('not used')),
  removeDraftAttachment: vi.fn<MamailApi['removeDraftAttachment']>(async () => ok(draft())),
  discardDraft: vi.fn(async () => ok(null)),
  sendDraft: vi.fn(async () => ok(draft({ status: 'queued' })))
})
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const file = (name: string, content = 'x') => new File([content], name, { type: 'text/plain' })
const sized = (name: string, size: number) => Object.defineProperty(file(name), 'size', { value: size })
/** File reading in jsdom uses timers of its own. */
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true))

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('saving', () => {
  it('waits for a pause and sends the newest text', async () => {
    const server = api()
    const editor = new DraftEditor(server, draft())
    editor.change({ text: 'a' })
    await pass(SAVE_AFTER - 1)
    editor.change({ text: 'ab' })
    await pass(SAVE_AFTER - 1)
    expect(server.saveDraft).not.toHaveBeenCalled()
    await pass(1)
    expect(server.saveDraft.mock.calls).toEqual([[{ id: 50, accountId: 1, to: '', cc: '', bcc: '', subject: '', text: 'ab' }]])
    expect(editor.getState().saving).toBe('saved')
    await pass(60_000)
    expect(server.saveDraft).toHaveBeenCalledTimes(1)
  })

  it('does not wait forever for someone who never pauses', async () => {
    const server = api()
    const editor = new DraftEditor(server, draft())
    for (let passed = 0; passed <= SAVE_AT_LEAST; passed += 500) {
      editor.change({ text: String(passed) })
      await pass(500)
    }
    expect(server.saveDraft).toHaveBeenCalled()
  })

  it('saves one at a time, so that an older text cannot win', async () => {
    const { calls, call } = deferred<SaveDraftInput, Draft>()
    const editor = new DraftEditor(api({ saveDraft: call }), draft())
    editor.change({ text: 'one' })
    await pass(SAVE_AFTER)
    editor.change({ text: 'two' })
    await pass(SAVE_AFTER)
    editor.change({ text: 'three' })
    await pass(SAVE_AFTER)
    expect(calls.map(({ input }) => input.text)).toEqual(['one'])
    expect(editor.getState().saving).toBe('saving')
    await calls[0]!.answer(ok(draft({ text: 'one' })))
    expect(calls.map(({ input }) => input.text)).toEqual(['one', 'three'])
    // The answer never changes what is on screen.
    expect(editor.getState().fields.text).toBe('three')
    await calls[1]!.answer(ok(draft({ text: 'three' })))
    expect(editor.getState().saving).toBe('saved')
    expect(editor.hasUnsaved).toBe(false)
  })

  it('keeps the text after a failure, says so and tries again', async () => {
    const server = api()
    server.saveDraft.mockResolvedValueOnce(fail('The disk is full.'))
    const editor = new DraftEditor(server, draft())
    editor.change({ text: 'precious' })
    await pass(SAVE_AFTER)
    expect(editor.getState()).toMatchObject({ saving: 'failed', saveError: 'The disk is full.', fields: { text: 'precious' } })
    expect(editor.hasUnsaved).toBe(true)
    await pass(RETRY_AFTER)
    expect(server.saveDraft).toHaveBeenCalledTimes(2)
    expect(editor.getState()).toMatchObject({ saving: 'saved', saveError: null })
  })

  it('closes only when the newest text is safe', async () => {
    const server = api()
    server.saveDraft.mockResolvedValueOnce(fail('No.'))
    const editor = new DraftEditor(server, draft())
    editor.change({ text: 'precious' })
    expect(await editor.close()).toBe(false)
    expect(editor.getState().stuck).toBe(true)
    expect(await editor.close()).toBe(true)
    expect(server.saveDraft).toHaveBeenCalledTimes(2)
    expect(server.discardDraft).not.toHaveBeenCalled()
  })

  it('leaves nothing behind when nothing was written', async () => {
    const server = api()
    expect(await new DraftEditor(server, draft({ text: '\n> quoted' }), true).close()).toBe(true)
    const emptied = new DraftEditor(server, draft({ text: 'x' }))
    emptied.change({ text: '' })
    expect(await emptied.close()).toBe(true)
    expect(server.discardDraft).toHaveBeenCalledTimes(2)
    expect(await new DraftEditor(server, draft({ text: 'x' })).close()).toBe(true)
    expect(server.discardDraft).toHaveBeenCalledTimes(2)
    expect(server.saveDraft).not.toHaveBeenCalled()
  })

  it('sends the newest text at once when the page goes away, and once more in turn if it stays', async () => {
    const { calls, call } = deferred<SaveDraftInput, Draft>()
    const editor = new DraftEditor(api({ saveDraft: call }), draft())
    editor.change({ text: 'one' })
    editor.saveNow()
    expect(calls.map(({ input }) => input.text)).toEqual(['one'])
    editor.change({ text: 'two' })
    editor.saveNow()
    expect(calls.map(({ input }) => input.text)).toEqual(['one', 'two'])
    await calls[0]!.answer(ok(draft()))
    expect(calls.map(({ input }) => input.text)).toEqual(['one', 'two', 'two'])
  })
})

describe('sending', () => {
  it('saves first, and sends once however often it is asked', async () => {
    const order: string[] = []
    const editor = new DraftEditor(api({
      saveDraft: async ({ text }) => (order.push(`save ${text}`), ok(draft())),
      sendDraft: async () => (order.push('send'), ok(draft({ status: 'queued' })))
    }), draft())
    editor.change({ text: 'hello' })
    const results = await Promise.all([editor.send(), editor.send(), editor.send()])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await editor.send()).toBeNull()
    expect(order).toEqual(['save hello', 'send'])
  })

  it('does not send when the text could not be saved', async () => {
    const server = api({ saveDraft: vi.fn(async () => fail('No.')) })
    const editor = new DraftEditor(server, draft())
    editor.change({ text: 'hello' })
    expect(await editor.send()).toBeNull()
    expect(server.sendDraft).not.toHaveBeenCalled()
    expect(editor.getState()).toMatchObject({ busy: null, problem: expect.stringContaining('was not sent') })
  })

  it('stays open and says why the server refused', async () => {
    const editor = new DraftEditor(api({ sendDraft: async () => fail('“x” is not an email address.') }), draft({ to: 'x' }))
    expect(await editor.send()).toBeNull()
    expect(editor.getState()).toMatchObject({ busy: null, problem: '“x” is not an email address.' })
    editor.change({ to: 'x@a.test' })
    expect(editor.getState().problem).toBeNull()
  })
})

describe('attachments', () => {
  const uploads = () => deferred<AddDraftAttachmentInput, Draft>()
  const info = (id: number, filename: string) => ({ id, filename, mimeType: 'text/plain', size: 1 })

  beforeEach(() => void vi.useRealTimers())

  it('reads files as base64, also empty ones', async () => {
    expect(await readBase64(new Blob(['hello']))).toBe('aGVsbG8=')
    expect(await readBase64(new Blob([]))).toBe('')
  })

  it('uploads one after the other', async () => {
    const { calls, call } = uploads()
    const editor = new DraftEditor(api({ addDraftAttachment: call }), draft())
    editor.attach([file('a.txt', 'aa'), file('b.txt')])
    await until(() => calls.length === 1)
    expect(calls[0]!.input).toEqual({ draftId: 50, filename: 'a.txt', mimeType: 'text/plain', data: 'YWE=' })
    expect(editor.getState().uploads.map(({ status }) => status)).toEqual(['uploading', 'waiting'])
    expect(await editor.send()).toBeNull()
    expect(await editor.close()).toBe(false)
    void calls[0]!.answer(ok(draft({ attachments: [info(1, 'a.txt')] })))
    await until(() => calls.length === 2)
    void calls[1]!.answer(ok(draft({ attachments: [info(1, 'a.txt'), info(2, 'b.txt')] })))
    await until(() => editor.getState().uploads.length === 0)
    expect(editor.getState().attachments.map(({ id }) => id)).toEqual([1, 2])
  })

  it('takes out a file that was removed on its way, before the mail can leave', async () => {
    const { calls, call } = uploads()
    const removed = vi.fn<MamailApi['removeDraftAttachment']>(async () => ok(draft()))
    const editor = new DraftEditor(api({ addDraftAttachment: call, removeDraftAttachment: removed }), draft())
    editor.attach([file('secret.txt')])
    await until(() => calls.length === 1)
    editor.removeUpload(editor.getState().uploads[0]!.key)
    expect(await editor.send()).toBeNull()
    void calls[0]!.answer(ok(draft({ attachments: [info(9, 'secret.txt')] })))
    await until(() => !editor.isUploading)
    expect(removed).toHaveBeenCalledWith({ draftId: 50, attachmentId: 9 })
    expect(editor.getState().attachments).toEqual([])
    expect(await editor.send()).not.toBeNull()
  })

  it('refuses what does not fit any more, and takes the rest', () => {
    const editor = new DraftEditor(api(), draft({ attachments: [{ ...info(1, 'old'), size: MAX_ATTACHMENT_BYTES - 100 }] }))
    editor.attach([sized('large.zip', 101), sized('small.txt', 100), sized('late.txt', 1)])
    const { uploads: added, problem } = editor.getState()
    expect(added.map((upload) => upload.file.name)).toEqual(['small.txt'])
    expect(problem).toContain('“large.zip” (101 B), “late.txt” (1 B)')
    expect(problem).toContain('18.0 MB')
    expect(editor.attachedBytes()).toBe(MAX_ATTACHMENT_BYTES)
  })

  it('keeps a failed file for another try', async () => {
    const add = vi.fn<MamailApi['addDraftAttachment']>(async () => ok(draft({ attachments: [info(1, 'a.txt')] })))
    add.mockResolvedValueOnce(fail('The server is away.'))
    const editor = new DraftEditor(api({ addDraftAttachment: add }), draft())
    editor.attach([file('a.txt')])
    await until(() => editor.getState().uploads[0]?.status === 'failed')
    expect(editor.getState().uploads[0]!.error).toBe('The server is away.')
    expect(await editor.send()).toBeNull()
    editor.retryUpload(editor.getState().uploads[0]!.key)
    await until(() => editor.getState().attachments.length === 1)
    expect(editor.getState().uploads).toEqual([])
  })
})
