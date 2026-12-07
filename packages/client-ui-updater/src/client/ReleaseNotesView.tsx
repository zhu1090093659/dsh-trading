/**
 * Safe zero-dependency Markdown renderer for cleaned GitHub release notes.
 */
import type { ReactNode } from 'react'
import css from './updater-panel.module.css'

interface ListItem { text: string; children: string[] }
type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: ListItem[] }

const HEADING_RE = /^#{1,4}\s+(.+)$/
const TOP_BULLET_RE = /^[-*]\s+(.+)$/
const SUB_BULLET_RE = /^\s{2,}[-*]\s+(.+)$/
const INLINE_RE_SRC = '\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)|`([^`\\n]+)`|\\*\\*([^\\n]+?)\\*\\*|(https?:\\/\\/[^\\s)<>]+)'

function isSafeHttpUrl(raw: string): boolean {
  try {
    const p = new URL(raw).protocol
    return p === 'https:' || p === 'http:'
  } catch {
    return false
  }
}

function renderInline(text: string, prefix: string, depth = 0): ReactNode[] {
  if (depth >= 4) return [text]
  const nodes: ReactNode[] = []
  const re = new RegExp(INLINE_RE_SRC, 'g')
  let last = 0
  let idx = 0
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index > last) nodes.push(text.slice(last, m.index))
    const key = `${prefix}-${idx++}`
    if (m[1] !== undefined && m[2] !== undefined) {
      nodes.push(isSafeHttpUrl(m[2]) ? <a key={key} className={css.mdLink} href={m[2]} target="_blank" rel="noreferrer">{m[1]}</a> : m[0])
    } else if (m[3] !== undefined) {
      nodes.push(<code key={key} className={css.mdCode}>{m[3]}</code>)
    } else if (m[4] !== undefined) {
      nodes.push(<strong key={key} className={css.mdStrong}>{renderInline(m[4], `${key}-b`, depth + 1)}</strong>)
    } else if (m[5] !== undefined) {
      nodes.push(isSafeHttpUrl(m[5]) ? <a key={key} className={css.mdLink} href={m[5]} target="_blank" rel="noreferrer">{m[5]}</a> : m[5])
    }
    last = m.index + m[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = []
  let list: ListItem[] | undefined
  let para: string[] = []
  const flushPara = () => { if (para.length) { blocks.push({ kind: 'paragraph', text: para.join(' ').trim() }); para = [] } }
  const flushList = () => { if (list?.length) { blocks.push({ kind: 'list', items: list }); list = undefined } }

  for (const raw of markdown.replaceAll('\r\n', '\n').split('\n')) {
    const t = raw.trim()
    if (!t) { flushPara(); continue }
    const h = HEADING_RE.exec(t)
    if (h) { flushPara(); flushList(); blocks.push({ kind: 'heading', text: h[1]!.trim() }); continue }
    const sub = SUB_BULLET_RE.exec(raw)
    if (sub && list?.length) { flushPara(); list[list.length - 1]!.children.push(sub[1]!.trim()); continue }
    const top = TOP_BULLET_RE.exec(t)
    if (top) { flushPara(); (list ??= []).push({ text: top[1]!.trim(), children: [] }); continue }
    if (/^\s{2,}/.test(raw) && list?.length) {
      const last = list[list.length - 1]!
      if (last.children.length) last.children[last.children.length - 1] += ` ${t}`
      else last.text += ` ${t}`
      continue
    }
    flushList()
    para.push(t)
  }
  flushPara()
  flushList()
  return blocks
}

export function ReleaseNotesView({ markdown }: { markdown: string }) {
  return (
    <div className={css.mdRoot}>
      {parseBlocks(markdown).map((b, i) => {
        if (b.kind === 'heading') return <h4 key={`b-${i}`} className={css.mdHeading}>{renderInline(b.text, `h-${i}`)}</h4>
        if (b.kind === 'paragraph') return <p key={`b-${i}`} className={css.mdParagraph}>{renderInline(b.text, `p-${i}`)}</p>
        return (
          <ul key={`b-${i}`} className={css.mdList}>
            {b.items.map((item, j) => (
              <li key={`i-${i}-${j}`} className={css.mdItem}>
                <span>{renderInline(item.text, `li-${i}-${j}`)}</span>
                {item.children.length > 0 && (
                  <ul className={css.mdSubList}>
                    {item.children.map((sub, k) => <li key={`s-${i}-${j}-${k}`} className={css.mdItem}>{renderInline(sub, `sub-${i}-${j}-${k}`)}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )
      })}
    </div>
  )
}
