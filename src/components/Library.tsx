import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NotebookMeta, Page, ReadingSettings } from '../types'
import { uid } from '../ink/util'
import { PAGE_W } from '../ink/render'
import { loadPdf } from '../pdf'
import {
  deleteFile,
  deleteNotebook,
  getFile,
  getMeta,
  getNotebook,
  getPages,
  listNotebooks,
  listTrashed,
  patchNotebook,
  putFile,
  putMeta,
  putNotebook,
  putPages,
  restoreNotebook,
  trashNotebook,
} from '../store/db'
import { COVERS, COVER_KEYS } from '../covers'
import { buildBackup, restoreBackup } from '../store/backup'
import { copyPictures, pictureIds, remapPictures } from '../store/pictures'
import { download } from '../download'
import {
  storageBreakdown,
  storageUsage,
  requestPersistence,
  type StorageBreakdown,
  type StorageUsage,
} from '../store/storage'
import { NewNotebookModal, RenameModal, TrashModal, type NewNotebookOptions } from './Modals'
import StoragePanel from './StoragePanel'
import { paperDims } from '../paper'
import { clearLaunchParams, isPdfFile, launchAction, onOpenFiles, takeQueuedFiles } from '../store/opened'

type SortKey = 'updated' | 'created' | 'title'
type Filter = 'all' | 'starred' | 'pdf'

const SORT_LABELS: Record<SortKey, string> = {
  updated: 'Last opened',
  created: 'Date created',
  title: 'Title A–Z',
}

const SORT_KEY = 'inknote.libSort'
const READING_KEY = 'inknote.reading'

function loadSort(): SortKey {
  try {
    const raw = localStorage.getItem(SORT_KEY)
    if (raw === 'updated' || raw === 'created' || raw === 'title') return raw
  } catch {
    /* private mode */
  }
  return 'updated'
}

