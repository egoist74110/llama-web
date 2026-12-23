<script setup lang="ts">
// Input box: text, optional media, send / stop.
import { t } from '../composables/useLocale'
import { dataUrlBytes, imageLimit, isVideo, MAX_IMAGE_BYTES, MAX_SESSION_IMAGE_BYTES, type ChatAttachment } from '~/utils/chat'
import {
  DEFAULT_LIMITS, MAX_VIDEO_FILES, VideoUploadError, deleteVideo, uploadVideo, videoLimits,
  type ChatVideo, type VideoState,
} from '~/utils/chat-video'

const props = defineProps<{ busy: boolean, canSend: boolean, vision: boolean, external: boolean, usedBytes: number, fileCount: number }>()
const emit = defineEmits<{ send: [text: string, images: ChatAttachment[]], stop: [] }>()
const C = t.chat.composer
const F = t.chat.files
const toast = useToast()
const MB = 1024 * 1024

const text = ref('')
interface Draft {
  file: File
  controller: AbortController
  state?: VideoState
  ready?: ChatVideo
  error?: string
  uploading: boolean
}
const images = ref<Array<string | Draft>>([])
const pendingBytes = computed(() => images.value.reduce((n, u) => n + (typeof u === 'string' ? dataUrlBytes(u) : 0), 0))
const drafts = computed(() => images.value.filter((u): u is Draft => typeof u !== 'string'))
const limits = ref(DEFAULT_LIMITS)
const lifetime = new AbortController()
const reading = ref(false)
const input = ref<HTMLInputElement | null>(null)

// Upload one slice at a time, even when several files were dropped together.
let running = false
async function drain() {
  if (running) return
  running = true
  try {
    while (!lifetime.signal.aborted) {
      const d = drafts.value.find(d => !d.ready && !d.error)
      if (!d) return
      d.uploading = true
      try {
        d.ready = await uploadVideo(fetch, d.file, limits.value, d.controller.signal, state => {
          d.state = state
          if (d.controller.signal.aborted) void deleteVideo(fetch, state.id)
        }, d.state?.id)
      } catch (e) {
        if (!d.controller.signal.aborted) {
          const code = e instanceof VideoUploadError ? e.status : 0
          d.error = code === 507 ? F.space : code ? fmt(F.uploadStatus, { status: code }) : F.failed
        }
      } finally { d.uploading = false }
    }
  } finally { running = false }
}

function retry(d: Draft) {
  delete d.error
  void drain()
}
function cancel(d: Draft) {
  d.controller.abort()
  if (d.state) void deleteVideo(fetch, d.state.id)
}
function removeAt(index: number) {
  const [d] = images.value.splice(index, 1)
  if (d && typeof d !== 'string') cancel(d)
}
onBeforeUnmount(() => {
  lifetime.abort()
  for (const d of drafts.value) cancel(d)
})

const readFile = (f: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader()
  r.onload = () => resolve(String(r.result))
  r.onerror = () => reject(r.error)
  r.readAsDataURL(f)
})

async function addFiles(files: FileList | File[]) {
  if (!props.vision || reading.value) return
  reading.value = true
  try {
    for (const f of Array.from(files)) {
      const warn = (description: string) => toast.add({ description, color: 'warning', icon: 'i-lucide-file-warning' })
      const video = f.type.startsWith('video/')
      if (!video && !f.type.startsWith('image/')) { warn(fmt(C.notImage, { name: f.name })); continue }
      if (!f.size) { warn(fmt(C.readFailed, { name: f.name })); continue }
      const why = imageLimit(f.size, props.usedBytes + pendingBytes.value, video)
      if (video && why) {
        if (props.fileCount + drafts.value.length >= MAX_VIDEO_FILES) { warn(fmt(F.count, { max: MAX_VIDEO_FILES })); continue }
        try { limits.value = await videoLimits(fetch, lifetime.signal, location.hostname) } catch {
          if (!lifetime.signal.aborted) warn(F.checkFailed)
          return
        }
        if (lifetime.signal.aborted) return
        const cap = limits.value.localMaxBytes ?? limits.value.maxBytes
        if (f.size > cap) { warn(fmt(F.tooBig, { name: f.name, max: formatBytes(cap) })); continue }
        images.value.push({ file: f, controller: new AbortController(), uploading: false })
        void drain()
        continue
      }
      if (why === 'single') { warn(fmt(C.tooBig, { name: f.name, max: MAX_IMAGE_BYTES / MB })); continue }
      if (why === 'total') { warn(fmt(C.totalFull, { name: f.name, max: MAX_SESSION_IMAGE_BYTES / MB })); continue }
      try { images.value.push(await readFile(f)) } catch { warn(fmt(C.readFailed, { name: f.name })) }
    }
  } finally { reading.value = false }
}
function onDrop(e: DragEvent) {
  if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files)
}
function onPick(e: Event) {
  const el = e.target as HTMLInputElement
  if (el.files) void addFiles(el.files)
  el.value = ''
}
function onPaste(e: ClipboardEvent) {
  const files = Array.from(e.clipboardData?.files ?? []).filter(f => /^(image|video)\//.test(f.type))
  if (files.length && props.vision) { e.preventDefault(); void addFiles(files) }
}

const ready = computed(() => props.canSend && !props.busy && !reading.value && drafts.value.every(d => d.ready)
  && (props.vision || !images.value.length) && (!!text.value.trim() || images.value.length > 0))
function submit() {
  if (!ready.value) return
  emit('send', text.value, images.value.map(u => typeof u === 'string' ? u : u.ready!))
  text.value = ''
  images.value = []
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit() }
}
</script>

