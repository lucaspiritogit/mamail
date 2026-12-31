import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROW_HEIGHT } from '../../src/renderer/src/components/MessageList'
import { BAYER, dotPixels, isDotSet } from '../../src/renderer/src/lib/dither'
import { BLINK, nestPixel, PALETTE, SIZE } from '../../src/renderer/src/lib/nest'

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

describe('the picture of the nest', () => {
  const pixels = Array.from({ length: SIZE * SIZE }, (_, index) => [index % SIZE, Math.floor(index / SIZE)] as const)

  it('only uses colors of the palette', () => {
    const keys = new Set(pixels.flatMap(([x, y]) => [nestPixel(x, y), nestPixel(x, y, true)]))
    keys.delete(null)
    expect([...keys].filter((key) => !(key! in PALETTE))).toEqual([])
    expect(keys.size).toBe(Object.keys(PALETTE).length)
  })

  it('fits its size', () => {
    expect(nestPixel(-1, 45)).toBeNull()
    for (let index = 0; index < SIZE; index++) {
      expect(nestPixel(index, SIZE)).toBeNull()
      expect(nestPixel(SIZE, index)).toBeNull()
    }
  })

  it('only changes the eye when the bird blinks', () => {
    const changed = pixels.filter(([x, y]) => nestPixel(x, y) !== nestPixel(x, y, true))
    expect(changed.length).toBeGreaterThan(8)
    // Nest.tsx only redraws the area of BLINK.
    for (const [x, y] of changed) {
      expect(x >= BLINK.x && x < BLINK.x + 4 && y >= BLINK.y && y < BLINK.y + 4).toBe(true)
    }
    expect(pixels.filter(([x, y]) => nestPixel(x, y, true) === 'W')).toEqual([])
  })
})

it('gives rows the same height in the code and the style sheet', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/src/styles.css'), 'utf8')
  expect(/\.row \{[^}]*?[ ;]height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT))
})
