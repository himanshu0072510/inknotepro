/** Hand a blob to the browser as a download. */
export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  // the click has queued the download; the object URL can be released afterwards
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** A filename-safe version of a notebook title. */
export function fileStem(title: string): string {
  return title.replace(/[^\w\- ]+/g, '').trim() || 'notebook'
}
