<script setup lang="ts">
import { t } from '../composables/useLocale'
import { VIDEO_MODES, type VideoPreprocess } from '~~/server/core/video-quality'

type Mode = VideoPreprocess['mode'] | 'inherit'
defineProps<{ disabled?: boolean }>()
const mode = defineModel<Mode>({ required: true })
const items = computed(() => [
  { value: 'inherit' as const, label: t.upstreams.page.compress.inherit },
  ...VIDEO_MODES.map(value => ({ value, label: t.settings.video.modes[value] })),
])
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-2">
    <span class="text-sm font-medium">{{ t.settings.video.title }}</span>
    <USelect v-model="mode" :items="items" :disabled="disabled" :aria-label="t.settings.video.title" class="min-w-44" />
    <p v-if="mode === 'frames' || mode === 'auto'" class="m-0 w-full text-xs text-muted">
      {{ t.settings.video.warning }}
    </p>
  </div>
</template>
