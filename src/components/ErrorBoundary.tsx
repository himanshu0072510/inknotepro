import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'

/**
 * The last line of defence: a render error used to leave a blank page, which for someone with
 * an hour of marking in this tab is indistinguishable from losing it. The screen below says
 * what actually happened (nothing was deleted), offers the two ways out, and keeps the details
 * behind a disclosure so a report can be copied.
 */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // keep it in the console for a bug report; the screen keeps it for copying too
    console.warn('InkNote: render error', error, info.componentStack)
  }

  /** Back to the library resets the boundary: the notebook is re-opened from the database. */
  private recover = () => {
    location.hash = ''
    this.setState({ error: null })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const detail = `${error.name}: ${error.message}\n${error.stack ?? ''}`.trim()
    return (
      <div className="crash-screen" data-crash>
        <div className="crash-card">
          <h1>InkNote hit a problem</h1>
          <p>
            Your notebooks are stored in this browser, not in the page that just failed, so nothing here has been
            deleted. Reload, or open the library and try the notebook again.
          </p>
          <div className="crash-actions">
            <button className="pill-btn primary" onClick={() => location.reload()} data-crash-reload>
              Reload InkNote
            </button>
            <button className="pill-btn" onClick={this.recover} data-crash-recover>
              Go to the library
            </button>
          </div>
          <details className="crash-details" data-crash-details>
            <summary>What went wrong</summary>
            <pre>{detail}</pre>
            <button
              className="pill-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(detail).catch(() => {})
              }}
            >
              Copy details
            </button>
          </details>
        </div>
      </div>
    )
  }
}

/**
 * A crash the e2e suite can ask for. A render error has to happen inside React to prove the
 * boundary works, and no ordinary user path throws one on demand, so in development only this
 * component offers `window.__inknoteCrash()`. It is compiled out of production builds.
 */
export function CrashProbe() {
  const [boom, setBoom] = useState(false)

  useEffect(() => {
    if (!import.meta.env.DEV) return
    const w = window as unknown as { __inknoteCrash?: () => void }
    w.__inknoteCrash = () => setBoom(true)
    return () => {
      delete w.__inknoteCrash
    }
  }, [])

  if (boom) throw new Error('crash probe: thrown on purpose by the dev-only CrashProbe')
  return null
}
