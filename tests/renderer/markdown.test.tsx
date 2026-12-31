// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiContext } from '../../src/renderer/src/api'
import { Markdown } from '../../src/renderer/src/components/Markdown'
import { parseMarkdown } from '../../src/renderer/src/lib/markdown'
import { defaults, mount, ok, type Page } from './harness'

const html = (text: string) => renderToStaticMarkup(<ApiContext value={defaults}><Markdown text={text} /></ApiContext>)
const doc = (text: string) => new DOMParser().parseFromString(html(text), 'text/html')

describe('the supported subset', () => {
  it('renders headings, paragraphs, lists, bold and code', () => {
    expect(html('# Title\n\nSome **bold** and `code`.\n\n- one\n- two\n  1. deep')).toBe(
      '<div class="markdown"><h3>Title</h3><p>Some <strong>bold</strong> and <code>code</code>.</p>' +
      '<ul><li>one</li><li>two<ol start="1"><li>deep</li></ol></li></ul></div>'
    )
  })

  it('keeps list numbers, blank lines between items and code blocks', () => {
    expect(html('3. three\n\n4. four')).toContain('<ol start="3"><li>three</li><li>four</li></ol>')
    expect(html('```js\n**not bold**\n<b>\n```\nafter')).toContain('<pre tabindex="0">**not bold**\n&lt;b&gt;</pre><p>after</p>')
  })

  it('leaves single stars, underscores in names and unclosed marks alone', () => {
    expect(doc('2 * 3 * 4 and snake_case__name and **open').body.textContent).toBe('2 * 3 * 4 and snake_case__name and **open')
  })
})

describe('hostile text', () => {
  const samples = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<iframe src="https://evil.test"></iframe>',
    '![x](https://evil.test/track.gif)', '![x](javascript:alert(1))', '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))', '[click](data:text/html,<script>alert(1)</script>)', '[a](vbscript:x)', '[a](file:///c:/)',
    '[a](//evil.test)', '[a](/api/logout)', '**<svg onload=alert(1)>**', '`<img src=x>`', '# <style>*{display:none}</style>',
    '- <form action="https://evil.test"><input name=password>', '[x](https://a.test" onmouseover="alert(1))', '<a href="javascript:x">y</a>'
  ]
  it.each(samples)('stays inert: %s', (sample) => {
    const page = doc(sample)
    const allowed = new Set(['DIV', 'P', 'H3', 'H4', 'H5', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'CODE', 'PRE', 'A', 'SPAN'])
    for (const element of page.body.querySelectorAll('*')) {
      expect(allowed).toContain(element.tagName)
      for (const { name } of element.attributes) {
        expect(['class', 'href', 'rel', 'title', 'draggable', 'start', 'tabindex']).toContain(name)
      }
    }
    for (const link of page.querySelectorAll('a')) expect(link.getAttribute('href')).toMatch(/^(https?:|mailto:)/)
  })

  it('never loads an image and keeps only its description', () => {
    expect(html('![a chart](https://evil.test/x.png)')).toBe('<div class="markdown"><p>a chart</p></div>')
  })

  it('shows where a link really goes', () => {
    const text = doc('[https://bank.test](https://bank.test@evil.test/login)').body.textContent!
    expect(text).toBe('https://bank.test (https://bank.test@evil.test/login)')
    expect(doc('[x](https://evil.test/a)').querySelector('.link-target strong')!.textContent).toBe('evil.test')
    // A bare address says it already.
    expect(doc('See https://a.test/x.').body.textContent).toBe('See https://a.test/x.')
  })

  it('removes direction controls that could turn an address around', () => {
    expect(doc('[a\u202etset.knab](https://evil.test/)').body.textContent).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
  })

  it('stays fast on text made to slow it down', () => {
    const start = performance.now()
    for (const piece of ['[', '![', '**a', '__a ', '*a', '`', '[a](', '- '.repeat(5), '> ', '[a](https://a.test/', '\\', '<']) {
      parseMarkdown(piece.repeat(20_000))
      parseMarkdown(`${piece}\n`.repeat(20_000))
    }
    expect(performance.now() - start).toBeLessThan(6000)
  }, 20_000)

  it('survives deeply nested lists', () => {
    const deep = Array.from({ length: 3000 }, (_, index) => `${' '.repeat(Math.min(40, index * 2))}- item`).join('\n')
    expect(() => html(deep)).not.toThrow()
  })
})

describe('links', () => {
  let page: Page
  beforeEach(() => void (page = mount()))
  afterEach(() => page.close())

  it('open only on a click, through openExternal', async () => {
    const openExternal = vi.fn(async () => ok(null))
    await page.render(page.api({ openExternal }), <Markdown text="[read](https://a.test/x)" />)
    expect(openExternal).not.toHaveBeenCalled()
    const link = page.container.querySelector('a')!
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    link.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('https://a.test/x')
  })
})