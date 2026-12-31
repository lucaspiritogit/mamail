/**
 * The dithered picture: an hornero (Furnarius rufus, the national bird of Argentina) standing on its
 * clay-oven nest, which is full of letters, in front of a pale sun. It is computed instead of stored,
 * so it is sharp at every size, display scale and color theme.
 */

/** `paper` is empty; `dark` and `light` are the ink and the paper, whichever way round the theme has them. */
export type Color = 'paper' | 'dark' | 'light' | 'egg' | 'brown' | 'rufous' | 'buff' | 'clay'

/** A dot has the color `to` in the given share of the dither pattern and `from` in the rest. */
export interface Dot {
  from: Color
  to: Color
  amount: number
}

type Point = readonly [x: number, y: number]

interface Shape {
  points: Point[]
  left: number
  top: number
  right: number
  bottom: number
}

interface Letter {
  center: Point
  angle: number
  /** Shade of the paper; letters further back are darker. */
  tone: number
  scale: number
}

const LETTER_WIDTH = 0.3
const LETTER_HEIGHT = 0.195
/** From front to back. */
const FRONT: Letter[] = [
  { center: [-0.56, 0.72], angle: 0.12, tone: 0.98, scale: 1 },
  { center: [0.63, 0.73], angle: -0.14, tone: 0.92, scale: 1 }
]
const BACK: Letter[] = [
  { center: [-0.61, 0.57], angle: -0.42, tone: 0.72, scale: 1 },
  { center: [0.62, 0.57], angle: 0.4, tone: 0.66, scale: 1 }
]
/** This one waits in the entrance of the nest. */
const POSTED: Letter = { center: [0.05, 0.71], angle: -0.16, tone: 1, scale: 0.72 }

/** The bird has its own coordinates: this is where their origin is in the picture, and their scale. */
const BIRD: Point = [-0.03, 0.1]
const BIRD_SCALE = 1.15
const BIRD_EYE: Point = [-0.262, -0.8]
const EYE_RADIUS = 0.033
export const EYE: Point = [BIRD[0] + BIRD_EYE[0] * BIRD_SCALE, BIRD[1] + BIRD_EYE[1] * BIRD_SCALE]

const BODY = outline([
  [-0.39, -0.79], [-0.35, -0.875], [-0.26, -0.925], [-0.155, -0.905], [-0.085, -0.825], [-0.055, -0.715],
  [0.02, -0.61], [0.15, -0.475], [0.28, -0.32], [0.38, -0.19], [0.32, -0.155], [0.2, -0.125], [0.06, -0.112],
  [-0.1, -0.15], [-0.24, -0.245], [-0.335, -0.38], [-0.36, -0.52], [-0.335, -0.64], [-0.37, -0.72]
])
const WING = outline([
  [-0.1, -0.56], [0.03, -0.535], [0.15, -0.425], [0.29, -0.27], [0.45, -0.07], [0.3, -0.145], [0.12, -0.205],
  [-0.05, -0.285], [-0.155, -0.39], [-0.165, -0.5]
])
const TAIL: Point[] = [[0.33, -0.25], [0.79, 0.045], [0.81, 0.11], [0.75, 0.16], [0.29, -0.13]]
const BILL: Point[] = [[-0.36, -0.765], [-0.45, -0.772], [-0.53, -0.764], [-0.6, -0.742]]
const LEGS: [hip: Point, ankle: Point, foot: Point][] = [
  [[-0.01, -0.17], [0.045, -0.075], [-0.04, 0.062]],
  [[0.15, -0.15], [0.205, -0.065], [0.13, 0.062]]
]
const FEATHERS: Point[][] = [
  [[0.0, -0.36], [0.2, -0.26], [0.38, -0.12]],
  [[0.06, -0.44], [0.2, -0.34], [0.34, -0.19]]
]
/** Far enough to the left that the dark bill is in front of it, which matters on dark paper. */
const SUN: Point = [-0.085, -0.17]
const SUN_RADIUS = 0.92

const clamp = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)
/** Math.hypot is many times slower, and this runs for every dot. */
const length = (x: number, y: number): number => Math.sqrt(x * x + y * y)

/** A color between neighbors of the ramp, for a tone from 0 to 1. */
function shade(ramp: readonly Color[], tone: number): Dot {
  const position = clamp(tone) * (ramp.length - 1)
  const index = Math.min(ramp.length - 2, Math.floor(position))
  return { from: ramp[index]!, to: ramp[index + 1]!, amount: position - index }
}

const solid = (color: Color): Dot => ({ from: color, to: color, amount: 0 })
const DARK = solid('dark')
const LETTER_RAMP: Color[] = ['dark', 'light']
const BROWN_RAMP: Color[] = ['dark', 'brown', 'rufous']
const BREAST_RAMP: Color[] = ['rufous', 'buff', 'light']
const NEST_RAMP: Color[] = ['dark', 'clay', 'light']

