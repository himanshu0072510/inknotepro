import { useState } from 'react'
import { formatBytes, type StorageBreakdown, type StorageUsage } from '../store/storage'
import { Modal } from './Modals'

export interface StoragePanelProps {
  data: {
    usage: StorageUsage | null
    breakdown: StorageBreakdown | null
    persistSupported: boolean
  } | null
  onClose: () => void
  onPersistenceToggle: () => Promise<void>
  onDropPdf: (nb: { id: string; title: string }) => void
}

/**
 * What the browser is holding for this library, and the one way to make it smaller: a stored
 * PDF can go while the notebook and its ink stay. The report can be copied out for a bug
 * report, in the same spirit as the crash screen.
 */
export default function StoragePanel({ data, onClose, onPersistenceToggle, onDropPdf }: StoragePanelProps) {
  const [copied, setCopied] = useState(false)

  if (!data) {
    return (
      <Modal title="Storage" onClose={onClose}>
        <p className="storage-loading">Reading what this device is holding…</p>
        <div className="modal-actions">
          <button className="pill-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </Modal>
    )
  }

  const { usage, breakdown, persistSupported } = data
  if (!usage?.supported) {
    return (
      <Modal title="Storage" onClose={onClose}>
        <p>This browser does not report how much room the library takes on the device.</p>
        <div className="modal-actions">
          <button className="pill-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </Modal>
    )
  }

  const fraction = usage.quota > 0 ? Math.min(usage.usage / usage.quota, 1) : 0
  const level = fraction > 0.9 ? 'high' : fraction > 0.75 ? 'warn' : 'ok'

  const copyReport = () => {
    const lines = [
      'InkNote storage report',
      `Usage: ${formatBytes(usage.usage)} of ${formatBytes(usage.quota)} (${Math.round(fraction * 100)}%)`,
      `Kept on this device: ${usage.persisted ? 'yes' : 'no'}`,
      breakdown ? `Notebooks: ${breakdown.notebookCount}` : '',
      breakdown ? `Pages: ${breakdown.pageCount}` : '',
      breakdown ? `PDF data: ${formatBytes(breakdown.pdfBytes)}` : '',
      breakdown ? `Picture data: ${formatBytes(breakdown.imageBytes)}` : '',
      breakdown ? `Page data (ink): ${formatBytes(breakdown.pageBytes)}` : '',
      breakdown ? `Metadata: ${formatBytes(breakdown.metaBytes)}` : '',
      breakdown ? `Database schema: v${breakdown.schema.version}` : '',
    ].filter(Boolean)
    void navigator.clipboard
      ?.writeText(lines.join('\n'))
      .then(() => setCopied(true), () => setCopied(false))
  }

  return (
    <Modal title="Storage" onClose={onClose}>
      <div className="storage-usage">
        <div className="usage-bar" aria-hidden="true">
          <div className={`usage-fill ${level}`} style={{ width: `${fraction * 100}%` }} />
        </div>
        <div className="usage-text">
          {formatBytes(usage.usage)} of {formatBytes(usage.quota)} used ({Math.round(fraction * 100)}%)
        </div>
        <div className="info-row">
          <span>Kept on this device:</span>
          <span>{usage.persisted ? 'yes' : 'no — the browser may clear it under pressure'}</span>
        </div>
        {persistSupported && !usage.persisted && (
          <button className="pill-btn" onClick={() => void onPersistenceToggle()}>
            Ask the browser to keep it
          </button>
        )}
      </div>

      {breakdown && (
        <>
          <h3 className="storage-heading">What is using space</h3>
          <div className="info-row">
            <span>Notebooks:</span>
            <span>{breakdown.notebookCount}</span>
          </div>
          <div className="info-row">
            <span>Pages:</span>
            <span>{breakdown.pageCount}</span>
          </div>
          <div className="info-row">
            <span>PDF data:</span>
            <span>{formatBytes(breakdown.pdfBytes)}</span>
          </div>
          <div className="info-row">
            <span>Picture data:</span>
            <span>{formatBytes(breakdown.imageBytes)}</span>
          </div>
          <div className="info-row">
            <span>Page data (ink):</span>
            <span>{formatBytes(breakdown.pageBytes)}</span>
          </div>
          <div className="info-row">
            <span>Metadata:</span>
            <span>{formatBytes(breakdown.metaBytes)}</span>
          </div>
          <div className="info-row">
            <span>Database schema:</span>
            <span title={breakdown.schema.steps.map((s) => `v${s.version}: ${s.note}`).join('\n')}>
              v{breakdown.schema.version} of {breakdown.schema.steps.length} migrations
            </span>
          </div>

          {breakdown.heaviest.length > 0 && (
            <>
              <h3 className="storage-heading">Largest notebooks</h3>
              <div className="heaviest-list">
                {breakdown.heaviest.map((nb) => (
                  <div key={nb.id} className="heaviest-item">
                    <div className="heaviest-title">{nb.title}</div>
                    <div className="heaviest-details">
                      {nb.pages} page{nb.pages !== 1 ? 's' : ''} · {formatBytes(nb.pdfBytes)} PDF ·{' '}
                      {nb.imageBytes > 0 ? `${formatBytes(nb.imageBytes)} pictures · ` : ''}
                      {formatBytes(nb.pageBytes)} ink
                    </div>
                    {nb.pdfBytes > 0 && (
                      <button className="pill-btn danger" onClick={() => onDropPdf({ id: nb.id, title: nb.title })}>
                        Drop PDF copy
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      <div className="modal-actions">
        <button className="pill-btn" onClick={copyReport}>
          {copied ? 'Copied!' : 'Copy report'}
        </button>
        <button className="pill-btn primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  )
}
