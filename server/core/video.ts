import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { groupArgs } from './args'

/** PATH discovery only. Never execute a binary or probe a directory supplied by an API caller. */
export function videoToolsOnPath(path = process.env.PATH ?? ''): boolean {
  const dirs = path.split(delimiter).filter(Boolean)
  return ['ffmpeg', 'ffprobe'].every(tool => dirs.some(dir => {
    const file = join(dir, process.platform === 'win32' ? tool + '.exe' : tool)
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  }))
}

export function videoOptions(flags: ReadonlySet<string> | null | undefined, args: string[]) {
  if (!flags?.has('--video-fps') || !flags.has('--video-timestamp-interval')) return
  const used = new Set(groupArgs(args).map(g => g.flag))
  return {
    onPath: used.has('--video-ffmpeg-dir') ? null : videoToolsOnPath(),
    preset: [
      ...(!used.has('--video-fps') ? ['--video-fps 1'] : []),
      ...(!used.has('--video-timestamp-interval') ? ['--video-timestamp-interval 5000'] : []),
    ].join(' '),
  }
}
