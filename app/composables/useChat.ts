// State and actions of the chat page: conversations (browser-local), the models that can be
// chatted with right now, and the streaming request. The page only wires these to the UI.
import { t } from './useLocale'
import { profileLabel } from '~/utils/profile-label'
import { isVideo, newMessage, newId, streamChat, titleFrom, toRequestMessages, videoRefs, type ChatSession, type ChatAttachment } from '~/utils/chat'
import { checkVideos, deleteVideo } from '~/utils/chat-video'
import { isTextModelId } from '~/utils/text-model'
import { idbBackend, memoryBackend, withTombstones, type ChatBackend } from '~/utils/chat-db'

export interface ChatModelOption { value: string, label: string, hasMmproj: boolean, external: boolean }

export function useChat() {
  const { state } = useLive()

  // ---- models: only instances that are ready; the chat page never starts one ----
  const local = computed<ChatModelOption[]>(() => (state.value?.models ?? []).flatMap(m =>
    m.instances.filter(i => i.state === 'ready').map(i => ({
      value: `${m.name}:${i.profile}`,
      label: m.profiles.length > 1 ? `${m.name} · ${profileLabel(i.profile)}` : m.name,
      hasMmproj: m.hasMmproj, external: false,
    }))))
  // Connected upstreams (decision 56): text models of the ones that are online, addressed as `<name>-<id>`.
  const external = computed<ChatModelOption[]>(() => (state.value?.connections ?? []).filter(c => c.up).flatMap(c =>
    [...new Set([...c.models, ...c.manualModels])].filter(isTextModelId).map(id => ({ value: `${c.name}-${id}`, label: `${c.name}-${id}`, hasMmproj: false, external: true }))))
  const options = computed<ChatModelOption[]>(() => [...local.value, ...external.value])
  const selected = ref('')
  const option = computed(() => options.value.find(o => o.value === selected.value) ?? null)

  // ---- conversations ----
  let backend: ChatBackend = withTombstones(memoryBackend())
  const loaded = ref(false)
  const persistent = ref(true)
  const sessions = ref<ChatSession[]>([])
  const currentId = ref<string | null>(null)
  const current = computed(() => sessions.value.find(s => s.id === currentId.value) ?? null)

  async function save(s: ChatSession) {
    try { await backend.put(s) } catch { persistent.value = false }
  }

  onMounted(async () => {
    try { backend = withTombstones(await idbBackend()) } catch { persistent.value = false }
    try {
      sessions.value = (await backend.all()).sort((a, b) => b.updatedAt - a.updatedAt)
    } catch { persistent.value = false }
    currentId.value = sessions.value[0]?.id ?? null
    loaded.value = true
  })

  // Keep a valid model selected: the conversation's last model if it is still up, else the first one up.
  watch([options, currentId], () => {
    if (options.value.some(o => o.value === selected.value)) return
    const last = current.value?.model
    selected.value = options.value.find(o => o.value === last)?.value ?? options.value[0]?.value ?? ''
  }, { immediate: true })
  watch(currentId, () => {
    const last = current.value?.model
    if (last && options.value.some(o => o.value === last)) selected.value = last
  })

  function newSession(): ChatSession {
    const now = Date.now()
    const s: ChatSession = { id: newId(), title: t.chat.newTitle, model: selected.value, renamed: false, createdAt: now, updatedAt: now, messages: [] }
    sessions.value = [s, ...sessions.value]
    currentId.value = s.id
    return sessions.value[0]!
  }
  // A blank conversation is reused instead of piling up empty ones.
  function startNew() {
    if (busy.value) return
    const blank = sessions.value.find(s => !s.messages.length)
    if (blank) currentId.value = blank.id
    else newSession()
  }
  function select(id: string) {
    if (!busy.value) currentId.value = id
  }
  async function rename(id: string, title: string) {
    const s = sessions.value.find(x => x.id === id)
    const v = title.trim()
    if (!s || !v) return
    s.title = v
    s.renamed = true
    await save(s)
  }
  async function remove(id: string) {
    if (busy.value && id === currentId.value) stop()
    const files = new Set(videoRefs(sessions.value.find(s => s.id === id)?.messages ?? []).map(f => f.id))
    sessions.value = sessions.value.filter(s => s.id !== id)
    for (const other of sessions.value) for (const file of videoRefs(other.messages)) files.delete(file.id)
    for (const file of files) void deleteVideo(fetch, file)
    if (currentId.value === id) currentId.value = sessions.value[0]?.id ?? null
    try { await backend.remove(id) } catch { persistent.value = false }
  }

  async function detachUnavailable() {
    const s = current.value
    if (!s || busy.value) return
    for (const m of s.messages) m.images = m.images.filter(u => typeof u === 'string' || !u.unavailable)
    await save(s)
  }

  // ---- sending ----
  const busy = ref(false)
  let abort: AbortController | null = null

  /** Stream a reply to the conversation as it stands (its last message is the user's). */
  async function run(s: ChatSession) {
    if (!selected.value) return
    s.model = selected.value
    s.messages.push(newMessage('assistant'))
    const reply = s.messages[s.messages.length - 1]!
    const history = s.messages.slice(0, -1)
    abort = new AbortController()
    busy.value = true
    try {
      const refs = videoRefs(history)
      if (refs.length) {
        try {
          if (!await checkVideos(fetch, refs, abort.signal)) { reply.error = t.chat.files.expired; return }
        } catch {
          if (!abort.signal.aborted) reply.error = t.chat.files.checkFailed
          return
        }
      }
      const r = await streamChat(
        fetch,
        { model: selected.value, messages: toRequestMessages(history) },
        abort.signal,
        (d) => { reply.content += d.content; reply.reasoning += d.reasoning },
        status => fmt(t.chat.requestFailed, { status }),
      )
      reply.stats = r.stats
      if (!reply.content && !reply.reasoning) reply.error = t.chat.emptyReply
    } catch (e) {
      if ((e as Error).name !== 'AbortError') reply.error = (e as Error).message || t.chat.networkError
    } finally {
      abort = null
      busy.value = false
      s.updatedAt = Date.now()
      sessions.value = [...sessions.value].sort((a, b) => b.updatedAt - a.updatedAt)
      await save(s)
    }
  }

  async function send(text: string, images: ChatAttachment[]) {
    if (busy.value || !selected.value || (!text.trim() && !images.length)) return
    const s = current.value ?? newSession()
    if (!s.messages.length && !s.renamed) s.title = titleFrom(text, images.some(isVideo) ? t.chat.videoTitle : images.length ? t.chat.imageTitle : t.chat.newTitle)
    s.messages.push(newMessage('user', text.trim(), images))
    await run(s)
  }

  /** Drop the last reply and ask again. */
  async function regenerate() {
    const s = current.value
    if (!s || busy.value || s.messages.at(-1)?.role !== 'assistant') return
    s.messages.pop()
    await run(s)
  }

  function stop() { abort?.abort() }
  onBeforeUnmount(stop)

  return { options, selected, option, loaded, persistent, sessions, currentId, current, busy, startNew, select, rename, remove, detachUnavailable, send, regenerate, stop }
}
