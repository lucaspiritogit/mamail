import { describe, expect, it } from 'vitest'
import { visibleText } from '../../src/mcp/visible-text'

const text = (html: string): string => visibleText(html).text

describe('visibleText', () => {
  it('turns HTML into readable text', () => {
    expect(text('<html><head><title>T</title></head><body><h1>Hi &amp; bye</h1><p>One<br>two</p><ul><li>a<li>b</ul></body>')).toBe(
      'Hi & bye\n\nOne\ntwo\n\n- a\n- b'
    )
    expect(text('<table><tr><td>Total</td><td>5 &euro;</td></tr><tr><td>Tax</td><td>1</td></tr></table>')).toBe(
      'Total 5 \u20ac\nTax 1'
    )
    expect(text('1 < 2 <b>and</b>   3 > 2')).toBe('1 < 2 and 3 > 2')
    expect(text('a<!-- SECRET -->b<script>SECRET</script><style>SECRET</style><![endif]>c')).toBe('abc')
  })

  it.each([
    '<div style="display:none">SECRET</div>',
    '<div style="DISPLAY : NONE !important">SECRET</div>',
    '<div style="display:none"><div><b style="display:block">SECRET</b></div></div>',
    '<div hidden>SECRET</div>',
    '<span style="visibility:hidden">SECRET</span>',
    '<span style="font-size:0">SECRET</span>',
    '<span style="font-size:1px">SECRET</span>',
    '<div style="font-size:1px"><b style="font-size:1em">SECRET</b></div>',
    '<span style="opacity:0">SECRET</span>',
    '<div style="max-height:0;overflow:hidden">SECRET</div>',
    '<div style="position:absolute;left:-9999px">SECRET</div>',
    '<div style="mso-hide:all">SECRET</div>',
    '<span style="color:#fff">SECRET</span>',
    '<span style="color:rgb(250, 250, 250)">SECRET</span>',
    '<span style="color:transparent">SECRET</span>',
    '<font color="white">SECRET</font>',
    '<table bgcolor="#112233"><tr><td><span style="color:#112234">SECRET</span></td></tr></table>',
    '<style>.x{display:none}</style><p class="a x">SECRET</p>',
    '<style>#y , b.z { color: white }</style><b class="z">SECRET</b><i id="y">SECRET</i>',
    '<template>SECRET</template><textarea>SECRET</textarea><select><option>SECRET</select>',
    '<a title="a>b" style="display:none" href="https://x.example">SECRET</a>'
  ])('leaves out hidden text: %s', (html) => {
    const result = visibleText(`<p>before</p>${html}<p>after</p>`)
    expect(result.text.split(/\s+/)).toEqual(['before', 'after'])
    expect(result.links).toEqual([])
  })

  it.each([
    '<td style="font-size:0"><span style="font-size:14px">SHOWN</span></td>',
    '<table bgcolor="#000"><tr><td style="color:#fff">SHOWN</td></tr></table>',
    '<div style="background:url(x.png);color:#fff">SHOWN</div>',
    '<style>@media (max-width:600px){.m{display:none}}</style><p class="m">SHOWN</p>',
    '<style>.x{display:none}</style><p class="x" style="display:block">SHOWN</p>',
    '<p style="display:none">x<p>SHOWN</p>',
    '<div style="overflow:hidden;width:100%">SHOWN</div>',
    '<div style="margin-left:-20px;opacity:.9">SHOWN</div>'
  ])('keeps text that people see: %s', (html) => {
    expect(text(html)).toBe('SHOWN')
  })

  it('says when something was hidden', () => {
    expect(visibleText('<p>a</p>').hiddenRemoved).toBe(false)
    expect(visibleText('<p>a</p><p style="display:none">b</p>').hiddenRemoved).toBe(true)
  })

  it('lists where links really go', () => {
    const { links, text: shown } = visibleText(
      '<a href="https://evil.example/?a=1&amp;b=2">https://bank.example</a> <a href="javascript:x()">no</a> ' +
        '<a href="mailto:a@b.example"><img alt="Write" src="x"></a><img alt="pixel" width="1" height="1">'
    )
    expect(links).toEqual([
      { text: 'https://bank.example', url: 'https://evil.example/?a=1&b=2' },
      { text: '[image: Write]', url: 'mailto:a@b.example' }
    ])
    expect(shown).not.toContain('pixel')
  })

  it.each([
    ['deep nesting', '<div>'.repeat(200_000)],
    ['open tags', '<a href="'.repeat(200_000)],
    ['open styles', '<style '.repeat(200_000)],
    ['open comments', '<!--'.repeat(200_000)],
    ['closing tags', `${'<b>'.repeat(1000)}${'</i>'.repeat(300_000)}`],
    ['angle brackets', '<'.repeat(1_000_000)],
    ['spaces', `a${' '.repeat(1_000_000)}<br>`.repeat(3)],
    ['a large image', `<img src="data:image/png;base64,${'A'.repeat(10_000_000)}">ok`]
  ])('is quick with %s', (_, html) => {
    const started = performance.now()
    visibleText(html)
    expect(performance.now() - started).toBeLessThan(3000)
  })
})
