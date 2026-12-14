// Storage health: what the app does when a write fails.
//
// IndexedDB writes are fire-and-forget in a few places (a debounced page save, a delete that
// nobody awaits). A failure there used to disappear into the console, which for a note-taking
// app is the worst possible outcome: the note looks saved and is not. Every write path reports
// here instead, and the UI shows one banner with the reason and a way back.

export interface HealthReport {
  id: number
  /** what the app was doing, in the user's terms ("saving page 3 of Physics") */
  what: string
  /** the message to show */
  message: string
  /** the raw error, for the details disclosure and for bug reports */
  detail: string
  /** 'storage' | 'other' */
  kind: 'storage' | 'other'
  at: number
}

let nextId = 1
let report: HealthReport | null = null
const listeners = new Set<(r: HealthReport | null) => void>()

/**
 * Turn whatever was thrown into something a person can act on. The two failures that really
 * happen are running out of quota and a second tab holding an older database version.
 */
export function describeError(err: unknown): string {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    if (err.name === 'QuotaExceededError') {
      return "This device is out of room for the browser's storage. Free some space (Storage in the library) and try again."
    }
    if (err.name === 'InvalidStateError' || err.name === 'UnknownError') {
      return 'The browser refused the write, which it does when another InkNote tab is open on an older version of the app. Close the other tabs and reload.'
    }
  }
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

function detailOf(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  return String(err)
}

/** Record a failed write and tell the UI. The error is still the caller's to rethrow. */
export function reportStorageError(err: unknown, what: string): HealthReport {
  report = {
    id: nextId++,
    what,
    message: describeError(err),
    detail: detailOf(err),
    at: Date.now(),
    kind: what.startsWith('saving') ? 'storage' : 'other',
  }
  for (const fn of listeners) fn(report)
  return report
}

/** A write went through: take the banner down. */
export function clearStorageError(): void {
  if (!report) return
  report = null
  for (const fn of listeners) fn(null)
}

export function currentHealth(): HealthReport | null {
  return report
}

export function onHealthChange(fn: (r: HealthReport | null) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