/** A smooth closed curve through the points (Catmull-Rom), as a polygon with its bounds. */
function outline(knots: readonly Point[]): Shape {
  const points: Point[] = []
  const at = (index: number): Point => knots[(index + knots.length) % knots.length]!
  for (let index = 0; index < knots.length; index++) {
    const [a, b, c, d] = [at(index - 1), at(index), at(index + 1), at(index + 2)]
    for (let step = 0; step < 4; step++) {
      const t = step / 4
      const curve = (axis: 0 | 1): number =>
        b[axis] + 0.5 * t * (c[axis] - a[axis] + t * (2 * a[axis] - 5 * b[axis] + 4 * c[axis] - d[axis] + t * (3 * (b[axis] - c[axis]) + d[axis] - a[axis])))
      points.push([curve(0), curve(1)])
    }
  }
  const xs = points.map(([x]) => x)
  const ys = points.map(([, y]) => y)
  return { points, left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
}

/** Distance to the edge of a shape, negative inside. Points outside its bounds are only known to be outside. */
function distanceTo(x: number, y: number, { points, left, top, right, bottom }: Shape): number {
  if (x < left || x > right || y < top || y > bottom) return Infinity
  let nearest = Infinity
  let inside = false
  let ax = points[points.length - 1]![0]
  let ay = points[points.length - 1]![1]
  for (let index = 0; index < points.length; index++) {
    const bx = points[index]![0]
    const by = points[index]![1]
    const dx = bx - ax
    const dy = by - ay
    const along = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))
    const offX = x - ax - along * dx
    const offY = y - ay - along * dy
    nearest = Math.min(nearest, offX * offX + offY * offY)
    if (ay > y !== by > y && x < ax + ((y - ay) * dx) / dy) inside = !inside
    ax = bx
    ay = by
  }
  return inside ? -Math.sqrt(nearest) : Math.sqrt(nearest)
}

function segment(x: number, y: number, [ax, ay]: Point, [bx, by]: Point): number {
  const dx = bx - ax
  const dy = by - ay
  const along = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))
  return length(x - ax - along * dx, y - ay - along * dy)
}

/** Distance to a line through the points. */
function path(x: number, y: number, points: readonly Point[]): number {
  let distance = Infinity
  for (let index = 1; index < points.length; index++) {
    distance = Math.min(distance, segment(x, y, points[index - 1]!, points[index]!))
  }
  return distance
}

/** Distance to a convex polygon given clockwise on screen, negative inside. */
function polygon(x: number, y: number, points: readonly Point[]): number {
  let distance = -Infinity
  points.forEach(([ax, ay], index) => {
    const [bx, by] = points[(index + 1) % points.length]!
    distance = Math.max(distance, ((x - ax) * (by - ay) - (y - ay) * (bx - ax)) / length(bx - ax, by - ay))
  })
  return distance
}

function letterDot(x: number, y: number, letter: Letter, width: number): Dot | null {
  const line = width / letter.scale
  const dx = (x - letter.center[0]) / letter.scale
  const dy = (y - letter.center[1]) / letter.scale
  const cos = Math.cos(letter.angle)
  const sin = Math.sin(letter.angle)
  const u = dx * cos + dy * sin
  const v = dy * cos - dx * sin
  const edge = Math.max(Math.abs(u) - LETTER_WIDTH, Math.abs(v) - LETTER_HEIGHT)
  if (edge > 0) return null
  if (edge > -line) return DARK
  const flap = segment(Math.abs(u), v, [LETTER_WIDTH, -LETTER_HEIGHT], [0, 0.04])
  if (flap < line * 0.55) return DARK
  const underFlap = v > 0.04 - (Math.abs(u) / LETTER_WIDTH) * (LETTER_HEIGHT + 0.04)
  // A soft shadow below the flap and towards the lower edge.
  return shade(LETTER_RAMP, letter.tone - (underFlap ? 0.08 + 0.5 * clamp(0.14 - flap * 2) + 0.25 * clamp(v / LETTER_HEIGHT) ** 2 : 0))
}

function billDot(x: number, y: number, line: number): Dot | null {
  if (x > -0.34 || x < -0.63 || y < -0.82 || y > -0.7) return null
  const along = clamp((-0.36 - x) / 0.24)
  const distance = path(x, y, BILL) - Math.max(line * 0.6, 0.036 * (1 - along) ** 0.7)
  if (distance > 0) return null
  // The base of the lower half is pale.
  return y > -0.766 && along < 0.5 && distance < -line * 0.8 ? solid('buff') : DARK
}

function legDot(x: number, y: number, line: number): Dot | null {
  if (x < -0.18 || x > 0.27 || y < -0.18 || y > 0.13) return null
  for (const [hip, ankle, foot] of LEGS) {
    const thigh = segment(x, y, hip, ankle) - 0.055 * clamp((ankle[1] - y) / 0.09)
    if (thigh < 0) return thigh > -line ? DARK : shade(BREAST_RAMP, 0.45)
    const [footX, footY] = foot
    const bone = Math.min(
      segment(x, y, ankle, foot) - 0.006,
      segment(x, y, foot, [footX - 0.08, footY + 0.014]),
      segment(x, y, foot, [footX - 0.045, footY + 0.045]),
      segment(x, y, foot, [footX + 0.035, footY + 0.016])
    )
    if (bone < line * 0.45) return solid('clay')
    if (bone < line * 1.3) return DARK
  }
  return null
}

