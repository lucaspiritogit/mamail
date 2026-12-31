/**
 * The dithered picture: a mother bird on a nest of letters in front of a pale sun. It is computed
 * instead of stored, so it is sharp at every size, display scale and color theme.
 */

export interface Dot {
  /** 0 is dark and 1 is light. null is empty paper. */
  tone: number | null
  /** How much of the accent color shows where the paper is empty. */
  accent: number
}

type Point = readonly [x: number, y: number]

interface Letter {
  center: Point
  angle: number
  /** Shade of the paper; letters further back are darker. */
  tone: number
}

const LETTER_WIDTH = 0.4
const LETTER_HEIGHT = 0.26
const BACK: Letter[] = [
  { center: [-0.44, 0.31], angle: 0.42, tone: 0.62 },
  { center: [0.5, 0.29], angle: -0.44, tone: 0.55 }
]
/** From front to back. */
const FRONT: Letter[] = [
  { center: [0.02, 0.62], angle: -0.05, tone: 0.98 },
  { center: [-0.42, 0.53], angle: 0.2, tone: 0.88 },
  { center: [0.46, 0.52], angle: -0.22, tone: 0.8 }
]

export const EYE: Point = [-0.335, -0.375]
const FEATHERS: [Point, Point][] = [
  [[0.2, -0.06], [0.5, -0.07]],
  [[0.12, 0.0], [0.44, -0.02]],
  [[0.08, 0.06], [0.34, 0.04]]
]
const SUN: Point = [0.06, -0.2]
const SUN_RADIUS = 0.86

const clamp = (value: number): number => Math.max(0, Math.min(1, value))

function segment(x: number, y: number, [ax, ay]: Point, [bx, by]: Point): number {
  const dx = bx - ax
  const dy = by - ay
  const along = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))
  return Math.hypot(x - ax - along * dx, y - ay - along * dy)
}

/** Approximate distance to an ellipse, negative inside. */
function ellipse(x: number, y: number, [cx, cy]: Point, rx: number, ry: number, angle: number): number {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const u = ((x - cx) * cos + (y - cy) * sin) / rx
  const v = ((y - cy) * cos - (x - cx) * sin) / ry
  return (Math.hypot(u, v) - 1) * Math.min(rx, ry)
}

/** Distance to a convex polygon given clockwise on screen, negative inside. */
function polygon(x: number, y: number, points: readonly Point[]): number {
  let distance = -Infinity
  points.forEach(([ax, ay], index) => {
    const [bx, by] = points[(index + 1) % points.length]!
    const length = Math.hypot(bx - ax, by - ay)
    distance = Math.max(distance, ((x - ax) * (by - ay) - (y - ay) * (bx - ax)) / length)
  })
  return distance
}

function blend(a: number, b: number, softness: number): number {
  const mix = clamp(0.5 + (0.5 * (b - a)) / softness)
  return b + (a - b) * mix - softness * mix * (1 - mix)
}

function letterTone(x: number, y: number, letter: Letter, line: number): number | null {
  const dx = x - letter.center[0]
  const dy = y - letter.center[1]
  const cos = Math.cos(letter.angle)
  const sin = Math.sin(letter.angle)
  const u = dx * cos + dy * sin
  const v = dy * cos - dx * sin
  const edge = Math.max(Math.abs(u) - LETTER_WIDTH, Math.abs(v) - LETTER_HEIGHT)
  if (edge > 0) return null
  if (edge > -line) return 0
  const flap = segment(Math.abs(u), v, [LETTER_WIDTH, -LETTER_HEIGHT], [0, 0.05])
  if (flap < line * 0.55) return 0
  const underFlap = v > 0.05 - (Math.abs(u) / LETTER_WIDTH) * (LETTER_HEIGHT + 0.05)
  // A soft shadow below the flap and towards the lower edge.
  return letter.tone - (underFlap ? 0.1 + 0.5 * clamp(0.16 - flap * 1.6) + 0.35 * clamp(v / LETTER_HEIGHT) ** 2 : 0)
}

function birdTone(x: number, y: number, line: number, blink: boolean): number | null {
  const beak = polygon(x, y, [[-0.47, -0.4], [-0.45, -0.26], [-0.635, -0.3]])
  const tail = polygon(x, y, [[0.34, -0.06], [0.86, -0.36], [0.92, -0.22], [0.42, 0.18]])
  const body = blend(
    ellipse(x, y, [0.06, 0.06], 0.46, 0.31, -0.16),
    ellipse(x, y, [-0.31, -0.33], 0.19, 0.18, 0),
    0.2
  )
  if (body > 0) {
    if (beak < 0) return beak > -line ? 0 : 0.45
    if (tail < 0) return tail > -line ? 0 : 0.3 - 0.35 * (x - 0.6)
    return null
  }
  if (body > -line) return 0

  const [eyeX, eyeY] = EYE
  if (blink) {
    if (Math.abs(x - eyeX) < 0.04 && Math.abs(y - eyeY) < line * 0.6) return 0
  } else {
    if (Math.hypot(x - eyeX + 0.012, y - eyeY + 0.012) < 0.011) return 1
    if (Math.hypot(x - eyeX, y - eyeY) < 0.034) return 0
  }

  // The wing is round at the shoulder and narrows to a tip above the tail.
  const wing = segment(x, y, [0.04, 0.01], [0.52, -0.05]) - (0.165 - 0.27 * clamp(x - 0.04))
  if (wing < 0) {
    if (wing > -line) return 0
    const feather = Math.min(...FEATHERS.map(([from, to]) => segment(x, y, from, to)))
    return feather < line * 0.5 ? 0.02 : clamp(0.5 - 0.5 * (x - 0.1) - 0.35 * y)
  }
  // Light falls from the upper left, and the breast is pale.
  return clamp(0.8 - 0.42 * (x + 0.25) - 0.55 * Math.max(0, y + 0.02) + 0.9 * Math.min(0, body + 0.1))
}

/** The picture at a point; x and y run from about -1 to 1 and `line` is the width of an outline. */
export function nestDot(x: number, y: number, line: number, blink = false): Dot {
  let tone: number | null = null
  for (const letter of FRONT) tone ??= letterTone(x, y, letter, line)
  tone ??= birdTone(x, y, line, blink)
  for (const letter of BACK) tone ??= letterTone(x, y, letter, line)
  if (tone !== null) return { tone, accent: 0 }
  const distance = Math.hypot(x - SUN[0], y - SUN[1])
  return { tone: null, accent: distance < SUN_RADIUS ? clamp(0.95 - 0.62 * (y - SUN[1] + SUN_RADIUS)) : 0 }
}
