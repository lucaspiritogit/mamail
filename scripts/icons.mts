/**
 * Draws the icon of the app, the browser tab and the installer: npm run icons.
 * The results are committed, so this only runs after a change to the picture.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { isDotSet } from '../src/renderer/src/lib/dither.ts'
import { nestDot, type Color } from '../src/renderer/src/lib/nest.ts'

const PUBLIC = join(import.meta.dirname, '../src/renderer/public')

const COLORS: Record<Color, string> = {
  paper: '#0b6674', egg: '#49b7c6', dark: '#16191b', light: '#ffffff',
  brown: '#8f4a2c', rufous: '#cf5a26', buff: '#e6bd8f', clay: '#b59b84'
}

/** Below 128 pixels the dithered hornero turns into noise, so small icons are this drawing. */
const SMALL = [
  '................',
  '......rrrrr.....',
  '.....rrrrrrr....',
  '....rrrrrrrrr...',
  '....rrwkrrrrr...',
  'kkkkrrkkrrrrr...',
  '.kkkrrrrrrrrr...',
  '....wwwrrrrrrr..',
  '....wwwwrrrrrr..',
  '....wwwwwrrrrrr.',
  '....wwwwbbbrrrr.',
  '....ffwbbbbbbrrr',
  '....fffbbbbbbbrr',
  '....fffbbbbbbbbr',
  '.....fffbbbbbbbb',
  '.....ffffbbbbbbb'
]
const LETTERS: Record<string, Color> = { '.': 'paper', r: 'rufous', b: 'brown', f: 'buff', k: 'dark', w: 'light' }

const smallDot = (column: number, row: number): Color => LETTERS[SMALL[row]![column]!]!

/** The head and breast of the bird on the start screen, 64 dots wide. */
function largeDot(column: number, row: number): Color {
  const at = (dot: number, center: number): number => center + ((dot + 0.5) / 32 - 1) * 0.46
  const { from, to, amount } = nestDot(at(column, -0.3), at(row, -0.66), 0.0216)
  return isDotSet(column, row, amount) ? to : from
}

/** Red, green, blue and alpha of every pixel. Sizes are multiples of the dots, so every dot stays sharp. */
function draw(size: number): Buffer {
  const dots = size < 128 ? 16 : 64
  const cell = size / dots
  if (!Number.isInteger(cell)) throw new Error(`${size} is not a multiple of ${dots}`)
  const pixels = Buffer.alloc(size * size * 4, 255)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const color = COLORS[(dots === 16 ? smallDot : largeDot)(Math.floor(x / cell), Math.floor(y / cell))]
      pixels.writeUIntBE(parseInt(color.slice(1), 16), (y * size + x) * 4, 3)
    }
  }
  return pixels
}

function png(size: number): Buffer {
  const pixels = draw(size)
  const rows = Array.from({ length: size }, (_, y) => [Buffer.from([0]), pixels.subarray(y * size * 4, (y + 1) * size * 4)])
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const result = Buffer.alloc(body.length + 8)
    result.writeUInt32BE(data.length)
    body.copy(result, 4)
    result.writeUInt32BE(crc32(body), body.length + 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 6], 8)
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows.flat()), { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ])
}

/** A bitmap as icons store it: from the bottom up, blue first, followed by an empty mask. */
function bitmap(size: number): Buffer {
  const pixels = draw(size)
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  const rows = Array.from({ length: size }, (_, y) =>
    Buffer.from(pixels.subarray((size - 1 - y) * size * 4, (size - y) * size * 4)))
  for (const row of rows) for (let x = 0; x < row.length; x += 4) row.set([row[x + 2]!, row[x + 1]!, row[x]!], x)
  return Buffer.concat([header, ...rows, Buffer.alloc(Math.ceil(size / 32) * 4 * size)])
}

function ico(sizes: number[]): Buffer {
  // Older tools read PNG only in the large sizes.
  const images = sizes.map((size) => (size < 128 ? bitmap(size) : png(size)))
  const header = Buffer.alloc(6 + 16 * sizes.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  sizes.forEach((size, index) => {
    const entry = 6 + 16 * index
    // 0 stands for 256.
    header.set([size % 256, size % 256], entry)
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(images[index]!.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += images[index]!.length
  })
  return Buffer.concat([header, ...images])
}

writeFileSync(join(PUBLIC, 'favicon.ico'), ico([16, 32, 48, 64, 128, 256]))
writeFileSync(join(PUBLIC, 'apple-touch-icon.png'), png(192))
