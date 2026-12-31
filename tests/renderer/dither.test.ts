import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROW_HEIGHT } from '../../src/renderer/src/components/MessageList'
import { BAYER, dotPixels, isDotSet } from '../../src/renderer/src/lib/dither'
import { BANDS, bandAt, toneOf } from '../../src/renderer/src/lib/hornero'

describe('dither', () => {
  it('uses every threshold of the matrix once, so that shades are even', () => {
    expect([...BAYER].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, index) => (index + 0.5) / 64))
    const half = BAYER.filter((_, index) => isDotSet(index % 8, index >> 3, 0.5))
    expect(half).toHaveLength(32)
  })

  it('sizes dots in whole device pixels at every display scale', () => {
    expect([1, 1.25, 1.5, 1.75, 2, 3].map(dotPixels)).toEqual([2, 3, 3, 4, 4, 6])
  })
})

describe('the bands of the hornero', () => {
  const dots = Array.from({ length: 64 }, (_, index) => [index % 8, index >> 3] as const)
  const share = (tone: number, band: number): number => dots.filter(([x, y]) => bandAt(x, y, tone) === band).length / 64

  it('are flat in the middle and dithered evenly where two meet', () => {
    BANDS.forEach((_, band) => expect(share(band / (BANDS.length - 1), band)).toBe(1))
    expect(share(0.125, 0)).toBe(0.5)
    expect(share(0.125, 1)).toBe(0.5)
  })

  it('cover every color of the photo', () => {
    expect([toneOf(0, 0, 0), toneOf(255, 255, 255)]).toEqual([0, 1])
  })
})
it('gives rows the same height in the code and the style sheet', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/src/styles.css'), 'utf8')
  expect(/\.row \{[^}]*?[ ;]height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT))
})
