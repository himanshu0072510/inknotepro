import type { ImageFileRecord, NotebookMeta, Page, PdfFileRecord } from '../types'
import { clearStorageError, reportStorageError } from './health'

const DB_NAME = 'inknote'

/**
 * The database version. Bump it whenever a store is added, and add the matching step to
 * MIGRATIONS: this app is used from an installed icon and from a tablet browser, so a new
 * deployment opens a database that already holds the reader's notebooks. The upgrade has to
 * run in place, on data that is already there.
 */
const DB_VERSION = 3

export interface Migration {
  version: number
  note: string
  run: (db: IDBDatabase) => void
}

/** Every version step, oldest first. Each runs inside the upgrade transaction. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    note: 'notebooks, their pages, and the PDF files they refer to',
    run: (db) => {
      db.createObjectStore('notebooks', { keyPath: 'id' })
      const pages = db.createObjectStore('pages', { keyPath: 'id' })
      pages.createIndex('notebookId', 'notebookId', { unique: false })
      db.createObjectStore('files', { keyPath: 'id' })
    },
  },
  {
    version: 2,
    note: 'a meta store for bookkeeping that is not notebook content (schema version, backup dates)',
    run: (db) => {
      db.createObjectStore('meta', { keyPath: 'key' })
    },
  },
  {
    version: 3,
    note: 'pictures placed on a page: their own store, so a page record stays small',
    run: (db) => {
      const images = db.createObjectStore('images', { keyPath: 'id' })
      images.createIndex('notebookId', 'notebookId', { unique: false })
    },
  },
]

let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    let settled = false
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = (ev) => {
      const db = req.result
      for (const step of MIGRATIONS) {
        if (step.version > ev.oldVersion) step.run(db)
      }
      // record where this database now is, inside the same upgrade transaction
      const tx = req.transaction
      if (tx && db.objectStoreNames.contains('meta')) {
        tx.objectStore('meta').put({ key: 'schemaVersion', value: DB_VERSION })
      }
    }
    req.onsuccess = () => {
      settled = true
      resolve(req.result)
    }
    req.onerror = () => {
      // let a later call try again: the usual cause is another tab on an older version
      settled = true
      dbPromise = null
      reject(req.error ?? new Error('the library database could not be opened'))
    }
    req.onblocked = () => {
      if (settled) return
      settled = true
      dbPromise = null
      reject(
        new Error(
          'Another InkNote tab is open with an older version of the app, so this one cannot upgrade the library. Close the other tabs and reload.',
        ),
      )
    }
  })
  return dbPromise
}

/**
 * Every write goes through here: a failed write is reported once, with what was being written,
 * so the UI can say so instead of leaving a note that only looks saved.
 */
async function write<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    const out = await fn()
    clearStorageError()
    return out
  } catch (err) {
    reportStorageError(err, what)
    throw err
  }
}

/** What the database is at, and every step that could run against it (shown in Storage). */
export async function schemaInfo(): Promise<{ version: number; steps: { version: number; note: string }[] }> {
  const db = await openDB()
  return { version: db.version, steps: MIGRATIONS.map((m) => ({ version: m.version, note: m.note })) }
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const db = await openDB()
  const rec = await request(
    db.transaction('meta', 'readonly').objectStore('meta').get(key) as IDBRequest<{ key: string; value: T } | undefined>,
  )
  return rec?.value
}

