// Writing a PDF by hand.
//
// A notebook export is a small job for the format: a page is a sheet of paper with ink on it.
// InkNote paints each page by *drawing* it — the paper, the ruled lines, the strokes, the typed
// words — and the export writes those same drawing calls out as PDF operators. The ink becomes
// real vector paths and the words become real text: the file stays sharp at any zoom, can be
// searched, and is a fraction of the size a picture of a page would be.
//
// What cannot be drawn — a scanned document, a photograph — is carried as an image, which is
// what images are for.
//
// This file is the only place that knows the format's grammar: a catalog, a page tree, a
// content stream a page, and the cross-reference table that says where every object landed.

/** A graphics state a page asks for: how transparent the ink is, and how it blends. */
export interface PdfGraphicsState {
  /** the alpha both the fill and the stroke carry */
  alpha: number
  /** how the ink sits on what is already there */
  blend: 'Normal' | 'Multiply'
}

/** An image a page refers to: raw samples, or a JPEG carried as it is. */
export interface PdfImageInput {
  /** the name the content stream uses (`/IMb0 Do`) */
  name: string
  width: number
  height: number
  /** raw RGB samples, three bytes a pixel */
  rgb?: Uint8Array
  /** a JPEG's own bytes, embedded without being re-encoded */
  jpeg?: Uint8Array
  /** one byte a pixel: what may be seen through the picture */
  alpha?: Uint8Array
  /** the colour space the samples are in */
  colorSpace?: 'DeviceRGB' | 'DeviceGray' | 'DeviceCMYK'
}

/** One page of the export: its size in points, what is drawn on it, and what it refers to. */
export interface PdfPageInput {
  /** the page's width in points (1/72 inch) */
  ptWidth: number
  /** the page's height in points */
  ptHeight: number
  /** the content stream, in page units (1/96 inch) */
  ops: string
  /** the images the page draws */
  images: PdfImageInput[]
  /** the graphics states the page names, by the name the content stream uses */
  states: Map<string, PdfGraphicsState>
}

/** zlib-deflate, or null when the browser has no CompressionStream (then raw samples go in). */
async function deflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  } catch {
    return null
  }
}

/** trim a number for the PDF's own arithmetic: 595.50 -> 595.5, 12.00 -> 12 */
export const pdfNum = (v: number): string => {
  const s = v.toFixed(2)
  return s.replace(/\.?0+$/, '')
}

/** Page units are 1/96 inch and PDF points are 1/72 inch. */
const UNIT = 0.75

/**
 * Serialise pages into a PDF. Takes an async generator so a long notebook never holds more
 * than one page in memory: each is written out and released as it is built.
 */