export default function Library({ onOpen }: { onOpen: (id: string) => void }) {
  function errText(err: unknown): string {
    if (err instanceof Error) return err.message || err.name
    return String(err)
  }

  function formatDate(ts: number): string {
    const d = new Date(ts)
    const now = new Date()
    const sameDay = d.toDateString() === now.toDateString()
    if (sameDay) return `Today ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
  }

  const [notebooks, setNotebooks] = useState<NotebookMeta[] | null>(null)
  const [trash, setTrash] = useState<NotebookMeta[]>([])
  const [showTrash, setShowTrash] = useState(false)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>(loadSort)
  const [filter, setFilter] = useState<Filter>('all')
  const [showNew, setShowNew] = useState(false)
  const [renaming, setRenaming] = useState<NotebookMeta | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; undo?: () => void } | null>(null)
  const [showStorage, setShowStorage] = useState(false)
  const [storageData, setStorageData] = useState<{
    usage: StorageUsage | null
    breakdown: StorageBreakdown | null
    persistSupported: boolean
  } | null>(null)
  /** when the library was last written out as a ZIP, 0 for never; null while loading */
  const [lastBackupAt, setLastBackupAt] = useState<number | null>(null)
  const [reminderDismissed, setReminderDismissed] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const backupRef = useRef<HTMLInputElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  // Theme state and application
  const [reading] = useState<ReadingSettings>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(READING_KEY) || '{}') as Partial<ReadingSettings>
      return {
        night: raw.night ?? false,
        auto: raw.auto ?? false,
        spread: raw.spread ?? false,
        hand: raw.hand ?? 'right',
        theme: raw.theme ?? 'system',
        accent: raw.accent ?? 'book-cloth',
        paperTexture: raw.paperTexture ?? 'none',
        density: raw.density ?? 'cozy',
      }
    } catch {
      return {
        night: false,
        auto: false,
        spread: false,
        hand: 'right',
        theme: 'system',
        accent: 'book-cloth',
        paperTexture: 'none',
        density: 'cozy',
      }
    }
  })

  useEffect(() => {
    const root = document.documentElement
    // App theme
    if (reading.theme === 'system') {
      root.removeAttribute('data-theme')
    } else {
      root.setAttribute('data-theme', reading.theme)
    }
    // Accent theme
    if (reading.accent) {
      root.setAttribute('data-accent', reading.accent)
    } else {
      root.removeAttribute('data-accent')
    }
    // Paper texture
    if (reading.paperTexture && reading.paperTexture !== 'none') {
      root.setAttribute('data-paper', reading.paperTexture)
    } else {
      root.removeAttribute('data-paper')
    }
    // Density
    if (reading.density) {
      root.setAttribute('data-density', reading.density)
    } else {
      root.removeAttribute('data-density')
    }
  }, [reading.theme, reading.accent, reading.paperTexture, reading.density])

  const loadStorageData = useCallback(async () => {
    try {
      const [usage, breakdown] = await Promise.all([storageUsage(), storageBreakdown()])
      setStorageData({
        usage,
        breakdown,
        persistSupported: !!navigator.storage?.persist,
      })
    } catch (err) {
      console.warn('Failed to load storage data', err)
      setStorageData(null)
    }
  }, [])

  const togglePersistence = useCallback(async () => {
    setBusy('Updating storage persistence…')
    try {
      await requestPersistence()
      await loadStorageData() // refresh what the browser reports
    } catch (err) {
      setError(`Could not update storage persistence: ${errText(err)}`)
    } finally {
      setBusy(null)
    }
  }, [loadStorageData])

  const openStorage = useCallback(() => {
    setShowStorage(true)
    void loadStorageData()
  }, [loadStorageData])

  useEffect(() => {
    void getMeta<number>('lastBackupAt').then(
      (at) => setLastBackupAt(at ?? 0),
      () => setLastBackupAt(0),
    )
  }, [])

  const reload = useCallback(async () => {
    const [live, gone] = await Promise.all([listNotebooks(), listTrashed()])
    setNotebooks(live)
    setTrash(gone)
  }, [])

  /** Everything in one ZIP: the notebooks, their pages and strokes, and the source PDFs. */
  const backUp = useCallback(async () => {
    setBusy('Packing the library…')
    setNote(null)
    try {
      const blob = await buildBackup()
      const stamp = new Date().toISOString().slice(0, 10)
      download(blob, `inknote-backup-${stamp}.zip`)
      const at = Date.now()
      try {
        await putMeta('lastBackupAt', at)
        setLastBackupAt(at)
      } catch {
        // the ZIP is already on the reader's disk; only the reminder's clock could not be updated
      }
      setNote({ text: 'Backup saved — keep the ZIP somewhere safe' })
    } catch (err) {
      setError(`Could not write the backup: ${errText(err)}`)
    } finally {
      setBusy(null)
    }
  }, [])

  const restore = useCallback(
    async (file: File) => {
      setBusy('Restoring…')
      setNote(null)
      try {
        const res = await restoreBackup(file)
        await reload()
        const n = `${res.notebooks} notebook${res.notebooks === 1 ? '' : 's'}`
        const pics = res.images ? `, ${res.images} picture${res.images === 1 ? '' : 's'}` : ''
        const missing = res.missingPdf.length ? ` — ${res.missingPdf.length} had no PDF inside, restored as blank pages` : ''
        setNote({ text: `Restored ${n}, ${res.pages} page${res.pages === 1 ? '' : 's'}${pics}${missing}` })
      } catch (err) {
        setError(`Could not restore this backup: ${errText(err)}`)
      } finally {
        setBusy(null)
      }
    },
    [reload],
  )

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (!menuFor) return
    const close = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.nb-menu-wrap')) setMenuFor(null)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menuFor])

  // Ctrl/Cmd+K (or /) jumps to the search field, the way a library app should
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) {
        setQuery('')
        searchRef.current?.blur()
      }
    }
    window.addEventListener('keydown', down)
    return () => window.removeEventListener('keydown', down)
  }, [])

  const createNotebook = useCallback(
    async (opts: NewNotebookOptions) => {
      const id = uid('nb_')
      const now = Date.now()
      const page: Page = { id: uid('p_'), notebookId: id, template: opts.template, strokes: [] }
      const dims = paperDims(opts.paper)
      const meta: NotebookMeta = {
        id,
        title: opts.title,
        cover: opts.cover,
        createdAt: now,
        updatedAt: now,
        pageIds: [page.id],
        pageW: dims.w,
        pageH: dims.h,
        paper: opts.paper,
        color: opts.color,
      }
      try {
        await putNotebook(meta)
        await putPages([page])
      } catch (err) {
        console.error(err)
        setError(`Could not create the notebook: ${errText(err)}`)
        return
      }
      setShowNew(false)
      onOpen(id)
    },
    [onOpen],
  )

  const importPdf = useCallback(
    async (file: File, opts: { open?: boolean } = {}): Promise<string | undefined> => {
      setBusy('Importing PDF…')
      try {
        const data = await file.arrayBuffer()
        const { doc, destroy } = await loadPdf(data.slice(0))
        const first = await doc.getPage(1)
        const vp = first.getViewport({ scale: 1 })
        const pageW = PAGE_W
        const pageH = Math.round((pageW * vp.height) / vp.width)
        const id = uid('nb_')
        const pages: Page[] = []
        for (let i = 0; i < doc.numPages; i++) {
          pages.push({ id: uid('p_'), notebookId: id, template: 'blank', strokes: [], pdfPageIndex: i })
        }
        const now = Date.now()
        const meta: NotebookMeta = {
          id,
          title: file.name.replace(/\.pdf$/i, '') || 'Imported PDF',
          cover: COVER_KEYS[Math.floor(Math.random() * COVER_KEYS.length)],
          createdAt: now,
          updatedAt: now,
          pageIds: pages.map((p) => p.id),
          pageW,
          pageH,
          pdfFileId: id,
          pdfName: file.name,
        }
        await putFile({ id, notebookId: id, name: file.name, data })
        await putNotebook(meta)
        await putPages(pages)
        await doc.cleanup()
        destroy()
        if (opts.open !== false) onOpen(id)
        else await reload()
        return id
      } catch (err) {
        console.error(err)
        window.alert(`Could not import this PDF: ${errText(err)}`)
        return undefined
      } finally {
        setBusy(null)
      }
    },
    [onOpen, reload],
  )

  /**
   * Several PDFs at once — a multi-file "Open with" — become several notebooks, and the first
   * one is the one that opens.
   */
  const importMany = useCallback(
    async (files: File[]) => {
      const pdfs = files.filter(isPdfFile)
      if (!pdfs.length) {
        setError('InkNote opens PDFs. Nothing else was imported.')
        return
      }
      let first: string | undefined
      for (const file of pdfs) {
        const id = await importPdf(file, { open: false })
        if (!first) first = id
      }
      if (first) onOpen(first)
    },
    [importPdf, onOpen],
  )

  // A launch from the outside: an app shortcut (?action=…) or a PDF the OS handed over.
  useEffect(() => {
    const action = launchAction()
    if (action) {
      if (action === 'new') setShowNew(true)
      else if (action === 'import') fileRef.current?.click()
      clearLaunchParams()
    }
    const queued = takeQueuedFiles()
    if (queued.length) void importMany(queued)
    return onOpenFiles((files) => void importMany(files))
  }, [importMany])

  const duplicate = useCallback(
    async (nb: NotebookMeta) => {
      setBusy('Duplicating…')
      try {
        const id = uid('nb_')
        const srcPages = await getPages(nb)
        // the pictures the notebook stands on come along too, under fresh ids of their own (see
        // store/pictures.ts): they are the notebook's files, and the copy must not lean on the
        // original's
        const remap = await copyPictures(pictureIds(srcPages), id)
        const pages = srcPages.map((p) => ({
          ...p,
          id: uid('p_'),
          notebookId: id,
          strokes: remapPictures(p.strokes, remap),
        }))
        const meta: NotebookMeta = {
          ...nb,
          id,
          title: `${nb.title} copy`,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          pageIds: pages.map((p) => p.id),
          pdfFileId: undefined,
        }
        if (nb.pdfFileId) {
          const f = await getFile(nb.pdfFileId)
          if (f) {
            await putFile({ id, notebookId: id, name: f.name, data: f.data })
            meta.pdfFileId = id
          }
        }
        await putNotebook(meta)
        await putPages(pages)
        await reload()
      } catch (err) {
        console.error(err)
        setError(`Could not duplicate the notebook: ${errText(err)}`)
      } finally {
        setBusy(null)
      }
    },
    [reload],
  )

  /**
   * Deleting moves the notebook to the trash rather than destroying it: a mis-tap on a tablet
   * should not cost a term's notes, and the pages and the source PDF come along untouched.
   */
  const remove = useCallback(
    async (nb: NotebookMeta) => {
      try {
        await trashNotebook(nb.id)
        await reload()
        setNote({
          text: `"${nb.title}" moved to the trash`,
          undo: () => {
            void restoreNotebook(nb.id).then(reload)
          },
        })
      } catch (err) {
        console.error(err)
        setError(`Could not move the notebook to the trash: ${errText(err)}`)
      }
    },
    [reload],
  )

  const restoreFromTrash = useCallback(
    async (nb: NotebookMeta) => {
      try {
        await restoreNotebook(nb.id)
        await reload()
        setNote({ text: `"${nb.title}" is back in the library` })
      } catch (err) {
        console.error(err)
        setError(`Could not restore the notebook: ${errText(err)}`)
      }
    },
    [reload],
  )

  const deleteForever = useCallback(
    async (nb: NotebookMeta) => {
      if (!window.confirm(`Delete "${nb.title}" for good? Its pages cannot be brought back.`)) return
      try {
        await deleteNotebook(nb.id)
        await reload()
      } catch (err) {
        console.error(err)
        setError(`Could not delete the notebook: ${errText(err)}`)
      }
    },
    [reload],
  )

  const emptyTrash = useCallback(async () => {
    if (!window.confirm(`Permanently delete all ${trash.length} notebook${trash.length === 1 ? '' : 's'} in the trash?`)) return
    setBusy('Emptying the trash…')
    try {
      for (const nb of trash) await deleteNotebook(nb.id)
      await reload()
      setNote({ text: 'The trash is empty' })
    } catch (err) {
      console.error(err)
      setError(`Could not empty the trash: ${errText(err)}`)
    } finally {
      setBusy(null)
    }
  }, [trash, reload])

  const toggleStar = useCallback(
    async (nb: NotebookMeta) => {
      try {
        await patchNotebook(nb.id, { starred: !nb.starred })
        await reload()
      } catch (err) {
        console.error(err)
        setError(`Could not update the notebook: ${errText(err)}`)
      }
    },
    [reload],
  )

  const rename = useCallback(
    async (nb: NotebookMeta, title: string) => {
      try {
        await putNotebook({ ...nb, title, updatedAt: Date.now() })
      } catch (err) {
        console.error(err)
        setError(`Could not rename the notebook: ${errText(err)}`)
        return
      }
      setRenaming(null)
      await reload()
    },
    [reload],
  )

  /**
   * Free the heaviest thing a storage panel can point at: the stored PDF. The notebook, its
   * pages and every stroke stay; the pages simply lose their printed background.
   */
  const dropPdf = useCallback(
    async (nb: { id: string; title: string }) => {
      if (!window.confirm(`Remove the PDF background from "${nb.title}"? The notebook and its ink stay, the pages go blank.`))
        return
      setBusy('Removing the PDF copy…')
      setNote(null)
      try {
        const full = (await getNotebook(nb.id)) ?? undefined
        if (!full) return
        if (full.pdfFileId) await deleteFile(full.pdfFileId)
        await putNotebook({ ...full, pdfFileId: undefined, pdfName: undefined, updatedAt: Date.now() })
        await reload()
        await loadStorageData()
        setNote({ text: 'PDF removed — the notebook keeps its ink' })
      } catch (err) {
        console.error(err)
        setError(`Could not remove the PDF: ${errText(err)}`)
      } finally {
        setBusy(null)
      }
    },
    [reload, loadStorageData],
  )

  /** A gentle nudge, at most once per session: a library that only lives in one browser deserves a ZIP. */
  const backupReminder =
    !reminderDismissed &&
    lastBackupAt !== null &&
    notebooks !== null &&
    notebooks.length > 0 &&
    Date.now() - lastBackupAt > 14 * 24 * 60 * 60 * 1000

  /** What the grid shows: the search, the filter chips, then the chosen order, starred first. */
  const shown = useMemo(() => {
    const all = notebooks ?? []
    const needle = query.trim().toLowerCase()
    const matches = all.filter((nb) => {
      if (filter === 'starred' && !nb.starred) return false
      if (filter === 'pdf' && !nb.pdfFileId) return false
      if (!needle) return true
      return nb.title.toLowerCase().includes(needle) || (nb.pdfName ?? '').toLowerCase().includes(needle)
    })
    const order: Record<SortKey, (a: NotebookMeta, b: NotebookMeta) => number> = {
      updated: (a, b) => b.updatedAt - a.updatedAt,
      created: (a, b) => b.createdAt - a.createdAt,
      title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
    }
    return matches.sort((a, b) => (b.starred ? 1 : 0) - (a.starred ? 1 : 0) || order[sort](a, b))
  }, [notebooks, query, filter, sort])

  const filtering = query.trim().length > 0 || filter !== 'all'
  const count = notebooks?.length ?? 0

  return (
    <div className="library">
      <div className="lib-top">
        <div className="brand">
          <span className="brand-logo" aria-hidden="true">I</span>
          <span className="brand-text">
            <span className="brand-name">InkNote</span>
            <span className="brand-tagline">Handwriting and PDF annotation, offline</span>
          </span>
        </div>
        <div className="lib-actions">
          <button className="pill-btn ghost" onClick={() => void backUp()} title="Download every notebook as a ZIP">
            Back up
          </button>
          <button className="pill-btn ghost" onClick={() => backupRef.current?.click()} title="Restore notebooks from a backup ZIP">
            Restore
          </button>
          <button className="pill-btn ghost" onClick={() => fileRef.current?.click()} title="Import a PDF as a notebook">
            Import PDF
          </button>
          <button className="pill-btn ghost" onClick={openStorage} title="What this library uses on this device">
            Storage
          </button>
          <button
            className="pill-btn ghost"
            onClick={() => setShowTrash(true)}
            title="Notebooks you removed recently, and can still bring back"
            disabled={trash.length === 0}
          >
            Trash{trash.length ? ` (${trash.length})` : ''}
          </button>
          <button className="pill-btn primary" onClick={() => setShowNew(true)}>
            + New Notebook
          </button>
        </div>
      </div>

      <div className="lib-searchbar">
        <label className="lib-search">
          <span className="lib-search-icon" aria-hidden="true">
            ⌕
          </span>
          <input
            ref={searchRef}
            className="lib-search-input"
            type="search"
            value={query}
            placeholder="Search notebooks"
            aria-label="Search notebooks"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button className="icon-btn small" onClick={() => setQuery('')} title="Clear the search">
              ×
            </button>
          )}
        </label>
        <div className="lib-chips">
          {([
            ['all', 'All'],
            ['starred', 'Starred'],
            ['pdf', 'PDFs'],
          ] as Array<[Filter, string]>).map(([id, label]) => (
            <button
              key={id}
              className={'lib-chip' + (filter === id ? ' active' : '')}
              onClick={() => setFilter(id)}
              aria-pressed={filter === id}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="lib-sort">
          <span className="hint-text">Sort</span>
          <select
            value={sort}
            onChange={(e) => {
              const next = e.target.value as SortKey
              setSort(next)
              try {
                localStorage.setItem(SORT_KEY, next)
              } catch {
                /* private mode */
              }
            }}
            title="How the library is ordered"
          >
            {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
              <option key={key} value={key}>
                {SORT_LABELS[key]}
              </option>
            ))}
          </select>
        </label>
        <span className="lib-count hint-text">
          {filtering ? `${shown.length} of ${count}` : `${count}`} notebook{count === 1 ? '' : 's'}
        </span>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void importPdf(f)
          e.target.value = ''
        }}
      />

      <input
        ref={backupRef}
        type="file"
        accept=".zip,application/zip"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) void restore(f)
          e.target.value = ''
        }}
      />

      {busy && <div className="lib-busy">{busy}</div>}

      {note && (
        <div className="lib-note" role="status">
          <span>{note.text}</span>
          {note.undo && (
            <button
              className="pill-btn ghost small"
              onClick={() => {
                note.undo?.()
                setNote(null)
              }}
            >
              Undo
            </button>
          )}
          <button className="icon-btn small" onClick={() => setNote(null)} title="Dismiss">
            ×
          </button>
        </div>
      )}

      {error && (
        <div className="lib-error" role="alert">
          <span>{error}</span>
          <button className="icon-btn small" onClick={() => setError(null)} title="Dismiss">
            ×
          </button>
        </div>
      )}

      {backupReminder && (
        <div className="lib-note" role="status">
          <span>
            {lastBackupAt ? 'Your last backup is over two weeks old.' : 'You have not backed up this library yet.'} A ZIP
            keeps the notebooks and their PDFs safe.
          </span>
          <button className="pill-btn" onClick={() => void backUp()}>
            Back up now
          </button>
          <button className="icon-btn small" onClick={() => setReminderDismissed(true)} title="Dismiss">
            ×
          </button>
        </div>
      )}

      {notebooks === null ? (
        <div className="loading-screen">
          <div className="spinner" />
        </div>
      ) : count === 0 ? (
        <div className="lib-empty">
          <div className="lib-empty-art" aria-hidden="true">
            <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
              <path d="M11 7h22a2 2 0 0 1 2 2v30H13a2 2 0 0 1-2-2Z" />
              <path d="M11 37h24M16 14h12M16 20h12M16 26h8" />
              <path d="M35 12h2a2 2 0 0 1 2 2v27" />
            </svg>
          </div>
          <h2>Your library is empty</h2>
          <p>Create a notebook or import a PDF to start annotating.</p>
          <div className="lib-empty-actions">
            <button className="pill-btn primary" onClick={() => setShowNew(true)}>
              + New Notebook
            </button>
            <button className="pill-btn" onClick={() => fileRef.current?.click()}>
              Import PDF
            </button>
          </div>
        </div>
      ) : shown.length === 0 ? (
        <div className="lib-empty">
          <div className="lib-empty-art" aria-hidden="true">
            <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <circle cx="21" cy="21" r="10" />
              <path d="m28.5 28.5 9 9M16 21h10" />
            </svg>
          </div>
          <h2>No notebooks match</h2>
          <p>
            Nothing found for “{query.trim() || 'this filter'}”.
          </p>
          <div className="lib-empty-actions">
            <button
              className="pill-btn"
              onClick={() => {
                setQuery('')
                setFilter('all')
              }}
            >
              Clear the search
            </button>
          </div>
        </div>
      ) : (
        <div className="lib-grid">
          {shown.map((nb, index) => (
            <div key={nb.id} className={'nb-card' + (nb.starred ? ' starred' : '')} style={{ animationDelay: `${index * 30}ms` }}>
              <div className="nb-cover-wrap">
                <button className="nb-cover" style={{ background: COVERS[nb.cover] ?? COVERS.teal }} onClick={() => onOpen(nb.id)}>
                  <span className="nb-cover-title">{nb.title}</span>
                  {nb.pdfName && <span className="nb-cover-chip">PDF</span>}
                </button>
                <button
                  className={'nb-star' + (nb.starred ? ' on' : '')}
                  onClick={() => void toggleStar(nb)}
                  title={nb.starred ? 'Remove from the top of the library' : 'Keep at the top of the library'}
                  aria-pressed={!!nb.starred}
                >
                  ★
                </button>
              </div>
              <div className="nb-info">
                <div className="nb-info-text">
                  <span className="nb-title" aria-hidden="true">
                    {nb.title}
                  </span>
                  <span className="nb-sub">
                    {nb.pageIds.length} page{nb.pageIds.length > 1 ? 's' : ''}
                  </span>
                  <span className="nb-sub-date">{formatDate(nb.updatedAt)}</span>
                </div>
                <div className="nb-menu-wrap">
                  <button
                    className="icon-btn small"
                    onClick={() => setMenuFor(menuFor === nb.id ? null : nb.id)}
                    title="More"
                  >
                    ⋯
                  </button>
                  {menuFor === nb.id && (
                    <div className="nb-menu">
                      <button
                        className="menu-item"
                        onClick={() => {
                          setMenuFor(null)
                          setRenaming(nb)
                        }}
                      >
                        Rename
                      </button>
                      <button
                        className="menu-item"
                        onClick={() => {
                          setMenuFor(null)
                          void duplicate(nb)
                        }}
                      >
                        Duplicate
                      </button>
                      <button
                        className="menu-item"
                        onClick={() => {
                          setMenuFor(null)
                          void toggleStar(nb)
                        }}
                      >
                        {nb.starred ? 'Remove star' : 'Star'}
                      </button>
                      <button
                        className="menu-item danger"
                        onClick={() => {
                          setMenuFor(null)
                          void remove(nb)
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {showNew && (
        <NewNotebookModal
          onClose={() => setShowNew(false)}
          onCreate={(opts) => void createNotebook(opts)}
        />
      )}
      {renaming && (
        <RenameModal
          initial={renaming.title}
          onClose={() => setRenaming(null)}
          onRename={(t) => void rename(renaming, t)}
        />
      )}
      {showTrash && (
        <TrashModal
          items={trash}
          onClose={() => setShowTrash(false)}
          onRestore={(nb) => void restoreFromTrash(nb)}
          onDelete={(nb) => void deleteForever(nb)}
          onEmpty={() => void emptyTrash()}
        />
      )}
      {showStorage && (
        <StoragePanel
          data={storageData}
          onClose={() => setShowStorage(false)}
          onPersistenceToggle={togglePersistence}
          onDropPdf={(nb) => void dropPdf(nb)}
        />
      )}
    </div>
  )
}
