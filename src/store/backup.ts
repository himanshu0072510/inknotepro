// Library backup and restore.
//
// A backup is one ZIP holding `library.json` (every notebook's metadata and every page's
// strokes) plus the source PDF of each PDF-annotated notebook as `pdf/<notebook id>.pdf`.
// Restoring remaps all ids, so a backup can be restored onto a library that already holds
// those notebooks without overwriting anything — the restored copy simply joins the grid.

import { getAllFiles, getAllImages, getAllPages, listAllNotebooks, putFile, putImage, putNotebook, putPages } from './db'
import { readZip, writeZip, type ZipEntry } from '../zip'
import { uid } from '../ink/util'
import type { NotebookMeta, Page, Stroke } from '../types'

const FORMAT = 'inknote-backup'
const VERSION = 1
const MANIFEST = 'library.json'
const PDF_DIR = 'pdf/'
const IMG_DIR = 'img/'

export interface BackupManifest {
  format: string
  version: number
  exportedAt: number
  notebooks: NotebookMeta[]
  pages: Page[]
  /** the pictures the pages refer to: their bytes are in `img/<fileId>` */
  images?: { fileId: string; name: string; mime: string }[]
}

export async function buildBackup(): Promise<Blob> {
  // a backup is everything the browser holds, trash included: deleting is undoable in the app,
  // and a ZIP is the last resort when the app is not there any more
  const notebooks = await listAllNotebooks()
  // one pass over each store: reading them per notebook costs the whole library per notebook
  const [allPages, allFiles] = await Promise.all([getAllPages(), getAllFiles()])
  const byNotebook = new Map<string, Page[]>()
  for (const p of allPages) {
    const list = byNotebook.get(p.notebookId)
    if (list) list.push(p)
    else byNotebook.set(p.notebookId, [p])
  }

  const pages: Page[] = []
  const entries: ZipEntry[] = []
  for (const meta of notebooks) {
    const byId = new Map((byNotebook.get(meta.id) ?? []).map((p) => [p.id, p]))
    // the notebook's own order first, then anything it forgot about (still the user's ink)
    for (const pid of meta.pageIds) {
      const p = byId.get(pid)
      if (p) {
        pages.push(p)
        byId.delete(pid)
      }
    }
    for (const p of byId.values()) pages.push(p)

    const rec = allFiles.find((f) => f.id === meta.pdfFileId || f.notebookId === meta.id)
    if (rec?.data) entries.push({ name: `${PDF_DIR}${meta.id}.pdf`, data: new Uint8Array(rec.data) })
  }

  // every picture the backed-up pages stand on goes in too, or a restored page keeps its
  // frames and loses its photographs
  const wanted = new Map<string, Stroke['picture']>()
  for (const p of pages) {
    for (const s of p.strokes) if (s.picture) wanted.set(s.picture.fileId, s.picture)
  }
  const images = wanted.size ? await getAllImages() : []
  const manifestImages: NonNullable<BackupManifest['images']> = []
  for (const [fileId] of wanted) {
    const rec = images.find((i) => i.id === fileId)
    if (!rec?.data) continue
    manifestImages.push({ fileId, name: rec.name, mime: rec.mime })
    entries.push({ name: `${IMG_DIR}${fileId}`, data: new Uint8Array(rec.data) })
  }

  const manifest: BackupManifest = {
    format: FORMAT,
    version: VERSION,
    exportedAt: Date.now(),
    notebooks,
    pages,
    images: manifestImages,
  }
  entries.unshift({ name: MANIFEST, data: new TextEncoder().encode(JSON.stringify(manifest)) })
  return writeZip(entries)
}

export interface RestoreResult {
  notebooks: number
  pages: number
  /** pictures the backup carried across */
  images: number
  /** notebooks whose source PDF was not in the backup: they come back with a blank page */
  missingPdf: string[]
}

export async function restoreBackup(file: File): Promise<RestoreResult> {
  const entries = readZip(new Uint8Array(await file.arrayBuffer()))
  const manifestEntry = entries.find((e) => e.name === MANIFEST)
  if (!manifestEntry) throw new Error('This ZIP does not contain a library.json — it is not an InkNote backup')

  let manifest: BackupManifest
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestEntry.data)) as BackupManifest
  } catch {
    throw new Error('The backup\'s library.json could not be read')
  }
  if (manifest?.format !== FORMAT) throw new Error('This file is not an InkNote backup')

  let notebookCount = 0
  let pageCount = 0
  let imageCount = 0
  const missingPdf: string[] = []
  /** the backed-up pictures, by their old store id */
  const storedImages = new Map((manifest.images ?? []).map((img) => [img.fileId, img]))

  for (const old of manifest.notebooks ?? []) {
    const pages = (manifest.pages ?? []).filter((p) => p.notebookId === old.id)
    // fresh ids: restoring must add to the library, never overwrite what is already there
    const id = uid('nb_')
    const pageIds = pages.map(() => uid('p_'))
    const pdf = old.pdfFileId ? entries.find((e) => e.name === `${PDF_DIR}${old.id}.pdf`) : undefined

    const meta: NotebookMeta = { ...old, id, pageIds }
    // a restored notebook belongs in the library, not in the trash it was in when the ZIP was made
    delete meta.deletedAt
    if (old.pdfFileId && !pdf) {
      // the notes are still worth restoring; the background document just is not there
      missingPdf.push(old.title)
      delete meta.pdfFileId
      delete meta.pdfName
    }

    if (pdf && old.pdfFileId) {
      await putFile({
        id,
        notebookId: id,
        name: old.pdfName || 'document.pdf',
        data: pdf.data.slice().buffer,
      })
    }
    // the notebook's pictures come across under fresh ids, and the strokes that stand on them
    // are rewritten to point at the new ones
    const remap = new Map<string, string>()
    for (const page of pages) {
      for (const s of page.strokes) {
        const fileId = s.picture?.fileId
        if (!fileId || remap.has(fileId)) continue
        const entry = entries.find((e) => e.name === `${IMG_DIR}${fileId}`)
        if (!entry) continue
        const newId = uid('img_')
        const info = storedImages.get(fileId)
        await putImage({
          id: newId,
          notebookId: id,
          name: info?.name || 'picture',
          mime: info?.mime || 'image/png',
          data: entry.data.slice().buffer,
        })
        remap.set(fileId, newId)
        imageCount++
      }
    }

    await putNotebook(meta)
    await putPages(
      pages.map((p, i) => ({
        ...p,
        id: pageIds[i],
        notebookId: id,
        strokes: remap.size
          ? p.strokes.map((s) =>
              s.picture && remap.has(s.picture.fileId)
                ? { ...s, picture: { ...s.picture, fileId: remap.get(s.picture.fileId)! } }
                : s,
            )
          : p.strokes,
      })),
    )
    notebookCount++
    pageCount += pages.length
  }

  return { notebooks: notebookCount, pages: pageCount, images: imageCount, missingPdf }
}
