/** Loads and decodes one image side; the element is what the pixel diff reads. */
export interface LoadedImage {
  img: HTMLImageElement
  width: number
  height: number
}

export function loadImage(url: string, signal?: AbortSignal): Promise<LoadedImage> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    const onAbort = () => { img.removeAttribute('src'); reject(new DOMException('cancelled', 'AbortError')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    img.onload = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve({ img, width: img.naturalWidth, height: img.naturalHeight })
    }
    img.onerror = () => {
      signal?.removeEventListener('abort', onAbort)
      reject(new Error('image failed to load'))
    }
    // `img` is an HTMLImageElement (decode-only, cannot execute script) and
    // `url` is a gateway file-diff route or a blob: URL built from its bytes.
    // nosemgrep: semgrep.kirocrew.frontend-external-script-inject
    img.src = url
  })
}
