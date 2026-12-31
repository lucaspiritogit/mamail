import type { ServerSettings } from '@shared/types'

export interface ServerForm {
  host: string
  port: string
  secure: boolean
}

export function toForm(settings: ServerSettings | null, defaultPort: number): ServerForm {
  return settings
    ? { host: settings.host, port: String(settings.port), secure: settings.secure }
    : { host: '', port: String(defaultPort), secure: true }
}

export function toSettings(form: ServerForm): ServerSettings {
  return { host: form.host.trim(), port: Number(form.port), secure: form.secure }
}

/** Usual ports for sending, with TLS and with STARTTLS. */
export const SMTP_PORTS: [number, number] = [465, 587]

interface ServerFieldsProps {
  title: string
  /** Usual ports for TLS and for STARTTLS. */
  ports: [number, number]
  required?: boolean
  value: ServerForm
  disabled: boolean
  onChange: (value: ServerForm) => void
}

export function ServerFields({ title, ports, required = false, value, disabled, onChange }: ServerFieldsProps) {
  const setSecure = (secure: boolean): void => {
    const [from, to] = secure ? [ports[1], ports[0]] : ports
    onChange({ ...value, secure, port: value.port === String(from) ? String(to) : value.port })
  }
  return (
    <fieldset disabled={disabled}>
      <legend>{title}</legend>
      <label className="field">
        <span>Server</span>
        <input
          required={required} autoComplete="off" spellCheck={false} placeholder="mail.example.com"
          value={value.host} onChange={(event) => onChange({ ...value, host: event.target.value })}
        />
      </label>
      <div className="field-pair">
        <label className="field">
          <span>Port</span>
          <input
            type="number" min={1} max={65535} required={required || value.host.trim() !== ''}
            value={value.port} onChange={(event) => onChange({ ...value, port: event.target.value })}
          />
        </label>
        <label className="field">
          <span>Security</span>
          <select value={value.secure ? 'tls' : 'starttls'} onChange={(event) => setSecure(event.target.value === 'tls')}>
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </label>
      </div>
    </fieldset>
  )
}
