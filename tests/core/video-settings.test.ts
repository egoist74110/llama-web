import { expect, test } from 'bun:test'
import { defaultModels, defaultSettings, normalizeSettings, type Settings } from '../../server/core/config'
import { applySettingsPatch, SettingsError } from '../../server/core/settings-admin'
import { VIDEO_AUTO_MIB, VIDEO_MODES, VIDEO_QUALITY } from '../../server/core/video-quality'

const defaults = { mode: 'native', quality: 'balanced' }

test('image-only settings migrate to native video without resetting image preferences', () => {
  const settings = defaultSettings()
  const image = { ...settings.preprocess.image, enabled: false, maxEdge: 320 }
  const legacy = { ...settings, preprocess: { image } }
  const migrated = normalizeSettings(legacy as Settings)
  expect(migrated.preprocess).toEqual({ image, video: defaults })
  expect(legacy.preprocess).toEqual({ image })
  expect(normalizeSettings(migrated)).toEqual(migrated)
})

test('hand-edited video settings recover invalid fields independently and strip extras', () => {
  const settings = defaultSettings()
  const read = (video: unknown) => normalizeSettings({
    ...settings, preprocess: { ...settings.preprocess, video },
  } as Settings).preprocess.video
  expect(read(null)).toEqual(defaults)
  expect(read({ mode: 'frames', quality: '__proto__', maxFrames: 999 })).toEqual({ mode: 'frames', quality: 'balanced' })
  expect(read({ mode: true, quality: 'fast' })).toEqual({ mode: 'native', quality: 'fast' })
})

test('video patches preserve other sections, allow partial changes and round trip each preset', () => {
  const settings = defaultSettings()
  const image = { ...settings.preprocess.image }
  expect(settings.preprocess.video).toEqual(defaults)
  expect(VIDEO_AUTO_MIB).toBe(32)
  for (const mode of VIDEO_MODES) {
    applySettingsPatch(settings, { video: { mode } }, defaultModels())
    for (const quality of Object.keys(VIDEO_QUALITY)) {
      applySettingsPatch(settings, { video: { quality } }, defaultModels())
      expect(normalizeSettings(settings).preprocess).toEqual({ image, video: { mode, quality } })
    }
  }
  expect(defaultSettings().preprocess.video).toEqual(defaults)
})

test('invalid video patches fail before assigning even a valid sibling field', () => {
  const settings = defaultSettings()
  const patch = (video: unknown) => applySettingsPatch(settings, { video }, defaultModels())
  for (const video of [null, true, [], {}, { mode: 'frames', maxFrames: 10_000 }]) {
    expect(() => patch(video)).toThrow(SettingsError)
  }
  for (const video of [{ mode: 'bad' }, { quality: 3 }, { mode: 'auto', quality: 'constructor' }, { mode: null }]) {
    expect(() => patch(video)).toThrow('bad-video')
  }
  expect(settings.preprocess.video).toEqual(defaults)
})
