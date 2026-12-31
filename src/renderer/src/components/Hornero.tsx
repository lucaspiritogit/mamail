import { useEffect, useRef } from 'react'
// Part of the script, because a canvas cannot read the pixels of an image that was loaded from a file: page.
import photo from '../assets/hornero/hornero.webp?inline'
import { dotPixels, isDotSet } from '../lib/dither'
import { BANDS, bandAt, toneOf } from '../lib/hornero'

/** The sun behind the bird, in parts of the height of the bird. */
const SUN = { x: 0.46, y: 0.31, radius: 0.27 }

/** A photo of a hornero, drawn in bands of color with dithered edges. Decoration only: it says nothing the text does not say. */
export function Hornero() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const context = typeof ResizeObserver === 'undefined' ? null : canvas.getContext('2d')
    if (!context) return
    const image = new Image()

    const draw = (): void => {
      context.clearRect(0, 0, canvas.width, canvas.height)
      if (!image.naturalWidth) return
      // One pixel per dot. Every dot then covers the same whole number of device pixels.
      const dot = dotPixels(devicePixelRatio)
      const scale = Math.min(canvas.width / dot / image.naturalWidth, canvas.height / dot / image.naturalHeight)
      const width = Math.floor(image.naturalWidth * scale)
      const height = Math.floor(image.naturalHeight * scale)
      if (width < 1 || height < 1) return
      const small = new OffscreenCanvas(width, height).getContext('2d')!
      small.imageSmoothingQuality = 'high'
      small.drawImage(image, 0, 0, width, height)
      const { data } = small.getImageData(0, 0, width, height)

      const style = getComputedStyle(canvas)
      const sun = style.getPropertyValue('--egg')
      const forced = matchMedia('(forced-colors: active)').matches
      const [red = 0, green = 0, blue = 0] = (style.color.match(/[\d.]+/g) ?? []).map(Number)
      const inkIsLight = red + green + blue > 384

      const colorAt = (x: number, y: number): string | null => {
        const at = (y * width + x) * 4
        if (data[at + 3]! >= 128) {
          const tone = toneOf(data[at]!, data[at + 1]!, data[at + 2]!)
          if (!forced) return BANDS[bandAt(x, y, tone)]!
          // Only ink and paper are left, so that the picture keeps the contrast the user chose.
          return isDotSet(x, y, inkIsLight ? tone : 1 - tone) ? style.color : null
        }
        const fromTop = y / height - SUN.y + SUN.radius
        const inSun = Math.hypot(x / height - SUN.x, y / height - SUN.y) < SUN.radius
        return inSun && isDotSet(x, y, 0.9 - (fromTop / SUN.radius / 2) * 0.95) ? sun : null
      }

      const left = Math.floor((canvas.width - width * dot) / 2)
      const top = Math.floor((canvas.height - height * dot) / 2)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const color = colorAt(x, y)
          if (!color) continue
          context.fillStyle = color
          context.fillRect(left + x * dot, top + y * dot, dot, dot)
        }
      }
    }

    // The size in device pixels comes from the browser, because rounding it here can be off by one.
    const observer = new ResizeObserver(([entry]) => {
      const size = entry!.devicePixelContentBoxSize[0]!
      canvas.width = size.inlineSize
      canvas.height = size.blockSize
      draw()
    })
    observer.observe(canvas, { box: 'device-pixel-content-box' })

    const stop = new AbortController()
    const { signal } = stop
    image.addEventListener('load', draw, { signal })
    image.src = photo
    for (const query of ['(prefers-color-scheme: dark)', '(forced-colors: active)']) {
      matchMedia(query).addEventListener('change', draw, { signal })
    }
    return () => {
      stop.abort()
      observer.disconnect()
    }
  }, [])
  return <canvas ref={ref} className="hornero" aria-hidden="true" />
}