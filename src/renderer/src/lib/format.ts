const DAY = 86_400_000

function startOfDay(time: number): number {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Short date for the list: time today, then "Yesterday", weekday, day and month, and finally the year. */
export function formatListDate(time: number, now: number, locale?: string): string {
  const date = new Date(time)
  // Rounding absorbs the 23 and 25 hour days around clock changes.
  const days = Math.round((startOfDay(now) - startOfDay(time)) / DAY)
  if (days === 0) return date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
  if (days === 1) return 'Yesterday'
  if (days > 1 && days < 7) return date.toLocaleDateString(locale, { weekday: 'long' })
  if (date.getFullYear() === new Date(now).getFullYear()) {
    return date.toLocaleDateString(locale, { day: 'numeric', month: 'short' })
  }
  return date.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatFullDate(time: number, locale?: string): string {
  return new Date(time).toLocaleString(locale, { dateStyle: 'full', timeStyle: 'short' })
}

export function formatAgo(time: number, now: number): string {
  const minutes = Math.floor((now - time) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hr ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Removes invisible direction controls that can disguise names such as "invoice_fdp.exe". */
export function cleanText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
}

export function senderName(message: { fromName: string; fromAddress: string }): string {
  return cleanText(message.fromName) || message.fromAddress || 'Unknown sender'
}
