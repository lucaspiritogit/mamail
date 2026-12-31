import { isDotSet } from './dither'

/** The colors of the bands, from dark to light. */
export const BANDS = ['#2a1a14', '#5b2c17', '#b4531f', '#e8a060', '#fbe9cf'] as const

/** How much of the way from one band to the next is dithered. The rest is flat color. */
const BLEND = 0.7

/** The brightness of a color of the photo from 0 to 1, stretched so that the picture uses every band. */
export function toneOf(red: number, green: number, blue: number): number {
  const light = (0.3 * red + 0.59 * green + 0.11 * blue) / 255
  return Math.min(1, Math.max(0, (light - 0.12) / 0.68))
}

/** The band of the dot at this position. */
export function bandAt(x: number, y: number, tone: number): number {
  const position = tone * (BANDS.length - 1)
  const lower = Math.min(Math.floor(position), BANDS.length - 2)
  return lower + (isDotSet(x, y, (position - lower - 0.5) / BLEND + 0.5) ? 1 : 0)
}