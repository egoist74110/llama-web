import { groupArgs, groupValue, splitArgs } from './args'
import type { Profile, Settings } from './config'
import { VIDEO_QUALITY, type VideoPreprocess } from './video-quality'

/** Conservative estimate only: vision projectors and tokenizers differ across models. */
export function frameBudget(json: any, quality: VideoPreprocess['quality'], context: number): number {
  const { maxFrames, maxEdge } = VIDEO_QUALITY[quality]
  const requested = Number(json.max_completion_tokens ?? json.max_tokens)
  const output = requested > 0 ? requested : Math.min(2048, Math.floor(context / 4))
  let tokens = 384 + output
  for (const message of json.messages ?? []) {
    tokens += 12
    if (typeof message?.content === 'string') tokens += Math.ceil(Buffer.byteLength(message.content) / 2)
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (typeof part?.text === 'string') tokens += Math.ceil(Buffer.byteLength(part.text) / 2)
      if (part?.type === 'image_url' || part?.type === 'input_image') tokens += 1024
    }
  }
  if (json.tools) tokens += Math.ceil(Buffer.byteLength(JSON.stringify(json.tools)) / 2)
  const perFrame = 64 + Math.ceil(maxEdge / 28) ** 2
  return Math.max(0, Math.min(maxFrames, Math.floor((context - tokens) / perFrame)))
}

export function videoContext(settings: Settings, profile?: Profile, requested?: string | null) {
  let limit = 32768
  if (profile) {
    const defaults = settings.llamacpp.acceleration === 'cpu' ? settings.defaultsCpu : settings.defaults
    limit = Number(profile.overrides.ctxSize ?? defaults.ctxSize) || limit
    for (const args of [defaults.extraArgs, profile.extraArgs]) {
      for (const group of groupArgs(splitArgs(args ?? ''))) {
        const n = Number(groupValue(group))
        if (group.canon === '--ctx-size' && n > 0) limit = n
      }
    }
  }
  const hint = Number(requested)
  return Number.isSafeInteger(hint) && hint > 0 ? Math.min(limit, hint) : limit
}
