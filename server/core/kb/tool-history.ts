import { createHash } from 'node:crypto'
import { callsOfMessage, type ToolCall } from './tool-loop'
import type { RequestMeta } from '../request-log'

// A gateway tool turn is invisible to the client. Match continuations against the
// visible transcript, never a global "already read" flag or a client-supplied claim.
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const assistant = (prefix: string, text: unknown, calls: ToolCall[]) =>
  hash([prefix, 'assistant', calls.length ? null : text || null, calls.map(c => [c.id, c.name, c.arguments])])

interface Entry {
  guide?: string
  pending?: { binding: string, calls: ToolCall[] }
  expires: number
}

export function createToolHistory(now = Date.now) {
  const entries = new Map<string, Entry>()
  function prune() {
    for (const [key, value] of entries) {
      if (value.expires > now()) break
      entries.delete(key)
    }
  }
  return (meta: RequestMeta | undefined, model: unknown, messages: any[], guideText: string, binding: string) => {
    prune()
    const guide = hash([guideText])
    let prefix = hash([meta?.keyId, meta?.keyName, meta?.ip, model])
    let hasUser = false
    let read = false
    let pending: Entry['pending']
    const waiting = new Set<string>()
    for (const m of messages) {
      if (m?.role === 'tool') {
        if (!waiting.delete(m.tool_call_id)) pending = undefined
        prefix = hash([prefix, 'tool', m.tool_call_id, m.content])
        continue
      }
      pending = undefined
      waiting.clear()
      if (m?.role === 'assistant') {
        const calls = callsOfMessage(m)
        prefix = assistant(prefix, m.content, calls)
        const hit = entries.get(prefix)
        if (hit?.guide === guide) read = true
        if (binding && hit?.pending?.binding === binding) {
          pending = hit.pending
          for (const c of calls) waiting.add(c.id)
        }
      } else {
        if (m?.role === 'user') hasUser = true
        prefix = hash([prefix, m?.role, m?.content])
      }
    }
    return {
      read,
      resume: waiting.size ? undefined : pending?.calls,
      remember(text: string | null, client: ToolCall[], kb: ToolCall[], didRead: boolean) {
        if (!hasUser || (!text && !client.length)) return
        // Never cache knowledge results. Only hold small pending arguments until
        // a matching tool reply arrives; permissions are resolved afresh then.
        const args = binding && client.length && kb.length && kb.length <= 8 ? JSON.stringify(kb) : ''
        const defer = args && args.length <= 8192
        if (!didRead && !defer) return
        const key = assistant(prefix, text, client)
        entries.delete(key)
        if (entries.size >= 512) entries.delete(entries.keys().next().value!)
        entries.set(key, {
          guide: didRead ? guide : undefined,
          pending: defer ? { binding, calls: JSON.parse(args) } : undefined,
          expires: now() + 30 * 60_000,
        })
      },
    }
  }
}
