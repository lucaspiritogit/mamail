import { useEffect, useRef } from 'react'
import { dotPixels, isDotSet } from '../lib/dither'
import { EYE, nestDot, type Color } from '../lib/nest'

type Rgba = readonly [number, number, number, number]

const BLINK_EVERY = 5200
const BLINK_FOR = 160

/** The plumage and the mud. They are the same in both themes; everything else follows the style sheet. */
const PLUMAGE = { brown: '#8f4a2c', rufous: '#cf5a26', buff: '#e6bd8f', clay: '#b59b84' }
/** How light each color is, for drawing with ink alone when the system has forced its own colors. */
const TONES: Record<Exclude<Color, 'paper' | 'egg'>, number> = { dark: 0, brown: 0.25, rufous: 0.5, clay: 0.6, buff: 0.8, light: 1 }

/** The dithered hornero on its nest full of letters. Decoration only: it says nothing the text does not say. */
export function Nest({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const context = typeof ResizeObserver === 'undefined' ? null : canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return
    let cell = 2
    let timer = 0

    /** Draws everything, or only the part around the eye. */
    const draw = (blink: boolean, eyeOnly = false): void => {
      const columns = Math.floor(canvas.width / cell)
      const rows = Math.floor(canvas.height / cell)
      if (columns < 8 || rows < 8) return
      const unit = Math.min(columns / 2.02, rows / 2.06)
      const centerX = Math.round(columns / 2)
      const centerY = Math.round(rows * 0.5 + unit * 0.07)
      const line = Math.max(1.5 / unit, 0.011)

      const style = getComputedStyle(canvas)
      const ink = readColor(context, style.color)
      const accent = readColor(context, style.getPropertyValue('--egg'))
      // Dots are dark on light paper and light on dark paper, so that the bird never turns into a negative.
      const inkIsLight = ink[0] + ink[1] + ink[2] > 384
      const forced = matchMedia('(forced-colors: active)').matches
      const palette: Record<Color, Rgba | null> = {
        paper: null,
        dark: inkIsLight ? null : ink,
        light: inkIsLight ? ink : null,
        egg: accent,
        brown: readColor(context, PLUMAGE.brown),
        rufous: readColor(context, PLUMAGE.rufous),
        buff: readColor(context, PLUMAGE.buff),
        clay: readColor(context, PLUMAGE.clay)
      }

      const reach = eyeOnly ? Math.ceil(unit * 0.05) : 0
      const left = eyeOnly ? Math.floor(centerX + EYE[0] * unit) - reach : 0
      const top = eyeOnly ? Math.floor(centerY + EYE[1] * unit) - reach : 0
      const right = eyeOnly ? left + 2 * reach : columns
      const bottom = eyeOnly ? top + 2 * reach : rows
      const image = context.createImageData((right - left) * cell, (bottom - top) * cell)
      const pixels = image.data
      for (let row = top; row < bottom; row++) {
        for (let column = left; column < right; column++) {
          const { from, to, amount } = nestDot((column - centerX) / unit, (row - centerY) / unit, line, blink)
          let color: Rgba | null
          if (forced && from !== 'paper' && from !== 'egg' && to !== 'paper' && to !== 'egg') {
            const tone = TONES[from] + (TONES[to] - TONES[from]) * amount
            color = isDotSet(column, row, inkIsLight ? tone : 1 - tone) ? ink : null
          } else {
            color = palette[isDotSet(column, row, amount) ? to : from]
          }
          if (!color) continue
          for (let y = 0; y < cell; y++) {
            let index = (((row - top) * cell + y) * image.width + (column - left) * cell) * 4
            for (let x = 0; x < cell; x++, index += 4) pixels.set(color, index)
          }
        }
      }
      context.putImageData(image, left * cell, top * cell)
    }

    const calm = matchMedia('(prefers-reduced-motion: reduce)')
    const schedule = (): void => {
      clearTimeout(timer)
      if (document.hidden || calm.matches) return
      timer = window.setTimeout(() => {
        draw(true, true)
        timer = window.setTimeout(() => {
          draw(false, true)
          schedule()
        }, BLINK_FOR)
      }, BLINK_EVERY)
    }
    const redraw = (): void => {
      draw(false)
      schedule()
    }

    // The size in device pixels comes from the browser, because rounding it here can be off by one.
    const observer = new ResizeObserver(([entry]) => {
      const size = entry!.devicePixelContentBoxSize[0]!
      cell = dotPixels(devicePixelRatio)
      canvas.width = size.inlineSize
      canvas.height = size.blockSize
      redraw()
    })
    observer.observe(canvas, { box: 'device-pixel-content-box' })

    const stop = new AbortController()
    const { signal } = stop
    for (const query of ['(prefers-color-scheme: dark)', '(forced-colors: active)']) {
      matchMedia(query).addEventListener('change', redraw, { signal })
    }
    calm.addEventListener('change', redraw, { signal })
    document.addEventListener('visibilitychange', redraw, { signal })
    return () => {
      stop.abort()
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [])
  return <canvas ref={ref} className={`nest ${className}`} aria-hidden="true" />
}

function readColor(context: CanvasRenderingContext2D, color: string): Rgba {
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
  context.clearRect(0, 0, 1, 1)
  return [red!, green!, blue!, alpha!]
}
