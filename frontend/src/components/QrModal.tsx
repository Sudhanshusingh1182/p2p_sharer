import { useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { copyText, selectElementText } from '../lib/clipboard'

interface QrModalProps {
  url: string
  title?: string
  onClose: () => void
}

/** QR code + full URL + copy button. Used for share links. */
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="w-full max-w-sm rounded-lg border border-gray-200 bg-white p-4 shadow-lg sm:p-5"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 flex justify-center rounded-md border border-gray-100 bg-gray-50 p-4">
          <QRCodeSVG value={url} size={208} marginSize={0} />
        </div>

        <p
          ref={urlRef}
          onClick={() => urlRef.current && selectElementText(urlRef.current)}
          title="Click to select"
          className="mt-4 cursor-pointer break-all rounded-md border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-relaxed text-gray-700"
        >
          {url}
        </p>

        <button
          type="button"
          onClick={copyLink}
          className="mt-3 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700"
        >
          {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy link'}
        </button>

        {copyState === 'failed' && (
          <p className="mt-2 text-center text-xs text-amber-700">
            Automatic copy was blocked — the link is selected; press Ctrl+C.
          </p>
        )}
      </div>
    </div>
  )
}
