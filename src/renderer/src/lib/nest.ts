/**
 * The picture of the first-run screen and the empty reading pane: an hornero (Furnarius rufus, the
 * national bird of Argentina) on a nest of sticks that is full of letters.
 *
 * It is pixel art, and this file is the source. Every character below is one pixel, '.' is empty, and
 * PALETTE says what the others are, so edit the picture here. Nest.tsx enlarges it by whole numbers.
 */

/** Width and height of the picture in pixels. */
export const SIZE = 78

export interface Paint {
  /** Undefined is the egg color of the style sheet. */
  color?: string
  /** 0 is dark and 1 is light, for when the system allows only its own colors. */
  tone: 0 | 1
}

export const PALETTE: Record<string, Paint> = {
  // Feathers from dark to light: back, wing and tail, then throat and belly.
  d: { color: '#5e2a24', tone: 0 },
  b: { color: '#8f4326', tone: 0 },
  r: { color: '#b95c2c', tone: 1 },
  o: { color: '#dc8038', tone: 1 },
  t: { color: '#b57f5c', tone: 0 },
  u: { color: '#dfae7a', tone: 1 },
  v: { color: '#f3d6a6', tone: 1 },
  w: { color: '#fff5e0', tone: 1 },
  // Eye, bill and legs.
  e: { color: '#1d1119', tone: 0 },
  W: { color: '#ffffff', tone: 1 },
  g: { color: '#58444b', tone: 0 },
  h: { color: '#a98a7a', tone: 1 },
  l: { color: '#6d4740', tone: 0 },
  m: { color: '#b98a74', tone: 1 },
  // Wood: the gaps, brown sticks and weathered gray sticks.
  1: { color: '#2f1f22', tone: 0 },
  2: { color: '#54382f', tone: 0 },
  3: { color: '#80583a', tone: 0 },
  4: { color: '#ab7d4b', tone: 1 },
  5: { color: '#d6ae6e', tone: 1 },
  6: { color: '#4d4341', tone: 0 },
  7: { color: '#7b6b5c', tone: 0 },
  8: { color: '#ab9a80', tone: 1 },
  // Letters: paper, its shaded side, the lines, and the seal, which has the color of the sun.
  P: { color: '#fffaf0', tone: 1 },
  Q: { color: '#d3d3e0', tone: 1 },
  L: { color: '#5f6484', tone: 0 },
  S: { tone: 0 }
}

interface Sprite {
  x: number
  y: number
  rows: readonly string[]
}

const BIRD: Sprite = { x: 0, y: 4, rows: [
  '..........................ddddddd.............................................',
  '........................ddrrooorrdd...........................................',
  '.......................drroooorrrrbdd.........................................',
  '......................drrooorrrrrrrbbd........................................',
  '.....................drroorrrrrrrrrbbbd.......................................',
  '.....................drrrrrrrrrrrrrbbbd.......................................',
  '....................drrreerrrrrrrrrbbbbd......................................',
  '.................gggdrreWeerrrrrrrrbbbbd......................................',
  '..............ggggggdrreeeerrrrrrrbbbbbd......................................',
  '.............ggghhhhdrrreerrrrrrrbbbbbbd......................................',
  '............gg......wvrrrrrrrrrbbbbbbbbd......................................',
  '....................wwwvvrrrrrbbbbbbbbd.......................................',
  '....................vwwwwvvurrbbbbbbbbbd......................................',
  '....................vwwwwwvvuurrbbbbbbbbd.....................................',
  '...................uvwwwwwvvuuurrrrbbbbbbd....................................',
  '...................uvwwwwvvvuuuurrrrrrbbbbd...................................',
  '..................uvvwwwvvuvuuutrrrrrrrbbbbd..................................',
  '..................uvvvwvvvuuuuutdrrooorrrbbbd.................................',
  '..................uvvvvvvuuuuuutdrroooorrrrbbbd...............................',
  '.................tuvvvvuuuuuuutdroooorrrrrrbbbd...............................',
  '.................tuvvvvuuuuuuutdrooorrrrrrrrbbbd..............................',
  '.................tuvvvuuuuuuuutdrrorrrrrrrrrrbbbd.............................',
  '.................tuuvvuuuuuuuuttdrrrrrbrrrrrrrbbbd............................',
  '.................tuuvuuuuuuuuuttdbrrrbbrrrrrrrrbbbd...........................',
  '..................tuuuuuuuuuuuuttdbrrrbbbrrrrbrrrbbbd.........................',
  '..................tuuuuuuuuuuuuttddbbbddbbrrbbrrrbbbd.........................',
  '..................ttuuuuuuuuuuuuttddbbbddbbbbdbrrrbbbd........................',
  '...................tuuuuuuuuuuuuuttddddbbbdbbbddbrrbbrod......................',
  '...................ttuuuuuuuuuuuuutttddddbbddbbbddbbdrood.....................',
  '....................ttuuuuuuuuuuuuuutttttddddddbbbddddrooood..................',
  '.....................ttuuuuuuuuuuuuuttttttttddddddbrrooooo....................',
  '......................tttuuuuuuuuuuutttttttt.....dbrrrooooo...................',
  '.......................ttttuuuuuuuuuttttttt.......dbrrrroooood................',
  '.........................ttttttttttttttt............dbbrrroooood..............',
  '............................mltttttml.................ddbrrrooood.............',
  '............................ml.....ml....................ddbrrrood............',
  '............................ml.....ml.......................ddddd.............',
  '............................ml.....ml.........................................',
  '............................ml.....ml.........................................',
  '..........................mmmmm..mmmmm........................................',
  '.........................mm.m.m.mm.m.m........................................'
] }

