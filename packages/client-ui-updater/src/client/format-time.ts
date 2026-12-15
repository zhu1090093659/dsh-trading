/**
 * Local-timezone date/time formatters for the software-update panel.
 */

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Format an ISO timestamp in the user's local timezone as `YYYY-MM-DD HH:mm:ss`. */
export function formatLocalDateTime(iso: string | undefined): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso.slice(0, 19).replace('T', ' ')
  return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())} ${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}:${pad2(parsed.getSeconds())}`
}

/** Format an ISO timestamp in the user's local timezone as `YYYY-MM-DD`. */
export function formatLocalDay(iso: string | undefined): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`
}
