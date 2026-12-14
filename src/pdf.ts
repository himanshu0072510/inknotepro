import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker'

pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker()

/** A loaded PDF plus a disposal hook (pdf.js 6 keeps `destroy` on the loading task). */
export interface PdfDocument {
  doc: PDFDocumentProxy
  destroy(): void
}

export async function loadPdf(data: ArrayBuffer): Promise<PdfDocument> {
  const task = pdfjsLib.getDocument({ data })
  const doc = await task.promise
  return { doc, destroy: () => void task.destroy() }
}

export type { PDFDocumentProxy }
export { pdfjsLib }

/** One bookmark from the PDF's outline, mapped onto a page of the document. */
export interface OutlineEntry {
  title: string
  /** 0-based page index inside the PDF */
  pageIndex: number
  /** nesting level, 0 for a top-level chapter */
  depth: number
}

type OutlineNodes = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>
type OutlineNode = OutlineNodes[number]

/**
 * Flatten the PDF's bookmark tree into rows of (title, page, depth). Destinations arrive
 * either as an array whose first element is a page ref, or as a name that has to be
 * resolved first; anything that does not land on a page is skipped rather than guessed at.
 */
export async function loadOutline(doc: PDFDocumentProxy): Promise<OutlineEntry[]> {
  let roots: OutlineNodes | null = null
  try {
    roots = await doc.getOutline()
  } catch {
    return []
  }
  if (!roots?.length) return []

  const out: OutlineEntry[] = []
  const resolve = async (node: OutlineNode): Promise<number> => {
    let dest: unknown = node.dest
    if (typeof dest === 'string') {
      try {
        dest = await doc.getDestination(dest)
      } catch {
        return -1
      }
    }
    if (!Array.isArray(dest) || dest.length === 0) return -1
    const ref = dest[0] as unknown
    try {
      if (typeof ref === 'number') return ref
      if (ref && typeof ref === 'object') return await doc.getPageIndex(ref as { num: number; gen: number })
    } catch {
      return -1
    }
    return -1
  }

  const walk = async (list: OutlineNodes, depth: number): Promise<void> => {
    for (const node of list) {
      const title = String(node.title || '').replace(/\s+/g, ' ').trim()
      if (title) {
        const pageIndex = await resolve(node)
        if (pageIndex >= 0) out.push({ title, pageIndex, depth })
      }
      if (node.items?.length) await walk(node.items, Math.min(depth + 1, 3))
    }
  }
  await walk(roots, 0)
  return out
}
