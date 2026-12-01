/**
 * Extract clean human release notes from a GitHub Release markdown body.
 *
 * New releases built by `scripts/build-release-notes.mjs` wrap the actual
 * changelog inside explicit `dsh-release-notes` markers; legacy releases only
 * carried the unsigned-macOS installation blockquote (`xattr -cr ...`) plus a
 * `**Full Changelog**: ...` footer. Both cases are stripped down to pure
 * release notes (or `''` when nothing meaningful remains).
 */

const RELEASE_NOTES_BLOCK_RE = /<!--\s*dsh-release-notes:start\s*-->([\s\S]*?)<!--\s*dsh-release-notes:end\s*-->/
const INSTALL_NOTES_BLOCK_RE = /<!--\s*dsh-install-notes:start\s*-->[\s\S]*?<!--\s*dsh-install-notes:end\s*-->/g
const FULL_CHANGELOG_LINE_RE = /^\*\*Full Changelog\*\*:\s*https?:\/\/\S+\s*$/gm
const LEADING_NOTES_HEADING_RE = /^#{1,3}\s+(?:更新内容|更新说明|Release Notes|What's Changed)\s*(?:\n+|$)/i
const INSTALL_WARNING_RE = /macOS\s*首次打开被拦|xattr\s+-cr|SmartScreen/i

function stripLegacyInstallWarningBlocks(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.trimStart().startsWith('>')) {
      const start = i
      while (i < lines.length && (lines[i] ?? '').trimStart().startsWith('>')) i += 1
      const block = lines.slice(start, i).join('\n')
      if (INSTALL_WARNING_RE.test(block)) continue
      out.push(...lines.slice(start, i))
      continue
    }
    out.push(line)
    i += 1
  }
  return out.join('\n')
}

export function extractReleaseNotes(rawBody: string): string {
  const normalized = rawBody.replaceAll('\r\n', '\n')
  const marked = RELEASE_NOTES_BLOCK_RE.exec(normalized)
  let body = marked?.[1] !== undefined
    ? marked[1]
    : stripLegacyInstallWarningBlocks(normalized.replace(INSTALL_NOTES_BLOCK_RE, ''))

  body = body
    .replace(FULL_CHANGELOG_LINE_RE, '')
    .trim()
    .replace(LEADING_NOTES_HEADING_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return body
}