<template>
  <div class="flex flex-col gap-2 border-t border-default p-3" @dragover.prevent @drop.prevent="onDrop">
    <div v-if="images.length" class="flex max-h-48 flex-wrap gap-2 overflow-y-auto p-2">
      <div v-for="(u, i) in images" :key="i" class="relative max-w-full">
        <div v-if="typeof u !== 'string'" class="w-60 max-w-full space-y-1 rounded-lg bg-elevated px-3 py-2 text-xs">
          <p class="truncate font-medium">{{ u.file.name }}</p>
          <p v-if="u.error" class="text-error" role="alert">{{ u.error }}</p>
          <p v-else class="text-muted">
            {{ u.ready ? F.ready : u.uploading ? fmt(F.progress, { percent: Math.floor(100 * (u.state?.offset ?? 0) / u.file.size) }) : F.queued }}
            · {{ formatBytes(u.file.size) }}
          </p>
          <progress v-if="u.uploading" class="w-full" :aria-label="u.file.name" :value="u.state?.offset ?? 0" :max="u.file.size" />
          <UButton v-if="u.error" size="xs" variant="soft" @click="retry(u)">{{ F.retry }}</UButton>
        </div>
        <video v-else-if="isVideo(u)" :src="u" controls playsinline preload="metadata" class="h-28 w-52 rounded-lg bg-muted" :aria-label="t.chat.videoTitle" />
        <img v-else :src="u" :alt="t.chat.message.image" class="size-16 rounded-lg object-cover">
        <button
          type="button"
          class="absolute -right-1.5 -top-1.5 inline-flex size-5 items-center justify-center rounded-full bg-[var(--lw-text)] text-[var(--lw-surface)]"
          :aria-label="typeof u !== 'string' && u.uploading ? F.cancel : C.removeImage"
          :title="typeof u !== 'string' && u.uploading ? F.cancel : C.removeImage"
          @click="removeAt(i)"
        >
          <UIcon name="i-lucide-x" class="size-3" />
        </button>
      </div>
    </div>
    <div class="flex items-end gap-2">
      <input ref="input" type="file" accept="image/*,video/*" multiple class="hidden" @change="onPick">
      <UButton
        color="neutral"
        variant="outline"
        icon="i-lucide-paperclip"
        :disabled="!vision || reading"
        :aria-label="C.attach"
        :title="vision ? C.attach : C.noVision"
        @click="input?.click()"
      />
      <UTextarea
        v-model="text"
        :rows="1"
        :maxrows="8"
        autoresize
        class="min-w-0 flex-1"
        :placeholder="canSend ? C.placeholder : C.emptyHint"
        :aria-label="C.placeholder"
        @keydown="onKey"
        @paste="onPaste"
      />
      <UButton v-if="busy" color="neutral" icon="i-lucide-square" @click="$emit('stop')">
        {{ C.stop }}
      </UButton>
      <UButton v-else color="primary" icon="i-lucide-send" :disabled="!ready" @click="submit">
        {{ C.send }}
      </UButton>
    </div>
    <p v-if="pendingBytes || usedBytes" class="m-0 text-xs text-dimmed">
      {{ fmt(C.budget, { used: ((usedBytes + pendingBytes) / MB).toFixed(1), max: MAX_SESSION_IMAGE_BYTES / MB }) }}
    </p>
    <p v-if="drafts.length || fileCount" class="m-0 text-xs text-muted">{{ fmt(F.notice, { minutes: Math.ceil(limits.ttlMs / 60000) }) }}</p>
    <p v-if="external" class="m-0 text-xs text-muted">{{ C.external }}</p>
    <p v-else-if="images.some(u => typeof u === 'string' && isVideo(u))" class="m-0 text-xs text-muted">{{ C.videoHint }}</p>
    <p v-if="!vision && canSend" class="m-0 text-xs text-dimmed">
      {{ C.noVision }}
    </p>
  </div>
</template>
