#!/usr/bin/env node
// Node 20+, local gateway only. Keep stdout machine-readable and local paths out of diagnostics.
import { lstat, open } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const usage = `node scripts/video.mjs FILE --model MODEL --question TEXT
node scripts/video.mjs FILE --upload-only
node scripts/video.mjs --id ID --model MODEL --question TEXT
node scripts/video.mjs --id ID --delete
Options: --port 5001  --start SECONDS  --end SECONDS  --segment-seconds 30..300  --transcribe-model NAME
Files expire after 30 idle minutes by default. Each question is independent.`
const validId = id => typeof id === 'string' && /^vf_[a-f0-9]{32}$/.test(id)
class CliError extends Error {}
function requireValue(valid, message = 'Invalid arguments. Run with --help.') {
  if (!valid) throw new CliError(message)
}

function parse() {
  const string = { type: 'string' }
  const flag = { type: 'boolean' }
  let parsed
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      model: string, question: string, start: string, end: string, 'transcribe-model': string, 'segment-seconds': string,
      id: string, port: string, 'upload-only': flag, delete: flag, help: flag,
    } })
  } catch { throw new CliError('Invalid arguments. Run with --help.') }
  const { values: v, positionals } = parsed
  if (v.help) return { help: true }
  const port = v.port ?? '5001'
  requireValue(/^\d{1,5}$/.test(port) && +port > 0 && +port <= 65535)
  requireValue(v.id === undefined ? positionals.length === 1 : !positionals.length && validId(v.id))
  const path = positionals[0]
  if (path) requireValue(!/^(?:[a-z][\w+.-]+:|[\\/]{2})/i.test(path), 'Only a local regular file is allowed.')
  if (v.delete) requireValue(v.id && !v['upload-only'])
  if (v['upload-only']) requireValue(path)
  const request = { model: v.model?.trim(), question: v.question?.trim(), transcription_model: v['transcribe-model']?.trim() }
  for (const name of ['start', 'end', 'segment-seconds']) {
    if (v[name] === undefined) continue
    const value = Number(v[name])
    requireValue(/^\d+(?:\.\d+)?$/.test(v[name]) && Number.isFinite(value))
    if (name === 'segment-seconds') requireValue(Number.isInteger(value) && value >= 30 && value <= 300)
    request[name.replace('-', '_')] = value
  }
  if (v.delete || v['upload-only']) requireValue(Object.values(request).every(value => value === undefined))
  else {
    requireValue(request.model && request.question, 'Both --model and --question are required.')
    requireValue(request.question.length <= 4096 && request.model.length <= 400)
    requireValue(request.transcription_model === undefined || (request.transcription_model && request.transcription_model.length <= 400))
    requireValue(request.end === undefined || request.end > (request.start ?? 0))
  }
  return { path, id: v.id, remove: v.delete, uploadOnly: v['upload-only'], request, port: Number(port) }
}

function httpError(status, data) {
  const code = data?.error?.code
  const reason = typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? ' ' + code : ''
  return new CliError('Gateway HTTP ' + status + reason)
}

// Long analyses can exceed fetch's response-header timeout. Node HTTP never follows
// redirects. Reject every non-2xx response and wait up to the gateway's 30 minute limit.
function analyze(port, id, data, signal) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, path: '/v1/video-files/' + id + '/analyze', agent: false, method: 'POST',
      headers: { 'Content-Type': 'application/json' }, signal,
    }, async res => {
      try {
        const chunks = []
        let bytes = 0
        for await (const chunk of res) {
          bytes += chunk.length
          requireValue(bytes <= 16 * 1024 ** 2, 'Analysis response too large.')
          chunks.push(chunk)
        }
        const text = Buffer.concat(chunks).toString('utf8')
        const result = text ? JSON.parse(text) : null
        if (res.statusCode < 200 || res.statusCode >= 300) throw httpError(res.statusCode, result)
        resolve(result)
      } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.setTimeout(31 * 60_000, () => req.destroy(new CliError('Analysis timed out.')))
    req.end(JSON.stringify(data))
  })
}

