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
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-xl">
        <header className="mb-6 text-center">
          <h1 className="text-3xl font-semibold tracking-tight">P2P Drop</h1>
          <p className="mt-2 text-sm text-slate-400">
            Zero-knowledge, end-to-end encrypted sharing — your keys never leave the browser.
          </p>
        </header>

        <nav className="mb-4 flex gap-2 rounded-xl border border-slate-800 bg-slate-900 p-1.5">
          <button
            type="button"
            onClick={() => setMode('drop')}
            aria-current={mode === 'drop' ? 'page' : undefined}
            className={`flex-1 rounded-lg px-4 py-2 text-sm font-medium transition ${
              mode === 'drop'
                ? 'bg-violet-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Dead Drop
          </button>
          <button
            type="button"
            onClick={() => setMode('p2p')}
            aria-current={mode === 'p2p' ? 'page' : undefined}
            className={`flex-1 rounded-lg px-4 py-2 text-sm font-medium transition ${
              mode === 'p2p'
                ? 'bg-violet-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Live P2P
          </button>
        </nav>

        {mode === 'drop' ? <DeadDropCreator /> : <LiveP2P />}

        <p className="mt-4 text-center text-xs text-slate-600">
          The server only stores opaque AES-256-GCM ciphertext. The decryption key travels in the
          link&apos;s <code className="font-mono">#fragment</code> and is never sent over the network.
        </p>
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

/** Standalone join page with the same chrome as Home. */
function LiveRoomPage({ roomId }: { roomId: string }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-xl">
        <header className="mb-6 text-center">
          <h1 className="text-3xl font-semibold tracking-tight">P2P Drop</h1>
          <p className="mt-2 text-sm text-slate-400">Live peer-to-peer session</p>
        </header>
        <LiveP2P roomId={roomId} />
        <p className="mt-4 text-center text-xs text-slate-600">
          The key came from this link&apos;s <code className="font-mono">#fragment</code> — it is
          never sent to any server.
        </p>
      </div>
    </main>
  )
}

export default App
