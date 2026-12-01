/**
 * Safe, zero-dependency Markdown renderer for cleaned GitHub release notes.
 * Renders headings, two-level bullet lists, paragraphs, **bold**, `code`,
 * and http(s) links without `dangerouslySetInnerHTML`.
 */
import type { ReactNode } from 'react'
import css from './updater-panel.module.css'

interface ListItem {
  text: string
  children: string[]
}

type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: ListItem[] }

const HEADING_RE = /^#{1,4}\s+(.+)$/
const TOP_BULLET_RE = /^[-*]\s+(.+)$/
const SUB_BULLET_RE = /^\s{2,}[-*]\s+(.+)$/
const INLINE_TOKEN_SOURCE =
  '\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)|`([^`\\n]+)`|\\*\\*([^\\n]+?)\\*\\*|(https?:\\/\\/[^\\s)<>]+)'

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth >= 4) return [text]
  const nodes: ReactNode[] = []
  let lastIndex = 0
  let matchIndex = 0
  const regex = new RegExp(INLINE_TOKEN_SOURCE, 'g')
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const key = `${keyPrefix}-${matchIndex}`
    matchIndex += 1
    if (match[1] !== undefined && match[2] !== undefined) {
      nodes.push(
        isSafeHttpUrl(match[2])
          ? <a key={key} className={css.mdLink} href={match[2]} target="_blank" rel="noreferrer">{match[1]}</a>
          : match[0],
      )
    } else if (match[3] !== undefined) {
      nodes.push(<code key={key} className={css.mdCode}>{match[3]}</code>)
    } else if (match[4] !== undefined) {
      nodes.push(
        <strong key={key} className={css.mdStrong}>
          {renderInline(match[4], `${key}-b`, depth + 1)}
        </strong>,
      )
    } else if (match[5] !== undefined) {
      nodes.push(
        isSafeHttpUrl(match[5])
          ? <a key={key} className={css.mdLink} href={match[5]} target="_blank" rel="noreferrer">{match[5]}</a>
          : match[5],
      )
    }
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const blocks: Block[] = []
  let currentList: ListItem[] | undefined
  let paragraphLines: string[] = []

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return
    blocks.push({ kind: 'paragraph', text: paragraphLines.join(' ').trim() })
    paragraphLines = []
  }

  const flushList = (): void => {
    if (currentList === undefined || currentList.length === 0) return
    blocks.push({ kind: 'list', items: currentList })
    currentList = undefined
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '') {
      flushParagraph()
      continue
    }

    const heading = HEADING_RE.exec(trimmed)
    if (heading !== null) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'heading', text: heading[1].trim() })
      continue
    }

    const subBullet = SUB_BULLET_RE.exec(rawLine)
    if (subBullet !== null && currentList !== undefined && currentList.length > 0) {
      flushParagraph()
      currentList[currentList.length - 1].children.push(subBullet[1].trim())
      continue
    }

    const topBullet = TOP_BULLET_RE.exec(trimmed)
    if (topBullet !== null) {
      flushParagraph()
      if (currentList === undefined) currentList = []
      currentList.push({ text: topBullet[1].trim(), children: [] })
      continue
    }

    // Indented continuation line inside an active list item.
    if (/^\s{2,}/.test(rawLine) && currentList !== undefined && currentList.length > 0) {
      const last = currentList[currentList.length - 1]
      if (last.children.length > 0) {
        const lastIdx = last.children.length - 1
        last.children[lastIdx] = `${last.children[lastIdx]} ${trimmed}`
      } else {
        last.text = `${last.text} ${trimmed}`
      }
      continue
    }

    flushList()
    paragraphLines.push(trimmed)
  }

  flushParagraph()
  flushList()
  return blocks
}

export interface ReleaseNotesViewProps {
  markdown: string
}

export function ReleaseNotesView({ markdown }: ReleaseNotesViewProps) {
  const blocks = parseBlocks(markdown)
  return (
    <div className={css.mdRoot}>
      {blocks.map((block, index) => {
        if (block.kind === 'heading') {
          return (
            <h4 key={`b-${index}`} className={css.mdHeading}>
              {renderInline(block.text, `h-${index}`)}
            </h4>
          )
        }
        if (block.kind === 'paragraph') {
          return (
            <p key={`b-${index}`} className={css.mdParagraph}>
              {renderInline(block.text, `p-${index}`)}
            </p>
          )
        }
        return (
          <ul key={`b-${index}`} className={css.mdList}>
            {block.items.map((item, itemIdx) => (
              <li key={`i-${index}-${itemIdx}`} className={css.mdItem}>
                <span>{renderInline(item.text, `li-${index}-${itemIdx}`)}</span>
                {item.children.length > 0 && (
                  <ul className={css.mdSubList}>
                    {item.children.map((sub, subIdx) => (
                      <li key={`s-${index}-${itemIdx}-${subIdx}`} className={css.mdSubItem}>
                        {renderInline(sub, `sub-${index}-${itemIdx}-${subIdx}`)}
                      </li>
                    ))}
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
