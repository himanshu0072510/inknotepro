import { useEffect, useState } from 'react'
import { clearStorageError, currentHealth, onHealthChange, type HealthReport } from '../store/health'

/**
 * One banner for every failure that could lose work, wherever it came from: a debounced page
 * save, an import, a delete nobody awaited, an unhandled promise. It stays up until a write
 * succeeds again (the retry that landed clears it), and it names what was being written so the
 * reader can tell which notebook is at risk. The details are copyable, because a report the
 * reader cannot act on is only half a report.
 */
export default function StorageHealthBanner() {
  const [report, setReport] = useState<HealthReport | null>(currentHealth)
  const [copied, setCopied] = useState(false)

  useEffect(() => onHealthChange(setReport), [])
  useEffect(() => setCopied(false), [report?.id])

  if (!report) return null

  const title =
    report.what?.startsWith('saving') ? 'InkNote could not write to this device' : 'InkNote did not finish something'

  return (
    <div className="health-banner" role="alert" data-health={report.kind}>
      <div className="hb-text">
        <strong>{title}</strong>
        <span>{report.message}</span>
        <span className="hb-what">while {report.what}</span>
      </div>
      <button
        className="pill-btn"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(`${title}\n${report.message}\n${report.detail}\nwhile ${report.what}`)
            .catch(() => {})
          setCopied(true)
        }}
      >
        {copied ? 'Copied' : 'Copy details'}
      </button>
      <button className="hb-close" onClick={clearStorageError} title="Hide this message">
        ×
      </button>
    </div>
  )
}
