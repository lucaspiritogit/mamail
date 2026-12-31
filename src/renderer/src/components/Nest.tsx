import { useEffect, useRef } from 'react'
import { BLINK, nestPixel, PALETTE, SIZE } from '../lib/nest'

const BLINK_EVERY = 5200
const BLINK_FOR = 160
/** The largest size of a pixel of the picture, in CSS pixels. */
const MAX_PIXEL = 8

/** The hornero on its nest full of letters. Decoration only: it says nothing the text does not say. */
export function Nest({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const context = typeof ResizeObserver === 'undefined' ? null : canvas.getContext('2d')
    if (!context) return
    let timer = 0

    /** Draws everything, or only the eye. */
    const draw = (blink: boolean, eyeOnly = false): void => {
      // Every pixel of the picture covers the same whole number of device pixels.
      const fit = Math.floor(Math.min(canvas.width, canvas.height) / SIZE)
      const pixel = Math.min(fit, Math.round(MAX_PIXEL * devicePixelRatio))
      if (pixel < 1) return
      const left = Math.floor((canvas.width - SIZE * pixel) / 2)
      const top = Math.floor((canvas.height - SIZE * pixel) / 2)

      const style = getComputedStyle(canvas)
      const egg = style.getPropertyValue('--egg')
      const forced = matchMedia('(forced-colors: active)').matches
      const [red = 0, green = 0, blue = 0] = (style.color.match(/[\d.]+/g) ?? []).map(Number)
      const inkIsLight = red + green + blue > 384

      const area = eyeOnly ? { x: BLINK.x, y: BLINK.y, width: BLINK.rows[0]!.length, height: BLINK.rows.length } : { x: 0, y: 0, width: SIZE, height: SIZE }
      context.clearRect(left + area.x * pixel, top + area.y * pixel, area.width * pixel, area.height * pixel)
      for (let y = area.y; y < area.y + area.height; y++) {
        for (let x = area.x; x < area.x + area.width; x++) {
          const key = nestPixel(x, y, blink)
          if (!key) continue
          const { color = egg, tone } = PALETTE[key]!
          if (forced && color !== egg) {
            // Only ink and paper are left, so that the picture keeps the contrast the user chose.
            if ((tone === 1) !== inkIsLight) continue
            context.fillStyle = style.color
          } else {
            context.fillStyle = color
          }
          context.fillRect(left + x * pixel, top + y * pixel, pixel, pixel)
        }
      }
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
