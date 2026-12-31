import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROW_HEIGHT } from '../../src/renderer/src/components/MessageList'
import { BAYER, dotPixels, isDotSet } from '../../src/renderer/src/lib/dither'
import { EYE, nestDot } from '../../src/renderer/src/lib/nest'

describe('dither', () => {
  it('uses every threshold of the matrix once, so that shades are even', () => {
    expect([...BAYER].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, index) => (index + 0.5) / 64))
    const half = BAYER.filter((_, index) => isDotSet(index % 8, index >> 3, 0.5))
    expect(half).toHaveLength(32)
  })

  it('sizes dots in whole device pixels at every display scale', () => {
    expect([1, 1.25, 1.5, 1.75, 2, 3].map(dotPixels)).toEqual([2, 3, 3, 4, 4, 6])
  })

  it('outlines the tail down to its tip', () => {
    // Going up from the empty paper below the tail, the first dot of the bird is its outline.
    const column = Array.from({ length: 200 }, (_, index) => nestDot(0.84, 0.4 - index * 0.002, 0.011))
    expect(column.find((dot) => dot.to !== 'egg')).toEqual({ from: 'dark', to: 'dark', amount: 0 })
  })

  it('only changes the eye when the bird blinks', () => {
    const line = 0.011
    const [eyeX, eyeY] = EYE
    expect(nestDot(eyeX, eyeY + 0.033, line)).toEqual({ from: 'dark', to: 'dark', amount: 0 })
    expect(nestDot(eyeX, eyeY + 0.033, line, true).to).not.toBe('dark')
    // Nest.tsx only redraws this far around the eye.
    const reach = 0.05
    for (let y = -1.1; y < 1; y += 0.01) {
      for (let x = -1; x < 1; x += 0.01) {
        if (Math.abs(x - eyeX) < reach && Math.abs(y - eyeY) < reach) continue
        expect(nestDot(x, y, line, true)).toEqual(nestDot(x, y, line))
      }
    }
  })
})

it('gives rows the same height in the code and the style sheet', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/src/styles.css'), 'utf8')
  expect(/\.row \{[^}]*?[ ;]height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT))
})
