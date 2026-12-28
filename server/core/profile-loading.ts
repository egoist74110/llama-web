import { groupArgs, groupValue, splitArgs } from './args'

export const LOAD_MODES = ['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'] as const
export const LAZY_MODES = ['auto', 'on', 'off'] as const
export const LOADING_FLAGS = { loadMode: '--load-mode', lazyMode: '--lazy-mode' } as const
type LoadingEdits = { loadMode?: typeof LOAD_MODES[number] | '', lazyMode?: typeof LAZY_MODES[number] | '' }

export function usesMmap(mode: string | null | undefined): boolean {
  return mode === 'mmap' || mode === 'mmap+mlock'
}

/** Empty means inherit; null means the text has a syntax error. */
export function readLoadingArgs(extra: string): { loadMode: string, lazyMode: string } | null {
  const values = { loadMode: '', lazyMode: '' }
  try {
    for (const group of groupArgs(splitArgs(extra))) {
      if (group.canon === LOADING_FLAGS.loadMode) values.loadMode = groupValue(group)
      if (group.canon === LOADING_FLAGS.lazyMode) values.lazyMode = groupValue(group)
    }
  } catch { return null }
  return values
}

/** Update just the selected flags in the profile text, preserving the spelling of unrelated arguments. */
export function editLoadingArgs(extra: string, edits: LoadingEdits): string {
  const ranges: Array<{ start: number, end: number }> = []
  let groups
  try { groups = groupArgs(splitArgs(extra, ranges)) } catch { return extra }
  let offset = 0
  let end = 0
  let result = ''
  for (const group of groups) {
    if ((edits.loadMode !== undefined && group.canon === LOADING_FLAGS.loadMode)
      || (edits.lazyMode !== undefined && group.canon === LOADING_FLAGS.lazyMode)) {
      const last = !group.tokens[0]!.includes('=') && group.tokens.length > 1 ? offset + 1 : offset
      result += extra.slice(end, ranges[offset]!.start)
      end = ranges[last]!.end
    }
    offset += group.tokens.length
  }
  result += extra.slice(end)
  for (const key of ['loadMode', 'lazyMode'] as const) {
    if (edits[key]) result = `${result.trimEnd()} ${LOADING_FLAGS[key]} ${edits[key]}`
  }
  return result.trim()
}

export function selectLoadMode(
  extra: string, value: NonNullable<LoadingEdits['loadMode']>, inherited: ReturnType<typeof readLoadingArgs>, canDisableLazy: boolean,
): string {
  const args = readLoadingArgs(extra)
  if (!args) return extra
  const lazy = args.lazyMode || inherited?.lazyMode
  const newLoadMode = value || inherited?.loadMode
  if ((lazy === 'on' || lazy === 'auto') && !usesMmap(newLoadMode)) {
    return editLoadingArgs(extra, { loadMode: value, lazyMode: canDisableLazy ? 'off' : '' })
  }
  return editLoadingArgs(extra, { loadMode: value })
}
