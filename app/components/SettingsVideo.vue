<script setup lang="ts">
import { t } from '../composables/useLocale'
import { DEFAULT_VIDEO, VIDEO_AUTO_MIB, VIDEO_MODES, VIDEO_QUALITY, type VideoPreprocess } from '~~/server/core/video-quality'

const s = t.settings.video
const { doc, saving, save } = useSettings()
const state = reactive<VideoPreprocess>({ ...DEFAULT_VIDEO })
const saved = computed(() => doc.value?.video ?? DEFAULT_VIDEO)
const dirty = computed(() => state.mode !== saved.value.mode || state.quality !== saved.value.quality)
function reset() { Object.assign(state, saved.value) }
watch([() => saved.value.mode, () => saved.value.quality], reset, { immediate: true })

const modes = computed(() => VIDEO_MODES.map(value => ({ value, label: s.modes[value] })))
const hint = computed(() => state.mode === 'auto'
  ? fmt(s.autoHint, { size: VIDEO_AUTO_MIB })
  : state.mode === 'frames' ? s.framesHint : s.nativeHint)
const qualities = computed(() => (Object.keys(VIDEO_QUALITY) as VideoPreprocess['quality'][]).map(value => ({
  value,
  label: fmt(s.limits, { label: s.levels[value], ...VIDEO_QUALITY[value] }),
})))
const submit = () => save('video', { video: { ...state } })
</script>

<template>
  <AppCard :title="s.title" :hint="s.hint">
    <div class="divide-y divide-default">
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-3">
        <div class="min-w-0 flex-1 basis-56">
          <p class="text-sm text-default">{{ s.mode }}</p>
          <p class="text-xs text-muted">{{ hint }}</p>
        </div>
        <USelect v-model="state.mode" :items="modes" size="sm" class="w-64 max-w-full" :aria-label="s.mode" />
      </div>
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-3">
        <div class="min-w-0 flex-1 basis-56">
          <p class="text-sm text-default">{{ s.quality }}</p>
          <p class="text-xs text-muted">{{ s.qualityHint }}</p>
        </div>
        <USelect v-model="state.quality" :items="qualities" size="sm" class="w-64 max-w-full" :aria-label="s.quality" />
      </div>
    </div>
    <p v-if="state.mode !== 'native'" class="mt-3 text-xs text-warning">{{ s.warning }}</p>
    <div class="mt-4 flex flex-wrap items-center gap-2">
      <UButton size="sm" icon="i-lucide-save" :disabled="!dirty || !!saving" :loading="saving === 'video'" @click="submit">
        {{ t.settings.save }}
      </UButton>
      <UButton v-if="dirty" size="sm" color="neutral" variant="ghost" @click="reset">
        {{ t.settings.reset }}
      </UButton>
      <span v-if="dirty" class="text-xs text-warning">{{ t.settings.dirty }}</span>
    </div>
  </AppCard>
</template>