function gateway(port, signal) {
  const base = 'http://127.0.0.1:' + port + '/v1/video-files'
  return async (suffix, method = 'GET', data, offset, cancel = signal) => {
    const chunk = method === 'PATCH'
    const headers = chunk ? { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset) }
      : data ? { 'Content-Type': 'application/json' } : {}
    const response = await fetch(base + suffix, {
      method, headers, body: chunk ? data : JSON.stringify(data), signal: cancel, redirect: 'error',
    })
    if (!response.ok) throw httpError(response.status, await response.json().catch(() => null))
    return response.status === 204 ? null : response.json()
  }
}

function verifyStatus(status, id, size, low, high) {
  requireValue(status?.id === id && (status.size === undefined || status.size === size)
    && Number.isSafeInteger(status.offset) && status.offset >= low && status.offset <= high
    && status.ready === (status.offset === size), 'Invalid gateway upload status.')
}

async function upload(path, call, signal) {
  const source = await lstat(path)
  requireValue(source.isFile() && source.size > 0, 'Expected a non-empty regular file.')
  const { size } = source
  const { localMaxBytes, chunkBytes } = await call('')
  requireValue(Number.isSafeInteger(localMaxBytes) && Number.isSafeInteger(chunkBytes) && chunkBytes > 0, 'Invalid gateway limits.')
  requireValue(size <= Math.min(localMaxBytes, 10 * 1024 ** 3), 'Video exceeds the local upload limit.')
  const file = await open(path, 'r')
  let id
  try {
    const unchanged = async () => {
      const stat = await file.stat()
      requireValue(stat.isFile() && stat.ino === source.ino && stat.dev === source.dev && stat.size === size
        && stat.mtimeMs === source.mtimeMs, 'The source file changed during upload.')
    }
    await unchanged()
    let status = await call('', 'POST', { size, local: true })
    requireValue(validId(status?.id), 'Invalid gateway upload ID.')
    id = status.id
    verifyStatus(status, id, size, 0, 0)
    const buffer = Buffer.allocUnsafe(Math.min(size, chunkBytes, 8 * 1024 ** 2))
    let retries = 0
    let percent = -1
    while (status.offset < size) {
      signal.throwIfAborted()
      const offset = status.offset
      const length = Math.min(buffer.length, size - offset)
      const { bytesRead } = await file.read(buffer, 0, length, offset)
      requireValue(bytesRead > 0, 'Unexpected end of file.')
      try {
        status = await call('/' + id, 'PATCH', buffer.subarray(0, bytesRead), offset)
        verifyStatus(status, id, size, offset + bytesRead, offset + bytesRead)
      } catch (error) {
        signal.throwIfAborted()
        if (++retries > 3) throw error
        await delay(250 * retries, undefined, { signal })
        status = await call('/' + id)
        verifyStatus(status, id, size, offset, offset + bytesRead)
        if (status.offset === offset) continue
      }
      retries = 0
      const progress = Math.floor(status.offset * 100 / size)
      if (progress !== percent) console.error('Upload ' + progress + '%')
      percent = progress
    }
    await unchanged()
    return { id, size, ready: true, expiresAt: status.expiresAt }
  } catch (error) {
    if (id) await call('/' + id, 'DELETE', undefined, undefined, AbortSignal.timeout(5000)).catch(() => {})
    throw error
  } finally { await file.close() }
}

const controller = new AbortController()
const cancel = () => controller.abort()
process.once('SIGINT', cancel)
process.once('SIGTERM', cancel)
let id
async function main() {
  const args = parse()
  if (args.help) { console.error(usage); return }
  const call = gateway(args.port, controller.signal)
  id = args.id
  if (args.remove) {
    await call('/' + id, 'DELETE')
    return { id, deleted: true }
  }
  if (!id) {
    const status = await upload(args.path, call, controller.signal)
    id = status.id
    if (args.uploadOnly) return status
  }
  console.error('Analyzing video…')
  const result = await analyze(args.port, id, args.request, controller.signal)
  requireValue(typeof result?.answer === 'string' && Array.isArray(result.segments), 'Invalid analysis response.')
  return { id, answer: result.answer, segments: result.segments }
}

try {
  const result = await main()
  if (result) console.log(JSON.stringify(result))
} catch (error) {
  const cancelled = controller.signal.aborted
  const message = cancelled ? 'Cancelled.' : error instanceof CliError ? error.message
    : error?.syscall === 'lstat' || error?.syscall === 'open' ? 'Cannot open the local file.' : 'Gateway or file operation failed.'
  console.log(JSON.stringify({ id, error: message }))
  process.exitCode = cancelled ? 130 : 1
}
