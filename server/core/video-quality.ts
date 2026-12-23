// Shared by the gateway and the settings form. No platform-specific dependencies.
export const VIDEO_QUALITY = {
  fast: { maxFrames: 8, maxEdge: 512 },
  balanced: { maxFrames: 32, maxEdge: 768 },
  detailed: { maxFrames: 64, maxEdge: 1024 },
  deep: { maxFrames: 128, maxEdge: 1280 },
} as const

export const VIDEO_MODES = ['native', 'auto', 'frames'] as const
export const VIDEO_AUTO_MIB = 32

export interface VideoPreprocess {
  mode: typeof VIDEO_MODES[number]
  quality: keyof typeof VIDEO_QUALITY
}

export const DEFAULT_VIDEO: Readonly<VideoPreprocess> = { mode: 'native', quality: 'balanced' }

export const isVideoMode = (value: unknown): value is VideoPreprocess['mode'] =>
  VIDEO_MODES.some(mode => mode === value)

export const isVideoQuality = (value: unknown): value is VideoPreprocess['quality'] =>
  typeof value === 'string' && Object.hasOwn(VIDEO_QUALITY, value)
