import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROW_HEIGHT } from '../../src/renderer/src/components/MessageList'
import { BAYER, dotPixels, isDotSet } from '../../src/renderer/src/lib/dither'
import { nestDot } from '../../src/renderer/src/lib/nest'

describe('dither', () => {
  it('uses every threshold of the matrix once, so that shades are even', () => {
    expect([...BAYER].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, index) => (index + 0.5) / 64))
    const half = BAYER.filter((_, index) => isDotSet(index % 8, index >> 3, 0.5))
    expect(half).toHaveLength(32)
  })

  it('sizes dots in whole device pixels at every display scale', () => {
    expect([1, 1.25, 1.5, 1.75, 2, 3].map(dotPixels)).toEqual([2, 3, 3, 4, 4, 6])
  })

  it('only changes the eye when the bird blinks', () => {
    expect(nestDot(-0.335, -0.35, 0.011).tone).toBe(0)
    expect(nestDot(-0.335, -0.35, 0.011, true).tone).toBeGreaterThan(0.5)
    expect(nestDot(0, 0.62, 0.011, true)).toEqual(nestDot(0, 0.62, 0.011))
  })
})

it('gives rows the same height in the code and the style sheet', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/src/styles.css'), 'utf8')
  expect(/\.row \{[^}]*?[ ;]height: (\d+)px/.exec(css)?.[1]).toBe(String(ROW_HEIGHT))
})
