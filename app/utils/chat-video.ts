// Uploaded media are references, never URLs. File objects live only in the unsent draft.
export interface ChatVideo {
  id: string
  name: string
  size: number
  expiresAt: number
  unavailable?: boolean
}

export interface VideoLimits {
  maxBytes: number
  localMaxBytes?: number
  chunkBytes: number
  ttlMs: number
}

export interface VideoState {
  id: string
  size: number
  offset: number
  ready: boolean
  expiresAt: number
}

const endpoint = '/v1/video-files'
const validId = (id: string) => typeof id === 'string' && /^vf_[0-9a-f]{32}$/.test(id)
export const MAX_VIDEO_FILES = 8
export const DEFAULT_LIMITS: VideoLimits = {
  maxBytes: 2 * 1024 ** 3, chunkBytes: 8 * 1024 ** 2, ttlMs: 30 * 60 * 1000,
}

export class VideoUploadError extends Error {
  constructor(readonly status: number) { super(String(status)) }
}

async function readJson(doFetch: typeof fetch, path: string, init: RequestInit): Promise<any> {
  const res = await doFetch(path, { ...init, cache: 'no-store', redirect: 'error' })
  if (!res.ok) throw new VideoUploadError(res.status)
  return res.json()
}

export async function videoLimits(doFetch: typeof fetch, signal: AbortSignal, hostname: string): Promise<VideoLimits> {
  const limits = await readJson(doFetch, endpoint, { signal })
  const { maxBytes, chunkBytes, ttlMs, localMaxBytes } = limits
  if (![maxBytes, chunkBytes, ttlMs].every(n => Number.isSafeInteger(n) && n > 0)) throw new VideoUploadError(0)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
  return {
    maxBytes, chunkBytes: Math.min(DEFAULT_LIMITS.chunkBytes, chunkBytes), ttlMs,
    ...(local && Number.isSafeInteger(localMaxBytes) && localMaxBytes > maxBytes ? { localMaxBytes } : {}),
  }
}

function checked(state: VideoState, size: number, id?: string): VideoState {
  if (!state || !validId(state.id) || (id !== undefined && id !== state.id) || state.size !== size ||
      !Number.isSafeInteger(state.offset) || state.offset < 0 || state.offset > size ||
      state.ready !== (state.offset === size) || !Number.isFinite(state.expiresAt)) throw new VideoUploadError(0)
  return state
}

/** A lost PATCH response is retried from the gateway's confirmed offset. */
async function status(doFetch: typeof fetch, id: string, size: number, signal: AbortSignal): Promise<VideoState | null> {
  if (!validId(id)) return null
  try {
    return checked(await readJson(doFetch, endpoint + '/' + id, { signal }), size, id)
  } catch (e) {
    if (e instanceof VideoUploadError && (e.status === 404 || e.status === 410)) return null
    throw e
  }
}

export async function uploadVideo(
  doFetch: typeof fetch, file: File, limits: VideoLimits, signal: AbortSignal,
  progress: (state: VideoState) => void, resume?: string,
): Promise<ChatVideo> {
  if (file.size > (limits.localMaxBytes ?? limits.maxBytes)) throw new VideoUploadError(413)
  if (!file.size || !Number.isSafeInteger(limits.chunkBytes) || limits.chunkBytes <= 0) throw new VideoUploadError(0)
  signal.throwIfAborted()
  let state = resume ? await status(doFetch, resume, file.size, signal) : null
  if (!state) {
    state = checked(await readJson(doFetch, endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ size: file.size, ...(file.size > limits.maxBytes ? { local: true } : {}) }), signal,
    }), file.size)
  }
  progress(state)
  while (!state.ready) {
    signal.throwIfAborted()
    const end = Math.min(file.size, state.offset + limits.chunkBytes)
    state = checked(await readJson(doFetch, endpoint + '/' + state.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/octet-stream', 'Upload-Offset': String(state.offset) },
      body: await file.slice(state.offset, end).arrayBuffer(),
      signal,
    }), file.size, state.id)
    if (state.offset !== end) throw new VideoUploadError(0)
    progress(state)
  }
  signal.throwIfAborted()
  return { id: state.id, name: file.name, size: file.size, expiresAt: state.expiresAt }
}

/** Only the server decides expiry. Local timestamps may be stale after a previous inference. */
export async function checkVideos(doFetch: typeof fetch, refs: ChatVideo[], signal: AbortSignal): Promise<boolean> {
  let ok = true
  const states = new Map<string, VideoState | null>()
  for (const ref of refs) {
    if (!states.has(ref.id)) states.set(ref.id, await status(doFetch, ref.id, ref.size, signal))
    const current = states.get(ref.id)
    if (current?.ready) {
      ref.expiresAt = current.expiresAt
      delete ref.unavailable
    } else {
      ref.unavailable = true
      ok = false
    }
  }
  return ok
}

/** Best-effort cleanup. Abandoned uploads are also covered by the gateway's idle timeout. */
export async function deleteVideo(doFetch: typeof fetch, id: string) {
  if (!validId(id)) return
  try { await doFetch(endpoint + '/' + id, { method: 'DELETE', redirect: 'error', keepalive: true }) } catch {}
}