const NEST: Sprite = { x: 0, y: 31, rows: [
  '........................LL....................................................',
  '....................LLLLLL....................................................',
  '................LLLLPPPLQL..............................LLL...................',
  '............LLLLPPPPPPLQQL..............................LLPLLLL...............',
  '........LLLLPPPPPPPPPLPQQL..............................LPLPPPPLLLL...........',
  '.....LLLPPPPPPPPPPPPLPPQQL..............................LPPLPPPPPPPLLLL.......',
  '.....LLLPPPPPPPPPPPLPPPQQL..............................LPPPLPPPPPPPPPPLLL....',
  '.....LPPLLPPPPPPPPLPPPPQQL..............................LPPPPLPPPPPPPPPQLL....',
  '.....LPPPPLLPPPPPLPPPPPQQL..............................LPPPPLPPPPPPPPLLQL....',
  '.....LPPPPPPLLSSSPPPPPPQQL4333444444443.................LPPPPPLPPPPPPLPQQL....',
  '.....LPPPPPPPPSSSPPPPPPQQL333333333333333444444443334444LPPPPPPLPPPPLPPQQL....',
  '.....LPPPPPPPPSSSPPPPPPQQL888887778888888877788888888777LPPPPPPPSSSLPPPQQL4444',
  '5555.LPPPPPPPPPPPPPPPPPQQL777777777777777777777777777777LPPPPPPPSSS33344443333',
  '44445555444PPPPPPPPPQQQQLL666666666666666666666666666666LPPP444444433333332222',
  '333344444445555555555555777771111111111111111111111114443334333333322222221111',
  '11113333333444477777777766666555555554445555555544444333333322222221111111....',
  '...811111177777666666666111114444444444444444444444555555554445111111111555...',
  '...777888866666111111111111113333333333333333333333444444444444132115555444...',
  '...666777711111431111111113331111111111111111111111333333333333544454444333...',
  '...111666677777888811111111111111333311111111111111111111111111444443333111...',
  '......111166666777788877111111LLP1111LLLLLLL111111111144555444433333111111....',
  '......111111111666677777788811LPLPPPPPPPPPPPLLLLL155544444433331111111111444..',
  '.....55511111111111666667777888PPLPPPPPPPPPPPPL55544443333311111111114444333..',
  '.....44455555411114111116666777PPPLLPPPPPPPPPLQ44433331111111321433343333222..',
  '.....33344444444555431111111666PPPPPLPPPPPPLLPQ33311111411144444333332222111..',
  '.....11133333344444555554111111PPPPPPLPPPPLPPPQ11111144334433333222221111.....',
  '........1111113333344444444555LPPPPPPPSSSLPPPPQQL14443313332222211111888...77.',
  '.........444111111133333344444LPPPPPPPSSSPPPPPQQL44331122221155118888777.7766.',
  '.........333444441111111133333LPPPPPPPSSSPPPPPQ443311221115554478777767776611.',
  '.........222333333884443111111LPPPPPPPPPPPPPP443311111155544433776677766611...',
  '.........111222223778884314411LQQQQPPPPPPPP443311117444444333116677666111.....',
  '............111112667778887333LLLLLQQQ3QQ443311QL855444333111177766111........',
  '..............555111666777777833344L332443311QQ55544333111117766611...........',
  '..............44455511166667778883332443311755544433111321456611133...........',
  '..............33344444411116667773224331144444433311553214441133111...........',
  '..............11133333444441116332113115544433311155443213331111..............',
  '.................111113333343132216615444333111444443321111111................',
  '....................11111113332111114433311111133333132144411.................',
  '....................888811332211333433111643333111113214333...................',
  '....................777783221131554411431131111455533333222...................',
  '....................666672117777444333311113333344422222111...................',
  '....................111161666666333111133331111133311111......................',
  '........................11113444111333222222111111177.........................',
  '............................3333222222111111666677777.........................',
  '............................2222111111..1111111166666.........................',
  '............................1111................11111.........................'
] }

/** The closed eye, drawn over the open one. */
export const BLINK = { x: 23, y: 10, rows: [
  'rrrr',
  'rrrr',
  'errb',
  'reer'
] } satisfies Sprite

const at = ({ x, y, rows }: Sprite, column: number, row: number): string => rows[row - y]?.[column - x] ?? '.'

/** The sun sets in three bands of an ordered 2x2 pattern, in pixels of the same size as all others. */
function isSun(x: number, y: number): boolean {
  if (Math.hypot(x - 38.5, y - 35) > 33.5) return false
  const amount = y < 32 ? 4 : y < 38 ? 3 : y < 44 ? 2 : 1
  return [0, 2, 3, 1][(y & 1) * 2 + (x & 1)]! < amount
}

/** The key into PALETTE for a pixel of the picture, or null where it is empty. */
export function nestPixel(x: number, y: number, blink = false): string | null {
  for (const sprite of blink ? [BLINK, BIRD, NEST] : [BIRD, NEST]) {
    const key = at(sprite, x, y)
    if (key !== '.') return key
  }
  return isSun(x, y) ? 'S' : null
}
