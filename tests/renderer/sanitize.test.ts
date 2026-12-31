// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { buildEmailDocument } from '../../src/renderer/src/lib/emailDocument'
import { sanitizeCss, sanitizeEmailHtml } from '../../src/renderer/src/lib/sanitize'

const clean = (html: string, allowRemote = false) => {
  const email = sanitizeEmailHtml(html, allowRemote)
  const doc = new DOMParser().parseFromString(buildEmailDocument(email, allowRemote), 'text/html')
  return { ...email, doc, all: email.body + email.bodyAttributes + email.css }
}

describe('hostile markup', () => {
  const samples: Record<string, string> = {
    script: '<p>hi</p><script>evil()</script>',
    'script in head': '<html><head><script src="https://evil.test/x.js"></script></head><body>hi</body></html>',
    'img onerror': '<img src=x onerror=evil()>',
    'svg onload': '<svg onload=evil()><script>evil()</script></svg>',
    'svg image': '<svg><image href="https://evil.test/a.png" xlink:href="https://evil.test/b.png"/></svg>',
    'svg foreignObject': '<svg><foreignObject><iframe src="https://evil.test"></iframe></foreignObject></svg>',
    'math mutation': '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=evil()&gt;">',
    'noscript mutation': '<noscript><p title="</noscript><img src=x onerror=evil()>">',
    'style breakout': '<style>a{}</style/><img src=x onerror=evil()></style>',
    'escaped style breakout': '<style>a::after{content:"\\3c/style\\3e\\3cimg src=x onerror=evil()\\3e"}</style>',
    iframe: '<iframe src="https://evil.test" srcdoc="<script>evil()</script>"></iframe>',
    object: '<object data="https://evil.test/x.swf"><embed src="https://evil.test/y"></object>',
    form: '<form action="https://evil.test"><input name=p><button formaction="https://evil.test">Go</button></form>',
    'meta refresh': '<meta http-equiv="refresh" content="0;url=https://evil.test">',
    'meta in body': '<body><p>x</p><meta http-equiv="refresh" content="0;url=https://evil.test"></body>',
    base: '<base href="https://evil.test/"><a href="login">x</a><img src="pixel.gif">',
    link: '<link rel="stylesheet" href="https://evil.test/a.css"><link rel="dns-prefetch" href="//evil.test">',
    'body handlers': '<body onload="evil()" background="https://evil.test/bg.png">hi</body>',
    video: '<video poster="https://evil.test/p.jpg" src="https://evil.test/v.mp4" autoplay></video>',
    audio: '<audio src="https://evil.test/a.mp3" autoplay></audio>',
    template: '<template><script>evil()</script></template>',
    dialog: '<dialog open><form method=dialog><input autofocus onfocus=evil()></form></dialog>',
    frameset: '<frameset><frame src="https://evil.test"></frameset>'
  }
  for (const [name, html] of Object.entries(samples)) {
    it(`neutralizes ${name}`, () => {
      const { doc, all } = clean(html)
      expect(all).not.toContain('evil.test')
      expect(doc.querySelector(
        'script, iframe, frame, object, embed, form, input, button, base, link, svg, math, video, audio, template, dialog'
      )).toBeNull()
      // Only the metas that buildEmailDocument writes itself.
      expect(doc.querySelectorAll('meta')).toHaveLength(4)
      expect(doc.querySelectorAll('style')).toHaveLength(2)
      for (const element of doc.querySelectorAll('*')) {
        for (const { name: attribute } of element.attributes) expect(attribute).not.toMatch(/^on/i)
      }
    })
  }

  it('keeps the text inside removed forms', () => {
    expect(clean('<form><p>Total: 10</p></form>').doc.body.textContent).toContain('Total: 10')
  })
})

describe('links', () => {
  const hrefs = [
    'javascript:evil()', ' JaVaScRiPt:evil()', 'java\nscript:evil()', '&#106;avascript:evil()', 'vbscript:evil()',
    'data:text/html,<script>evil()</script>', 'file:///C:/Windows/system32/calc.exe', 'ms-msdt:/id', '/relative', '//evil.test/x'
  ]
  for (const href of hrefs) {
    it(`removes ${JSON.stringify(href)}`, () => {
      const { doc } = clean(`<a href="${href.replace(/"/g, '&quot;')}">x</a>`)
      expect(doc.querySelector('a')?.hasAttribute('href')).toBe(false)
    })
  }

  it('keeps web and mail links but not a misleading tooltip, target or ping', () => {
    const { doc } = clean(
      '<a href="https://real.test/a" title="https://bank.test" target="_blank" ping="https://t.test">x</a><a href="mailto:a@b.test">y</a>'
    )
    const [web, mail] = doc.querySelectorAll('a')
    expect(web!.getAttributeNames()).toEqual(['href'])
    expect(web!.getAttribute('href')).toBe('https://real.test/a')
    expect(mail!.getAttribute('href')).toBe('mailto:a@b.test')
  })
})

