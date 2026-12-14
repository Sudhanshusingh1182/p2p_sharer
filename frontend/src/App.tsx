import { useState } from 'react'
import { DeadDropCreator, DeadDropReceiver } from './components/DeadDrop'
import { LiveP2P } from './components/LiveP2P'

/** `/d/<dropId>` — the receiver route. */
const DROP_ROUTE = /^\/d\/([A-Za-z0-9_-]+)\/?$/
/** `/p2p/<roomId>` — the live session route (the key rides in the #fragment). */
const P2P_ROUTE = /^\/p2p\/([A-Za-z0-9_-]+)\/?$/

function currentDropId(): string | null {
  const match = DROP_ROUTE.exec(window.location.pathname)
  return match ? match[1]! : null
}

function currentRoomId(): string | null {
  const match = P2P_ROUTE.exec(window.location.pathname)
  return match ? match[1]! : null
}

type Mode = 'drop' | 'p2p'

function Home() {
  const [mode, setMode] = useState<Mode>('drop')
  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 p-4 sm:p-6">
      <div className="w-full max-w-xl">
        <header className="mb-4 text-center">
          <h1 className="text-2xl font-semibold text-gray-900">P2P Drop</h1>
        </header>

        <nav className="mb-4 flex gap-1 rounded-lg border border-gray-200 bg-gray-100 p-1">
          <button
            type="button"
            onClick={() => setMode('drop')}
            aria-current={mode === 'drop' ? 'page' : undefined}
            className={`flex-1 rounded-md px-4 py-1.5 text-sm font-medium transition ${
              mode === 'drop'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            Dead Drop
          </button>
          <button
            type="button"
            onClick={() => setMode('p2p')}
            aria-current={mode === 'p2p' ? 'page' : undefined}
            className={`flex-1 rounded-md px-4 py-1.5 text-sm font-medium transition ${
              mode === 'p2p'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            Live P2P
          </button>
        </nav>

        {mode === 'drop' ? <DeadDropCreator /> : <LiveP2P />}
      </div>
    </main>
  )
}

function App() {
  const dropId = currentDropId()
  if (dropId) return <DeadDropReceiver dropId={dropId} />
  const roomId = currentRoomId()
  if (roomId) return <LiveRoomPage roomId={roomId} />
  return <Home />
}

/** Standalone join page for `/p2p/{roomId}` links. */
function LiveRoomPage({ roomId }: { roomId: string }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 p-4 sm:p-6">
      <div className="w-full max-w-xl">
        <header className="mb-4 text-center">
          <h1 className="text-2xl font-semibold text-gray-900">P2P Drop</h1>
        </header>
        <LiveP2P roomId={roomId} />
      </div>
    </main>
  )
}

export default App
