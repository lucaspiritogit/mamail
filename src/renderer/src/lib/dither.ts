/**
 * Ordered (Bayer) dithering, the visual signature of the app.
 *
 * A pattern only looks right when every dot covers whole device pixels, and Windows scales the page
 * by 1.25 or 1.5. So nothing here uses fixed CSS sizes: installDither() publishes the size of a dot as
 * --dot, always a whole number of device pixels and close to 2 CSS pixels, and draws the tiles at
 * exactly that resolution.
 */

/** Thresholds between 0 and 1 of the 8x8 Bayer matrix, row by row. */
export const BAYER: readonly number[] = Array.from({ length: 64 }, (_, index) => {
  const x = index % 8
  const y = index >> 3
  let value = 0
  for (let bit = 0; bit < 3; bit++) {
    const xBit = (x >> bit) & 1
    const yBit = (y >> bit) & 1
    value = (value << 2) | ((xBit ^ yBit) << 1) | yBit
  }
  return (value + 0.5) / 64
})

/** Whether the dot at this position is set for an amount from 0 (never) to 1 (always). */
export function isDotSet(x: number, y: number, amount: number): boolean {
  return amount > BAYER[(y & 7) * 8 + (x & 7)]!
}

/** Device pixels per dot. */
export function dotPixels(scale: number): number {
  return Math.max(1, Math.round(2 * scale))
}

/** Draws a tile that is solid at the left and thins out to the right, for use as a mask. */
function fadeTile(columns: number, pixels: number): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = columns * pixels
  canvas.height = 8 * pixels
  const context = canvas.getContext('2d')
  if (!context) return null
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < columns; x++) {
      if (isDotSet(x, y, 1 - x / columns)) context.fillRect(x * pixels, y * pixels, pixels, pixels)
    }
  }
  return `url("${canvas.toDataURL()}")`
}

/** Publishes --dot, --fade (64 dots wide) and --fringe (5 dots wide), and follows changes of the scale. */
export function installDither(): void {
  const scale = window.devicePixelRatio || 1
  const pixels = dotPixels(scale)
  const { style } = document.documentElement
  style.setProperty('--dot', `${pixels / scale}px`)
  style.setProperty('--fade', fadeTile(64, pixels))
  style.setProperty('--fringe', fadeTile(5, pixels))
  window.matchMedia(`(resolution: ${scale}dppx)`).addEventListener('change', installDither, { once: true })
}
