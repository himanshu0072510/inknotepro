import { useEffect, useState } from 'react'
import Library from './components/Library'
import NotebookView from './components/NotebookView'
import StorageHealthBanner from './components/StorageHealthBanner'
import ErrorBoundary, { CrashProbe } from './components/ErrorBoundary'

type Route = { name: 'library' } | { name: 'notebook'; id: string }

function parseHash(): Route {
  const m = location.hash.match(/^#\/nb\/(.+)$/)
  return m ? { name: 'notebook', id: decodeURIComponent(m[1]) } : { name: 'library' }
}

export default function App() {
  const [route, setRoute] = useState<Route>(parseHash)

  useEffect(() => {
    const onHash = () => setRoute(parseHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const open = (id: string) => {
    location.hash = `#/nb/${encodeURIComponent(id)}`
  }
  const exit = () => {
    location.hash = ''
  }

  return (
    <ErrorBoundary>
      <>
        <StorageHealthBanner />
        {route.name === 'notebook' ? (
          <NotebookView key={route.id} notebookId={route.id} onExit={exit} />
        ) : (
          <Library onOpen={open} />
        )}
        <CrashProbe />
      </>
    </ErrorBoundary>
  )
}
