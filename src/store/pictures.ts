// Pictures, when a notebook's pages are copied into another notebook.
//
// A picture is a notebook's own file: it lives in the `images` store under the notebook that
// placed it, and deleting that notebook takes its bytes with it (see `deleteNotebook`). So
// anything that stands copies of pages on the same pictures — the library's duplicate — has to
// copy the bytes into the new notebook too, under fresh ids, and point the strokes at those, or
// the copy would keep frames that vanish the day the original is cleared out.

import type { Page, Stroke } from '../types'
import { getImage, putImage } from './db'
import { uid } from '../ink/util'

/** Every picture id a set of pages stands on, each once. */
export function pictureIds(pages: Page[]): string[] {
  const ids = new Set<string>()
  for (const p of pages) for (const s of p.strokes) if (s.picture) ids.add(s.picture.fileId)
  return [...ids]
}

/** Copy the pictures named by `fileIds` into `notebookId`, under fresh ids. Returns what became
 *  what; a picture whose bytes are gone is simply left out (its frame still marks the spot). */
export async function copyPictures(fileIds: Iterable<string>, notebookId: string): Promise<Map<string, string>> {
  const remap = new Map<string, string>()
  for (const fileId of new Set(fileIds)) {
    if (remap.has(fileId)) continue
    const rec = await getImage(fileId)
    if (!rec?.data) continue
    const id = uid('img_')
    await putImage({ id, notebookId, name: rec.name, mime: rec.mime, data: rec.data })
    remap.set(fileId, id)
  }
  return remap
}

/** The same strokes, standing on the copied pictures. Strokes the map does not name are
 *  returned untouched, so a page without pictures costs nothing. */
export function remapPictures(strokes: Stroke[], remap: Map<string, string>): Stroke[] {
  if (!remap.size) return strokes
  return strokes.map((s) => {
    const to = s.picture && remap.get(s.picture.fileId)
    return to && s.picture ? { ...s, picture: { ...s.picture, fileId: to } } : s
  })
}
