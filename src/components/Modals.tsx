import { useEffect, useRef, useState } from 'react'
import type { NotebookMeta, PaperSetup, PaperSizeId, TemplateId } from '../types'
import { paintTemplate } from '../ink/render'
import { DEFAULT_PAPER, DEFAULT_PAPER_COLOR, PAPER_COLORS, PAPER_SIZES, paperDims } from '../paper'
import { COVERS, COVER_KEYS, TEMPLATES } from '../covers'

export function Modal({
  title,
  children,
  onClose,
}: {
  title: string
  children: React.ReactNode
  onClose: () => void
}) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn small" onClick={onClose} title="Close">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

function TemplatePreview({
  template,
  size,
  landscape,
  color,
}: {
  template: TemplateId
  size: PaperSizeId
  landscape: boolean
  color: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    // the preview takes the aspect of the chosen paper, so portrait/landscape are visible
    const d = paperDims({ size, landscape })
    const s = Math.min(canvas.width / d.w, canvas.height / d.h)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.setTransform(s, 0, 0, s, (canvas.width - d.w * s) / 2, (canvas.height - d.h * s) / 2)
    paintTemplate(ctx, d.w, d.h, template, color)
  }, [template, size, landscape, color])
  return <canvas ref={ref} width={87} height={124} className="tpl-canvas" />
}

export interface NewNotebookOptions {
  title: string
  template: TemplateId
  cover: string
  paper: PaperSetup
  color: string
}

export function NewNotebookModal({
  onClose,
  onCreate,
}: {
  onClose: () => void
  onCreate: (opts: NewNotebookOptions) => void
}) {
  const [title, setTitle] = useState('')
  const [template, setTemplate] = useState<TemplateId>('lined')
  // A new shelf should not be six identical books: the cover is a choice, and the first guess
  // is only a guess. The picker sits directly under the title so it is easy to change.
  const [cover, setCover] = useState(
    () => COVER_KEYS[Math.floor(Math.random() * COVER_KEYS.length)],
  )
  const [size, setSize] = useState<PaperSizeId>(DEFAULT_PAPER.size)
  const [landscape, setLandscape] = useState(DEFAULT_PAPER.landscape)
  const [color, setColor] = useState(DEFAULT_PAPER_COLOR)

  const create = () => {
    onCreate({
      title: title.trim() || 'Untitled Notebook',
      template,
      cover,
      paper: { size, landscape },
      color,
    })
  }

  return (
    <Modal title="New notebook" onClose={onClose}>
      <div className="field">
        <label>Title</label>
        <input
          autoFocus
          value={title}
          placeholder="Untitled Notebook"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && create()}
        />
      </div>

      <div className="field">
        <label>Cover</label>
        <div className="cover-grid">
          {COVER_KEYS.map((k) => (
            <button
              key={k}
              className={'cover-swatch' + (cover === k ? ' active' : '')}
              style={{ background: COVERS[k] }}
              onClick={() => setCover(k)}
              title={k}
              aria-label={k + ' cover'}
              aria-pressed={cover === k}
            />
          ))}
        </div>
      </div>

      <div className="field">
        <label>Paper</label>
        <div className="paper-grid">
          {PAPER_SIZES.map((s) => (
            <button
              key={s.id}
              className={'paper-chip' + (size === s.id ? ' active' : '')}
              onClick={() => setSize(s.id)}
              title={`${s.label} — ${s.hint}`}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="paper-grid">
          <button
            className={'paper-chip wide' + (!landscape ? ' active' : '')}
            onClick={() => setLandscape(false)}
            title="Portrait"
          >
            Portrait
          </button>
          <button
            className={'paper-chip wide' + (landscape ? ' active' : '')}
            onClick={() => setLandscape(true)}
            title="Landscape"
          >
            Landscape
          </button>
        </div>
      </div>

      <div className="field">
        <label>Paper colour</label>
        <div className="swatches">
          {PAPER_COLORS.map((c) => (
            <button
              key={c.id}
              className={'swatch' + (color.toLowerCase() === c.value.toLowerCase() ? ' active' : '')}
              style={{ background: c.value }}
              onClick={() => setColor(c.value)}
              title={c.label}
            />
          ))}
          <label className="swatch custom-color" title="Custom colour">
            <input
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              aria-label="Custom paper colour"
            />
          </label>
        </div>
      </div>

      <div className="field">
        <label>Paper template</label>
        <div className="template-grid">
          {TEMPLATES.map((t) => (
            <button
              key={t.id}
              className={'template-item' + (template === t.id ? ' active' : '')}
              onClick={() => setTemplate(t.id)}
            >
              <TemplatePreview template={t.id} size={size} landscape={landscape} color={color} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="modal-actions">
        <button className="pill-btn" onClick={onClose}>
          Cancel
        </button>
        <button className="pill-btn primary" onClick={create}>
          Create notebook
        </button>
      </div>
    </Modal>
  )
}

export function RenameModal({
  initial,
  onClose,
  onRename,
}: {
  initial: string
  onClose: () => void
  onRename: (title: string) => void
}) {
  const [title, setTitle] = useState(initial)
  return (
    <Modal title="Rename notebook" onClose={onClose}>
      <div className="field">
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && title.trim()) onRename(title.trim())
          }}
        />
      </div>
      <div className="modal-actions">
        <button className="pill-btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="pill-btn primary"
          disabled={!title.trim()}
          onClick={() => title.trim() && onRename(title.trim())}
        >
          Rename
        </button>
      </div>
    </Modal>
  )
}

/**
 * The trash: notebooks that were deleted but are still on the device, with everything they
 * hold — pages, strokes and their source PDF — until they are deleted for good.
 */
export function TrashModal({
  items,
  onClose,
  onRestore,
  onDelete,
  onEmpty,
}: {
  items: NotebookMeta[]
  onClose: () => void
  onRestore: (nb: NotebookMeta) => void
  onDelete: (nb: NotebookMeta) => void
  onEmpty: () => void
}) {
  const ago = (ts?: number) => {
    if (!ts) return 'deleted'
    const mins = Math.round((Date.now() - ts) / 60000)
    if (mins < 1) return 'just now'
    if (mins < 60) return `${mins} min ago`
    const hours = Math.round(mins / 60)
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
    const days = Math.round(hours / 24)
    if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`
    return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
  }
  return (
    <Modal title="Trash" onClose={onClose}>
      {items.length === 0 ? (
        <p className="hint-text">The trash is empty. Notebooks you delete land here first.</p>
      ) : (
        <ul className="trash-list">
          {items.map((nb) => (
            <li key={nb.id} className="trash-row">
              <div className="trash-text">
                <span className="trash-title">{nb.title}</span>
                <span className="nb-sub">
                  {nb.pageIds.length} page{nb.pageIds.length > 1 ? 's' : ''}
                  {nb.pdfName ? ' · PDF' : ''} · deleted {ago(nb.deletedAt)}
                </span>
              </div>
              <button className="pill-btn ghost small" onClick={() => onRestore(nb)}>
                Restore
              </button>
              <button className="pill-btn danger small" onClick={() => onDelete(nb)}>
                Delete forever
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="modal-actions">
        {items.length > 0 && (
          <button className="pill-btn danger" onClick={onEmpty}>
            Empty trash
          </button>
        )}
        <button className="pill-btn" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  )
}
