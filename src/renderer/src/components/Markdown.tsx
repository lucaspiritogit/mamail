import { useMemo, type ReactNode } from 'react'
import { splitUrl } from '../lib/links'
import { parseMarkdown, type Block, type Inline } from '../lib/markdown'
import { SafeLink } from './SafeLink'

const MAX_TAIL = 48

/** Shows UNTRUSTED Markdown. Everything becomes React elements, so nothing in it can turn into HTML. */
export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return <div className="markdown">{blocks.map(renderBlock)}</div>
}

function renderBlock(block: Block, key: number): ReactNode {
  switch (block.kind) {
    case 'heading': {
      const Tag = block.level <= 1 ? 'h3' : block.level === 2 ? 'h4' : 'h5'
      return <Tag key={key}>{block.children.map(renderInline)}</Tag>
    }
    case 'paragraph': return <p key={key}>{block.children.map(renderInline)}</p>
    // Focusable so that the keyboard can scroll it.
    case 'code': return <pre key={key} tabIndex={0}>{block.text}</pre>
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={index}>{item.children.map(renderInline)}{item.list && renderBlock(item.list, 0)}</li>
      ))
      return block.ordered ? <ol key={key} start={block.start}>{items}</ol> : <ul key={key}>{items}</ul>
    }
  }
}

function renderInline(part: Inline, key: number): ReactNode {
  switch (part.kind) {
    case 'text': return part.text
    case 'code': return <code key={key}>{part.text}</code>
    case 'strong': return <strong key={key}>{part.children.map(renderInline)}</strong>
    case 'em': return <em key={key}>{part.children.map(renderInline)}</em>
    case 'link': return <RevealedLink key={key} url={part.url} label={part.label} />
  }
}

/** The text of a link can lie, so the real destination always stands next to it. */
function RevealedLink({ url, label }: { url: string; label: string }) {
  const { before, host, after } = splitUrl(url)
  const isSame = label === url || `${label}/` === url || `mailto:${label}` === url
  if (isSame) return <SafeLink url={url}>{label}</SafeLink>
  return (
    <>
      <SafeLink url={url}>{label}</SafeLink>
      <span className="link-target">
        {' ('}{before}<strong>{host}</strong>{after.length > MAX_TAIL ? `${after.slice(0, MAX_TAIL)}…` : after}{')'}
      </span>
    </>
  )
}
