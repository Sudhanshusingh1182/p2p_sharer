import { useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { copyText, selectElementText } from '../lib/clipboard'

interface QrModalProps {
  url: string
  title?: string
  onClose: () => void
}

/**
 * Shareable-link display: QR code + full URL + copy button.
 * Used for Dead Drop share links (M2) and P2P pairing links (M3).
 */
export function QrModal({ url, title = 'Scan or share this link', onClose }: QrModalProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const urlRef = useRef<HTMLParagraphElement>(null)

  async function copyLink() {
    if (await copyText(url)) {
      setCopyState('copied')
      window.setTimeout(() => setCopyState('idle'), 2000)
    } else {
      // Clipboard blocked — select the URL so Ctrl+C still works.
      setCopyState('failed')
      if (urlRef.current) selectElementText(urlRef.current)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-lg font-semibold text-slate-100">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 flex justify-center rounded-xl bg-white p-4">
          <QRCodeSVG value={url} size={208} marginSize={0} />
        </div>

        <p
          ref={urlRef}
          onClick={() => urlRef.current && selectElementText(urlRef.current)}
          title="Click to select"
          className="mt-4 cursor-pointer break-all rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-300"
        >
          {url}
        </p>

        <button
          type="button"
          onClick={copyLink}
          className="mt-3 w-full rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
        >
          {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy link'}
        </button>

        {copyState === 'failed' && (
          <p className="mt-2 text-center text-xs leading-relaxed text-amber-400">
            Automatic copy was blocked — the link is selected; press Ctrl+C to copy it.
          </p>
        )}

        <p className="mt-3 text-center text-xs text-slate-500">
          The decryption key lives in the link&apos;s <code className="font-mono">#fragment</code> —
          it never reaches the server.
        </p>
      </div>
    </div>
  )
}
