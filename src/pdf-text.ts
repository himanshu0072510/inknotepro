// The PDF's own text, laid invisibly over the rendered page.
//
// pdf.js can hand back every text item on a page with its position, size and measured width.
// InkNote puts each one in a transparent <span> on top of the page image; with the Text tool
// those spans take the pointer, so dragging selects the document's text the way any other page
// does and Ctrl+C copies it. The page's embedded fonts are not loaded here (that is the job of
// pdf.js's own viewer, which pulls font data out of the document), so every span is stretched
// horizontally to the width the PDF measured: close enough for selection, which is what this
// layer is for — and it costs one pdf.js call per page.

import { Util } from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'

export interface TextSpan {
  text: string
  /** offsets and size in the page's own CSS pixels, matching where the raster paints the text */
  left: number
  top: number
  fontSize: number
  /** the width the document measured for this run of text */
  width: number
}

/**
 * One span per text item, positioned to sit on the page image. `boxWidth` is the page box the
 * background is painted into, so the spans follow whatever scale `rasterizePage` used.
 */
export async function pageTextSpans(
  doc: PDFDocumentProxy,
  pageIndex: number,
  boxWidth: number,
  /** the page's turn in the rail, degrees clockwise, matching the raster the spans sit on */
  rotation = 0,
): Promise<TextSpan[]> {
  const page = await doc.getPage(pageIndex + 1)
  const rot = ((((page.rotate || 0) + rotation) % 360) + 360) % 360
  const base = page.getViewport({ scale: 1, rotation: rot })
  const viewport = page.getViewport({ scale: boxWidth / base.width, rotation: rot })
  const content = await page.getTextContent()
  const spans: TextSpan[] = []

  for (const item of content.items) {
    if (!('str' in item) || !item.str) continue
    const tx = Util.transform(viewport.transform, item.transform)
    const fontSize = Math.hypot(tx[2], tx[3])
    if (!(fontSize > 0)) continue
    spans.push({
      text: item.str,
      left: tx[4],
      // the text matrix puts the baseline at tx[5]; a span is positioned by its top edge
      top: tx[5] - fontSize,
      fontSize,
      width: item.width * viewport.scale,
    })
  }
  return spans
}