export async function putMeta(key: string, value: unknown): Promise<void> {
  await write(`remembering the last backup`, async () => {
    const db = await openDB()
    await request(db.transaction('meta', 'readwrite').objectStore('meta').put({ key, value }))
  })
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Every notebook in the store, trash included, newest first. */
export async function listAllNotebooks(): Promise<NotebookMeta[]> {
  const db = await openDB()
  const all = await request(
    db.transaction('notebooks', 'readonly').objectStore('notebooks').getAll() as IDBRequest<NotebookMeta[]>,
  )
  return all.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** The library: everything that has not been moved to the trash. */
export async function listNotebooks(): Promise<NotebookMeta[]> {
  return (await listAllNotebooks()).filter((n) => !n.deletedAt)
}

/** The trash: what was deleted, most recently deleted first. */
export async function listTrashed(): Promise<NotebookMeta[]> {
  return (await listAllNotebooks())
    .filter((n) => !!n.deletedAt)
    .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
}

/** A small edit to a notebook's metadata (a star, a title) without rewriting its pages. */
export async function patchNotebook(id: string, patch: Partial<NotebookMeta>): Promise<NotebookMeta | undefined> {
  const db = await openDB()
  const current = await request(
    db.transaction('notebooks', 'readonly').objectStore('notebooks').get(id) as IDBRequest<NotebookMeta | undefined>,
  )
  if (!current) return undefined
  const next = { ...current, ...patch }
  await write(`updating "${next.title}"`, async () => {
    await request(db.transaction('notebooks', 'readwrite').objectStore('notebooks').put(next))
  })
  return next
}

/** Move a notebook to the trash: it keeps its pages and its PDF, and can come back. */
export async function trashNotebook(id: string): Promise<void> {
  await patchNotebook(id, { deletedAt: Date.now() })
}

/** Take it back out of the trash, where it was before it was deleted. */
export async function restoreNotebook(id: string): Promise<void> {
  const db = await openDB()
  const current = await request(
    db.transaction('notebooks', 'readonly').objectStore('notebooks').get(id) as IDBRequest<NotebookMeta | undefined>,
  )
  if (!current) return
  const { deletedAt: _gone, ...rest } = current
  await write(`restoring "${rest.title}"`, async () => {
    await request(db.transaction('notebooks', 'readwrite').objectStore('notebooks').put(rest))
  })
}

export async function getNotebook(id: string): Promise<NotebookMeta | undefined> {
  const db = await openDB()
  return request(
    db.transaction('notebooks', 'readonly').objectStore('notebooks').get(id) as IDBRequest<NotebookMeta | undefined>,
  )
}

export async function putNotebook(meta: NotebookMeta): Promise<void> {
  await write(`saving "${meta.title}"`, async () => {
    const db = await openDB()
    await request(db.transaction('notebooks', 'readwrite').objectStore('notebooks').put(meta))
  })
}

export async function getPages(meta: NotebookMeta): Promise<Page[]> {
  const db = await openDB()
  const store = db.transaction('pages', 'readonly').objectStore('pages')
  const all = await request(store.getAll() as IDBRequest<Page[]>)
  const byId = new Map(all.filter((p) => p.notebookId === meta.id).map((p) => [p.id, p]))
  const pages: Page[] = []
  for (const pid of meta.pageIds) {
    const p = byId.get(pid)
    if (p) pages.push(p)
  }
  return pages
}

/** Every page in the store, for callers that need the whole library at once (backup). */
export async function getAllPages(): Promise<Page[]> {
  const db = await openDB()
  return request(db.transaction('pages', 'readonly').objectStore('pages').getAll() as IDBRequest<Page[]>)
}

/** Every stored PDF, for the same reason. */
export async function getAllFiles(): Promise<PdfFileRecord[]> {
  const db = await openDB()
  return request(db.transaction('files', 'readonly').objectStore('files').getAll() as IDBRequest<PdfFileRecord[]>)
}

/** Write many pages in one transaction (importing a long PDF, restoring a backup). */
export async function putPages(pages: Page[]): Promise<void> {
  if (!pages.length) return
  await write(pages.length === 1 ? 'saving a page' : `saving ${pages.length} pages`, async () => {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction('pages', 'readwrite')
      const store = t.objectStore('pages')
      for (const p of pages) store.put(p)
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
    })
  })
}

export async function putPage(page: Page): Promise<void> {
  await write('saving a page', async () => {
    const db = await openDB()
    await request(db.transaction('pages', 'readwrite').objectStore('pages').put(page))
  })
}

export async function deletePage(id: string): Promise<void> {
  await write('removing a page', async () => {
    const db = await openDB()
    await request(db.transaction('pages', 'readwrite').objectStore('pages').delete(id))
  })
}

export async function deleteNotebook(id: string): Promise<void> {
  await write('deleting a notebook', async () => {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(['notebooks', 'pages', 'files', 'images'], 'readwrite')
      t.objectStore('notebooks').delete(id)
      t.objectStore('files').delete(id)
      const idx = t.objectStore('pages').index('notebookId')
      const cursorReq = idx.openCursor(IDBKeyRange.only(id))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
      // the notebook's pictures go with it: they are its files, not the library's
      const imgIdx = t.objectStore('images').index('notebookId')
      const imgReq = imgIdx.openCursor(IDBKeyRange.only(id))
      imgReq.onsuccess = () => {
        const cursor = imgReq.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
      t.oncomplete = () => resolve()
      t.onerror = () => reject(t.error)
    })
  })
}

export async function putImage(rec: ImageFileRecord): Promise<void> {
  await write('storing a picture', async () => {
    const db = await openDB()
    await request(db.transaction('images', 'readwrite').objectStore('images').put(rec))
  })
}

export async function getImage(id: string): Promise<ImageFileRecord | undefined> {
  const db = await openDB()
  return request(
    db.transaction('images', 'readonly').objectStore('images').get(id) as IDBRequest<ImageFileRecord | undefined>,
  )
}

/** Every stored picture, for the backup. */
export async function getAllImages(): Promise<ImageFileRecord[]> {
  const db = await openDB()
  return request(db.transaction('images', 'readonly').objectStore('images').getAll() as IDBRequest<ImageFileRecord[]>)
}

export async function putFile(rec: PdfFileRecord): Promise<void> {
  await write('storing a PDF', async () => {
    const db = await openDB()
    await request(db.transaction('files', 'readwrite').objectStore('files').put(rec))
  })
}

/** Drop a stored PDF: the notebook keeps its pages and every stroke, the background goes blank. */
export async function deleteFile(id: string): Promise<void> {
  await write('removing a stored PDF', async () => {
    const db = await openDB()
    await request(db.transaction('files', 'readwrite').objectStore('files').delete(id))
  })
}

export async function getFile(id: string): Promise<PdfFileRecord | undefined> {
  const db = await openDB()
  return request(
    db.transaction('files', 'readonly').objectStore('files').get(id) as IDBRequest<PdfFileRecord | undefined>,
  )
}
