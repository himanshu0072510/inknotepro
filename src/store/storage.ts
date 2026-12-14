// How much of this device InkNote is using, and what it is using it for.
//
// Everything the app keeps lives in IndexedDB in this browser profile: notebooks, their pages
// (the ink), and the PDF of every annotated document. The Storage panel in the library is built
// from this module, so a reader can see what is heavy before the browser starts refusing writes.

import { getAllFiles, getAllImages, getAllPages, listNotebooks, schemaInfo } from './db'

export interface StorageUsage {
  usage: number
  quota: number
  /** the browser has promised not to evict this data under pressure */
  persisted: boolean
  /** the browser cannot be asked (estimate unavailable) */
  supported: boolean
}

export interface NotebookWeight {
  id: string
  title: string
  pages: number
  pdfBytes: number
  /** the pictures placed on its pages */
  imageBytes: number
  /** the JSON the pages take, near enough */
  pageBytes: number
}

export interface StorageBreakdown {
  notebookCount: number
  pageCount: number
  /** the bytes IndexedDB reports for the whole origin */
  usage: number
  quota: number
  persisted: boolean
  supported: boolean
  pdfBytes: number
  /** the bytes of the pictures placed on pages */
  imageBytes: number
  pageBytes: number
  metaBytes: number
  heaviest: NotebookWeight[]
  /** the shape of the library database, and every migration that produced it */
  schema: { version: number; steps: { version: number; note: string }[] }
}

/** The size a record takes as JSON — close enough to what the database stores. */
function bytesOf(value: unknown): number {
  try {
    return new Blob([JSON.stringify(value)]).size
  } catch {
    return 0
  }
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export async function storageUsage(): Promise<StorageUsage> {
  const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null
  if (!est) return { usage: 0, quota: 0, persisted: false, supported: false }
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false
  return { usage: est.usage ?? 0, quota: est.quota ?? 0, persisted, supported: true }
}

/** Ask the browser to treat this origin's data as important (it usually grants it on evidence
 *  of use, and a refusal only means the data may be evicted under pressure). */
export async function requestPersistence(): Promise<boolean> {
  if (!navigator.storage?.persist) return false
  try {
    return await navigator.storage.persist()
  } catch {
    return false
  }
}

export async function storageBreakdown(): Promise<StorageBreakdown> {
  const [notebooks, pages, files, images, schema] = await Promise.all([
    listNotebooks(),
    getAllPages(),
    getAllFiles(),
    getAllImages(),
    schemaInfo(),
  ])
  const usage = await storageUsage()

  const pdfByNb = new Map<string, number>()
  let pdfBytes = 0
  let metaBytes = 0
  for (const f of files) {
    const n = f.data?.byteLength ?? 0
    pdfBytes += n
    pdfByNb.set(f.notebookId, (pdfByNb.get(f.notebookId) ?? 0) + n)
    metaBytes += bytesOf({ id: f.id, notebookId: f.notebookId, name: f.name })
  }

  // pictures weigh what their bytes weigh, exactly as the source PDFs do
  const imgByNb = new Map<string, number>()
  let imageBytes = 0
  for (const i of images) {
    const n = i.data?.byteLength ?? 0
    imageBytes += n
    imgByNb.set(i.notebookId, (imgByNb.get(i.notebookId) ?? 0) + n)
  }

  const pageBytesByNb = new Map<string, number>()
  let pageBytes = 0
  for (const p of pages) {
    const n = bytesOf(p)
    pageBytes += n
    pageBytesByNb.set(p.notebookId, (pageBytesByNb.get(p.notebookId) ?? 0) + n)
  }

  const heaviest: NotebookWeight[] = notebooks
    .map((nb) => ({
      id: nb.id,
      title: nb.title,
      pages: nb.pageIds.length,
      pdfBytes: pdfByNb.get(nb.id) ?? 0,
      imageBytes: imgByNb.get(nb.id) ?? 0,
      pageBytes: pageBytesByNb.get(nb.id) ?? 0,
    }))
    .sort((a, b) => b.pdfBytes + b.imageBytes + b.pageBytes - (a.pdfBytes + a.imageBytes + a.pageBytes))
    .slice(0, 5)

  return {
    notebookCount: notebooks.length,
    pageCount: pages.length,
    usage: usage.usage,
    quota: usage.quota,
    persisted: usage.persisted,
    supported: usage.supported,
    pdfBytes,
    imageBytes,
    pageBytes,
    metaBytes,
    heaviest,
    schema,
  }
}
