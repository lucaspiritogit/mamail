import type { SanitizedEmail } from './sanitize'

/**
 * NEVER add allow-scripts. allow-same-origin only lets the app attach link listeners from outside;
 * together with allow-scripts it would let an email run code inside the app.
 */
export const EMAIL_FRAME_SANDBOX = 'allow-same-origin'

export function emailCsp(allowRemote: boolean): string {
  return [
    "default-src 'none'",
    `img-src data:${allowRemote ? ' https:' : ''}`,
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}

const BASE_CSS = `
:root { color-scheme: only light; }
html { background: #fff; }
body { margin: 0; padding: 20px 24px; background: #fff; color: #1d2129;
  font: 14px/1.55 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; overflow-wrap: break-word; }
img { max-width: 100%; }
img:not([height]) { height: auto; }
a { color: #1f5fbf; }
pre { white-space: pre-wrap; }
blockquote { margin: 0 0 0 4px; padding-left: 12px; border-left: 2px solid #d5d9e0; }
:focus-visible { outline: 2px solid #1f5fbf; outline-offset: 2px; }
`

/** Builds the srcdoc. The CSP comes first so that it covers everything after it. */
export function buildEmailDocument(email: SanitizedEmail, allowRemote: boolean): string {
  return (
    '<!doctype html><html><head>' +
    `<meta http-equiv="Content-Security-Policy" content="${emailCsp(allowRemote)}">` +
    '<meta charset="utf-8">' +
    '<meta name="referrer" content="no-referrer">' +
    // Stops the browser from looking up link hosts before anyone clicks.
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    `<style>${BASE_CSS}</style><style>${email.css}</style>` +
    `</head><body${email.bodyAttributes}>${email.body}</body></html>`
  )
}