export async function writePdf(source: AsyncIterable<PdfPageInput>): Promise<Blob> {
  const enc = new TextEncoder()
  const parts: BlobPart[] = []
  let len = 0
  const put = (u: Uint8Array | string): void => {
    const b = typeof u === 'string' ? enc.encode(u) : u
    parts.push(b as BlobPart)
    len += b.length
  }

  const offsets = new Map<number, number>()
  const emit = (numObj: number, body: string | { dict: string; data: Uint8Array }): void => {
    offsets.set(numObj, len)
    if (typeof body === 'string') {
      put(`${numObj} 0 obj\n${body}\nendobj\n`)
      return
    }
    put(`${numObj} 0 obj\n${body.dict}\nstream\n`)
    put(body.data)
    put('\nendstream\nendobj\n')
  }

  put('%PDF-1.7\n')
  put(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])) // binary marker

  // 1 catalog, 2 pages (written last, when the page tree is known), 3..5 the three faces
  let next = 1
  const alloc = (): number => next++
  const catalog = alloc()
  const pagesObj = alloc()
  const fonts: Record<string, number> = {}
  for (const [name, base] of [
    ['F1', 'Helvetica'],
    ['F2', 'Times-Roman'],
    ['F3', 'Courier'],
  ]) {
    const id = alloc()
    fonts[name] = id
    emit(id, `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`)
  }

  const kids: number[] = []
  for await (const page of source) {
    // the images and the graphics states this page names, given object numbers of their own
    const imageIds = new Map<string, number>()
    for (const img of page.images) {
      const id = alloc()
      imageIds.set(img.name, id)
      await emitImage(emit, id, img, alloc)
    }
    const stateIds = new Map<string, number>()
    for (const [name, st] of page.states) {
      const id = alloc()
      stateIds.set(name, id)
      emit(
        id,
        `<< /Type /ExtGState /ca ${pdfNum(st.alpha)} /CA ${pdfNum(st.alpha)} /BM /${st.blend} >>`,
      )
    }

    // the content stream: the page's own drawing, in page units, with the page's flip
    const body = `q ${pdfNum(UNIT)} 0 0 ${pdfNum(-UNIT)} 0 ${pdfNum(page.ptHeight)} cm\n${page.ops}\nQ`
    const raw = enc.encode(body)
    const packed = await deflate(raw)
    const contentId = alloc()
    emit(contentId, {
      dict: `<< /Length ${(packed ?? raw).length}${packed ? ' /Filter /FlateDecode' : ''} >>`,
      data: packed ?? raw,
    })

    const fontRes = Object.entries(fonts)
      .map(([name, id]) => `/${name} ${id} 0 R`)
      .join(' ')
    const stateRes = [...stateIds.entries()].map(([name, id]) => `/${name} ${id} 0 R`).join(' ')
    const imageRes = [...imageIds.entries()].map(([name, id]) => `/${name} ${id} 0 R`).join(' ')
    const pageId = alloc()
    kids.push(pageId)
    emit(
      pageId,
      `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${pdfNum(page.ptWidth)} ${pdfNum(page.ptHeight)}] ` +
        `/Resources << /Font << ${fontRes} >>${stateRes ? ` /ExtGState << ${stateRes} >>` : ''}` +
        `${imageRes ? ` /XObject << ${imageRes} >>` : ''} >> /Contents ${contentId} 0 R >>`,
    )
  }

  if (!kids.length) throw new Error('there is nothing to export')

  emit(catalog, `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`)
  emit(pagesObj, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`)

  const xref = len
  const size = next
  put(`xref\n0 ${size}\n`)
  put('0000000000 65535 f \n')
  for (let i = 1; i < size; i++) put(`${String(offsets.get(i) ?? 0).padStart(10, '0')} 00000 n \n`)
  put(`trailer\n<< /Size ${size} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`)

  return new Blob(parts, { type: 'application/pdf' })
}

/**
 * Write one image object. Raw samples are deflated; a JPEG is carried as it is, so a
 * photograph in a note keeps the file it came in as. A picture with transparency gets a soft
 * mask: the alpha channel beside it, so the paper shows through where the picture does not.
 */
async function emitImage(
  emit: (num: number, body: string | { dict: string; data: Uint8Array }) => void,
  id: number,
  img: PdfImageInput,
  alloc: () => number,
): Promise<void> {
  let smask = ''
  if (img.alpha && img.alpha.length === img.width * img.height) {
    const packed = await deflate(img.alpha)
    const data = packed ?? img.alpha
    const maskId = alloc()
    smask = ` /SMask ${maskId} 0 R`
    emit(maskId, {
      dict:
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
        `/ColorSpace /DeviceGray /BitsPerComponent 8${packed ? ' /Filter /FlateDecode' : ''} /Length ${data.length} >>`,
      data,
    })
  }
  if (img.jpeg) {
    const space = img.colorSpace ?? 'DeviceRGB'
    // a CMYK photograph is stored inverted, and the reader has to be told so
    const decode = space === 'DeviceCMYK' ? ' /Decode [1 0 1 0 1 0 1 0]' : ''
    emit(id, {
      dict:
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
        `/ColorSpace /${space} /BitsPerComponent 8 /Filter /DCTDecode${decode}${smask} /Length ${img.jpeg.length} >>`,
      data: img.jpeg,
    })
    return
  }
  const rgb = img.rgb ?? new Uint8Array(img.width * img.height * 3)
  const packed = await deflate(rgb)
  emit(id, {
    dict:
      `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8${packed ? ' /Filter /FlateDecode' : ''}${smask} /Length ${(packed ?? rgb).length} >>`,
    data: packed ?? rgb,
  })
}