function birdDot(x: number, y: number, line: number, blink: boolean): Dot | null {
  if (x < -0.63 || x > 0.83 || y < -0.94 || y > 0.17) return null
  const wing = distanceTo(x, y, WING)
  if (wing < 0) {
    if (wing > -line) return DARK
    if (Math.min(path(x, y, FEATHERS[0]!), path(x, y, FEATHERS[1]!)) < line * 0.5) return DARK
    // The flight feathers along the lower edge are darker than the coverts.
    const flight = y > -0.36 + 0.62 * x
    return shade(BROWN_RAMP, flight ? 0.32 : 0.78 - 0.45 * (x + 0.15))
  }
  const body = distanceTo(x, y, BODY)
  if (body < 0) {
    if (body > -line) return DARK
    const [eyeX, eyeY] = BIRD_EYE
    if (blink) {
      if (Math.abs(x - eyeX) < EYE_RADIUS && Math.abs(y - eyeY) < line * 0.6) return DARK
    } else {
      if (length(x - eyeX + 0.011, y - eyeY + 0.011) < 0.01) return solid('light')
      const eye = length(x - eyeX, y - eyeY)
      // The iris is reddish brown, where there is room for it.
      if (eye < EYE_RADIUS) return line < 0.014 && eye > 0.014 && eye < 0.025 ? solid('brown') : DARK
    }
    // Above this line are the brown crown and back, below it the pale throat and breast.
    const border = x < -0.17 ? -0.75 + 0.4 * (x + 0.36) : Math.min(-0.674 + 2 * (x + 0.17), -0.5 + 0.78 * (x + 0.1))
    if (y < border) return shade(BROWN_RAMP, 0.66 - 0.3 * (x + 0.2) + 0.2 * clamp((-0.12 - x) / 0.12) * clamp((y + 0.82) / 0.05))
    const throat = clamp(1.1 - length(x + 0.33, y + 0.65) / 0.17)
    const belly = clamp((y + 0.34) / 0.22)
    return shade(BREAST_RAMP, 0.48 + 0.6 * throat + 0.36 * belly)
  }
  const bill = billDot(x, y, line)
  if (bill) return bill
  const tail = polygon(x, y, TAIL)
  if (tail < 0) {
    if (tail > -line || segment(x, y, [0.33, -0.17], [0.7, 0.068]) < line * 0.5) return DARK
    return shade(BROWN_RAMP, y > -0.17 + 0.64 * (x - 0.33) ? 0.88 : 1)
  }
  return legDot(x, y, line)
}

function domeDot(x: number, y: number, line: number): Dot | null {
  if (y > 0.92) return null
  const dome = length(x / 0.72, y < 0.72 ? (y - 0.72) / 0.57 : (y - 0.72) / 0.36) - 1
  if (dome > 0) return null
  if (dome * 0.6 > -line || y > 0.92 - line) return DARK
  // The entrance is a tall arch with a thick rim, and the wall behind it curls inwards.
  const high = Math.min(0, y - 0.58) / 0.25
  const hole = length((x - 0.05) / 0.23, high) - 1
  if (hole < 0 && y < 0.8) {
    if (hole * 0.23 > -line) return DARK
    const letter = letterDot(x, y, POSTED, line)
    if (letter) return letter
    const wall = length((x + 0.02) / 0.21, high) - 1
    return wall > 0 ? shade(NEST_RAMP, 0.36) : DARK
  }
  if (hole * 0.23 < 0.04 && y < 0.84) return shade(NEST_RAMP, 0.82)
  return shade(NEST_RAMP, 0.72 - 0.45 * (x + 0.3) - 0.3 * (y - 0.3))
}

/** The picture at a point; x and y run from about -1 to 1 and `line` is the width of an outline. */
export function nestDot(x: number, y: number, line: number, blink = false): Dot {
  for (const letter of FRONT) {
    const dot = letterDot(x, y, letter, line)
    if (dot) return dot
  }
  const front = birdDot((x - BIRD[0]) / BIRD_SCALE, (y - BIRD[1]) / BIRD_SCALE, line / BIRD_SCALE, blink) ?? domeDot(x, y, line)
  if (front) return front
  for (const letter of BACK) {
    const dot = letterDot(x, y, letter, line)
    if (dot) return dot
  }
  const distance = length(x - SUN[0], y - SUN[1])
  return { from: 'paper', to: 'egg', amount: distance < SUN_RADIUS ? clamp(0.95 - 0.62 * (y - SUN[1] + SUN_RADIUS)) : 0 }
}
