import { addUsage, hasUsage, type ToolCall, type Usage } from './kb/tool-loop'

export const responsesPath = /^\/v1\/responses\/?$/

export function inputMessages(input: any) {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  if (!Array.isArray(input)) return null
  const messages: any[] = []
  for (const item of input) {
    if (item?.type === 'function_call') {
      let previous = messages.at(-1)
      if (!previous?.tool_calls) {
        previous = { role: 'assistant', tool_calls: [] }
        messages.push(previous)
      }
      previous.tool_calls.push({ id: item.call_id, function: { name: item.name, arguments: item.arguments } })
    } else if (item?.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output })
    } else if (item?.role) {
      const content = Array.isArray(item.content)
        ? item.content.filter((p: any) => ['input_text', 'output_text'].includes(p?.type)).map((p: any) => p.text).join('\n')
        : item.content
      messages.push({ role: item.role, content })
    }
  }
  return messages
}

// Convert only newly appended definitions. Responses defaults to strict schemas.
export function flattenTools(json: any, start: number) {
  for (let i = start; i < json.tools.length; i++) {
    json.tools[i] = { type: 'function', ...json.tools[i].function, strict: false }
  }
}

export function responseText(obj: any): string {
  if (!Array.isArray(obj?.output)) return ''
  return obj.output.flatMap((x: any) => x?.type === 'message' && Array.isArray(x.content) ? x.content : [])
    .filter((p: any) => p?.type === 'output_text').map((p: any) => p.text).join('\n')
}

export function responseCalls(obj: any): ToolCall[] {
  if (!Array.isArray(obj?.output) || (obj.status && obj.status !== 'completed')) return []
  return obj.output.filter((x: any) => x?.type === 'function_call' && typeof x.call_id === 'string')
    .map((x: any) => ({ id: x.call_id, name: x.name, arguments: x.arguments ?? '' }))
}

export function respond(json: any, obj: any, calls: ToolCall[], results: string[]) {
  if (typeof json.input === 'string') json.input = [{ role: 'user', content: json.input }]
  // Replay reasoning alongside calls, including encrypted reasoning for stateless upstreams.
  json.input.push(...obj.output, ...calls.map((c, i) => ({ type: 'function_call_output', call_id: c.id, output: results[i] })))
}

export function mergeResponseUsage(obj: any, prior: Usage) {
  if (!hasUsage(prior)) return
  const total = addUsage(prior, obj.usage)
  obj.usage = { ...obj.usage, input_tokens: total.prompt_tokens, output_tokens: total.completion_tokens, total_tokens: total.total_tokens }
}

function hidden(item: any, names: readonly string[]) {
  return item?.type === 'function_call' && names.includes(item.name)
}

export function stripResponse(obj: any, names: readonly string[], fallback: string) {
  obj.output = obj.output.filter((x: any) => !hidden(x, names))
  if (!obj.output.some((x: any) => x?.type !== 'reasoning')) {
    obj.output.push({ type: 'message', id: 'msg_limit', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: fallback, annotations: [] }] })
  }
}

// Keep the lifecycle of intermediate responses private, including argument deltas.
export class ResponsesRound {
  private events: string[] = []
  private items: any[] = []
  private holdingCalls = false
  response: any
  get content() { return responseText(this.response) }
  reasoning = ''
  get usage() { return this.response?.usage }
  calls() { return responseCalls(this.response) }

  push(event: string) {
    if (event.startsWith(':') && !event.includes('data:')) return event
    this.events.push(event)
    const obj = parseEvent(event)
    if (obj?.type === 'response.completed') {
      this.response = obj.response
      if (this.response && !this.response.output?.length && this.items.length) this.response.output = this.items.filter(Boolean)
    }
    if (obj?.type === 'response.output_item.done') this.items[obj.output_index ?? this.items.length] = obj.item
    if (obj?.item?.type === 'function_call' || obj?.type?.startsWith('response.function_call_arguments.')) this.holdingCalls = true
    // Release ordinary text as it arrives. Keep function events until ownership is known.
    if (!this.holdingCalls && obj?.type === 'response.output_text.delta') {
      const text = this.events.join('')
      this.events = []
      return text
    }
    return ''
  }

  flush(prior: Usage) {
    if (!this.response || !hasUsage(prior)) return this.events.join('')
    return this.flushWithout(prior, [], '')
  }

  flushWithout(prior: Usage, names: readonly string[], fallback: string) {
    const output = this.response.output ?? []
    const removed = output.map((x: any, i: number) => hidden(x, names) ? i : -1).filter((i: number) => i >= 0)
    if (removed.length) stripResponse(this.response, names, fallback)
    mergeResponseUsage(this.response, prior)
    return this.events.map(event => {
      const obj = parseEvent(event)
      if (!obj) return event
      if (obj.type === 'response.completed') obj.response = this.response
      else if (removed.includes(obj.output_index) || hidden(obj.item, names)) return ''
      else if (removed.length && typeof obj.output_index === 'number') obj.output_index -= removed.filter((i: number) => i < obj.output_index).length
      else return event
      return event.replace(/^data:.*$/m, () => 'data: ' + JSON.stringify(obj))
    }).join('')
  }
}

function parseEvent(event: string) {
  const data = /^data:\s*(.*)$/m.exec(event)?.[1]
  if (data) try { return JSON.parse(data) } catch { /* relay unknown events */ }
}
