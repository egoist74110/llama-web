import { expect, test } from 'bun:test'
import { videoOptions, videoToolsOnPath } from '../../server/core/video'

test('sampling preset requires runtime support and respects existing flags', () => {
  const flags = new Set(['--video-fps', '--video-timestamp-interval'])
  expect(videoOptions(new Set(), [])).toBeUndefined()
  expect(videoToolsOnPath('')).toBe(false)
  expect(videoOptions(flags, ['--video-ffmpeg-dir', 'tools', '--video-fps=2'])).toEqual({
    onPath: null, preset: '--video-timestamp-interval 5000',
  })
  expect(videoOptions(flags, ['--video-fps', '2', '--video-timestamp-interval', '0'])?.preset).toBe('')
})