describe('remote content', () => {
  const trackers: Record<string, string> = {
    'img src': '<img src="https://t.test/a.gif">',
    'http img': '<img src="http://t.test/a.gif">',
    'protocol-relative img': '<img src="//t.test/a.gif">',
    'backslash img': '<img src="\\\\t.test/a.gif">',
    'img srcset': '<img srcset="https://t.test/a.gif 1x, https://t.test/b.gif 2x">',
    'picture source': '<picture><source srcset="https://t.test/a.webp"><img alt="x"></picture>',
    'background attribute': '<table background="https://t.test/bg.png"><tr><td>x</td></tr></table>',
    'inline url()': '<div style="background:url(https://t.test/a.png)">x</div>',
    'quoted inline url()': `<div style="background:url('https://t.test/a(1).png')">x</div>`,
    'style url()': '<style>p{background:URL( "https://t.test/a.png" )}</style>',
    'escaped url()': '<style>p{background:u\\72l(https://t.test/a.png)}</style>',
    'commented url()': '<style>p{background:u/**/rl(https://t.test/a.png);color:red}</style>',
    '@import string': '<style>@import "https://t.test/a.css";</style>',
    '@import url': '<style>@import url(https://t.test/a.css) screen;</style>',
    'escaped @import': '<style>@\\69mport "https://t.test/a.css";</style>',
    'image-set': '<div style="background:image-set(\'https://t.test/a.png\' 1x)">x</div>',
    'video poster': '<video poster="https://t.test/p.jpg"></video>'
  }
  for (const [name, html] of Object.entries(trackers)) {
    it(`blocks and counts ${name}`, () => {
      const { blockedRemote, doc } = clean(html)
      expect(blockedRemote).toBeGreaterThan(0)
      for (const element of doc.querySelectorAll('*')) {
        for (const attribute of ['src', 'srcset', 'background', 'poster']) expect(element.hasAttribute(attribute)).toBe(false)
      }
      const css = [...doc.querySelectorAll('style')].map((style) => style.textContent).join()
      const inline = [...doc.querySelectorAll('[style]')].map((element) => element.getAttribute('style')).join()
      expect(css + inline).not.toMatch(/url\(|@import|[^-]image-set\(/i)
    })
  }

  it('drops font files', () => {
    expect(clean('<style>@font-face{font-family:x;src:url(https://t.test/f.woff)}</style>').all).not.toContain('t.test')
  })

  it('drops unresolved cid: images, SVG data and other schemes without counting them', () => {
    const { doc, blockedRemote } = clean('<img src="cid:a"><img src="data:image/svg+xml,<svg/>"><img src="file:///c:/a.png">')
    expect(doc.querySelectorAll('img[src]')).toHaveLength(0)
    expect(blockedRemote).toBe(0)
  })

  it('keeps inline raster images', () => {
    const { doc, blockedRemote } = clean('<img src="data:image/png;base64,AAAA">')
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(blockedRemote).toBe(0)
  })

  it('keeps images as https only when allowed, and still drops everything active', () => {
    const { doc, all } = clean(
      '<img src="http://t.test/a.gif" onerror="evil()"><div style="background:url(https://t.test/b.png)">x</div><script>evil()</script><style>@import "https://t.test/a.css";</style>',
      true
    )
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('https://t.test/a.gif')
    expect(doc.querySelector('div')?.getAttribute('style')).toContain('https://t.test/b.png')
    expect(all).not.toMatch(/evil|@import/)
  })
})

describe('styles', () => {
  it('keeps body colors, media rules and styles wrapped in comments', () => {
    const { doc, css } = clean(
      '<head><style media="(max-width: 600px)"><!-- .a{color:red} --></style></head><body bgcolor="#eeeeee" style="color:#333">x</body>'
    )
    expect(css).toMatch(/@media \(max-width: 600px\) \{\s*\.a\{color:red\}/)
    expect(doc.body.getAttribute('bgcolor')).toBe('#eeeeee')
    expect(doc.body.getAttribute('style')).toContain('color:#333')
  })

  it('disables dark variants, because messages are shown on a light background', () => {
    expect(sanitizeCss('@media (prefers-color-scheme: dark){p{color:#fff}}', false).css).not.toContain('scheme: dark')
  })
})
