import { useId } from 'react'

const LETTERS = {
  m: ['     ', '     ', '#### ', '# # #', '# # #', '# # #', '# # #'],
  a: ['    ', '    ', '### ', '   #', ' ###', '#  #', ' ###'],
  i: ['#', ' ', '#', '#', '#', '#', '#'],
  l: ['#', '#', '#', '#', '#', '#', '#']
}

const { path: PATH, width: WIDTH } = (() => {
  let path = ''
  let left = 0
  for (const letter of ['m', 'a', 'm', 'a', 'i', 'l'] as const) {
    const rows = LETTERS[letter]
    rows.forEach((row, y) => {
      for (const { index, 0: run } of row.matchAll(/#+/g)) path += `M${left + index} ${y}h${run.length}v1h-${run.length}z`
    })
    left += rows[0]!.length + 1
  }
  return { path, width: left - 1 }
})()

/** The name in square dots. `large` is for the welcome screen and adds a dithered shadow. */
export function Wordmark({ large = false }: { large?: boolean }) {
  const pattern = useId()
  const dots = large ? 4 : 1
  const extra = large ? 1 : 0
  return (
    <svg
      className="wordmark"
      viewBox={`0 0 ${WIDTH + extra} ${7 + extra}`}
      style={{ width: `calc(var(--dot) * ${(WIDTH + extra) * dots})`, height: `calc(var(--dot) * ${(7 + extra) * dots})` }}
      shapeRendering="crispEdges"
      // The welcome heading already says the name.
      {...(large ? { 'aria-hidden': true } : { role: 'img', 'aria-label': 'Mamail' })}
    >
      {large && (
        <>
          <pattern id={pattern} width="0.5" height="0.5" patternUnits="userSpaceOnUse">
            <path className="wordmark-shade" d="M0 0h.25v.25h-.25zM.25 .25h.25v.25h-.25z" />
          </pattern>
          <path d={PATH} transform="translate(1 1)" fill={`url(#${pattern})`} />
        </>
      )}
      <path d={PATH} fill="currentColor" />
    </svg>
  )
}
