/**
 * Shared file display/download helpers used by both sharing modes.
 */
import type { Bytes } from './crypto'

export interface FilePayload {
  name: string
  mime: string
  bytes: Bytes
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Hand a decrypted file to the browser's download machinery. */
export function downloadFile(file: FilePayload): void {
  const blob = new Blob([file.bytes], { type: file.mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
