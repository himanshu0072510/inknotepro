// Files the app was asked to open from the outside, and the launch parameters that came with them.
//
// A PDF opened with "Open with InkNote" (or shared into the installed app) arrives *after* the
// window is already up, and it may arrive before the library has mounted. The files are queued
// here, so whoever is ready first — the launch consumer or the library — finds them.

type Handler = (files: File[]) => void

const queue: File[] = []
const handlers = new Set<Handler>()

/** Hand files to the app: to a listener if one is attached, into the queue if not. */
export function openFiles(files: File[]): void {
  if (!files.length) return
  if (handlers.size === 0) {
    queue.push(...files)
    return
  }
  for (const h of handlers) h(files)
}

/** Whatever arrived before anyone was listening. */
export function takeQueuedFiles(): File[] {
  return queue.splice(0, queue.length)
}

export function onOpenFiles(handler: Handler): () => void {
  handlers.add(handler)
  return () => {
    handlers.delete(handler)
  }
}

export function isPdfFile(file: File): boolean {
  return /\.pdf$/i.test(file.name) || file.type === 'application/pdf'
}

export type LaunchAction = 'new' | 'import' | 'library'

/** What the app was launched for (?action=new from an app shortcut, ?open=pdf from a PDF). */
export function launchAction(): LaunchAction | null {
  const params = new URLSearchParams(location.search)
  const action = params.get('action')
  if (action === 'new' || action === 'import' || action === 'library') return action
  return params.get('open') === 'pdf' ? 'library' : null
}

/** Drop the launch parameters, so a reload does not repeat the action. */
export function clearLaunchParams(): void {
  const url = new URL(location.href)
  url.searchParams.delete('action')
  url.searchParams.delete('open')
  history.replaceState(null, '', url.pathname + url.search + url.hash)
}
