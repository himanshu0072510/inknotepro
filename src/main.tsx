import { createRoot } from 'react-dom/client'
import App from './App'
import { reportStorageError } from './store/health'
import { openFiles } from './store/opened'
import './styles/tokens.css'
import './styles/themes.css'
import './styles/motion.css'
import './styles.css'

// A failure that would otherwise only reach the console — an uncaught exception, a rejected
// promise nobody awaited — is reported through the same banner as a failed write, so nothing
// dies silently behind a page that still looks fine. Resource loads (`<img>` 404s) have no
// `error` object and are left to the console; the crash probe is caught by the ErrorBoundary.
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    if (!e.error) return
    if (e.error.message === 'crash probe: thrown on purpose by the dev-only CrashProbe') return
    reportStorageError(e.error, 'running the app')
  })

  window.addEventListener('unhandledrejection', (e) => {
    if (e.reason instanceof Error && e.reason.message === 'crash probe: thrown on purpose by the dev-only CrashProbe') return
    reportStorageError(e.reason ?? e, 'running the app')
  })
}

// Production builds also register the offline shell (public/sw.js), so an installed app opens
// without a network. It is deliberately not registered while running from `vite dev` — the dev
// server is what the e2e suites drive, and a cache must never answer for it.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('sw.js', location.href)).catch(() => {
    // A worker that cannot register costs offline starts and installs, nothing else.
  })
}

// Installed apps can be handed files by the OS ("Open with InkNote", or a share): the manifest's
// file_handlers name this app for PDFs. The files arrive here after the window is up, so they are
// passed to the library through the queue and imported like any other PDF.
const launchQueue = (
  window as unknown as { launchQueue?: { setConsumer: (cb: (params: { files?: File[] }) => void) => void } }
).launchQueue
launchQueue?.setConsumer((params) => {
  if (params.files?.length) openFiles(params.files)
})

createRoot(document.getElementById('root')!).render(<App />)
