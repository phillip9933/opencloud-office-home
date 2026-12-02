import { isFileRef, officeKinds, type OfficeKind } from '../contracts/files'
import {
  AUTO_COMPACT_AFTER,
  defaultColumns,
  fileColumns,
  type FileColumn,
  type ViewPreferences
} from '../contracts/preferences'
export { AUTO_COMPACT_AFTER } from '../contracts/preferences'
export type { ViewPreferences, ViewPreferenceStore, TemplateBand } from '../contracts/preferences'

const MAX_COUNT = 1000
interface StoragePort {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}
interface LockPort {
  request(name: string, callback: () => void): Promise<void>
}

// Bounds keep a corrupt or hostile stored value from growing without limit.
const MAX_PINS = 24
const MAX_ID_LENGTH = 1024

export function defaultViewPreferences(): ViewPreferences {
  return {
    lastKind: 'docs',
    columns: [...defaultColumns],
    sort: 'activity',
    layout: 'list',
    fileView: 'all',
    band: 'auto',
    pinned: { docs: [], sheets: [], slides: [], draw: [] },
    lastFormat: {},
    lastFolder: {},
    createdCount: 0
  }
}

function pins(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.filter(
    (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH
  )
  return [...new Set(ids)].slice(0, MAX_PINS)
}

export function parseViewPreferences(raw: unknown): ViewPreferences {
  const result = defaultViewPreferences()
  if (!raw || typeof raw !== 'object') return result
  const value = raw as Record<string, unknown>
  if (officeKinds.includes(value.lastKind as OfficeKind))
    result.lastKind = value.lastKind as OfficeKind
  if (Array.isArray(value.columns))
    result.columns = [
      ...new Set(
        value.columns.filter((id): id is FileColumn =>
          fileColumns.some((column) => column.id === id)
        )
      )
    ]
  const template = value.templateFolder
  if (isFileRef(template))
    result.templateFolder = { spaceId: template.spaceId, itemId: template.itemId }

  if (value.sort === 'activity' || value.sort === 'name') result.sort = value.sort
  if (value.layout === 'list' || value.layout === 'grid') result.layout = value.layout
  if (value.fileView === 'all' || value.fileView === 'recent') result.fileView = value.fileView
  if (value.band === 'auto' || value.band === 'row' || value.band === 'compact')
    result.band = value.band
  const pinned = value.pinned && typeof value.pinned === 'object' ? value.pinned : {}
  for (const kind of officeKinds)
    result.pinned[kind] = pins((pinned as Record<string, unknown>)[kind])
  const formats = (value.lastFormat ?? {}) as Record<string, unknown>
  const folders = (value.lastFolder ?? {}) as Record<string, unknown>
  for (const kind of officeKinds) {
    const format = formats[kind]
    if (typeof format === 'string' && /^[a-z0-9]{1,8}$/.test(format))
      result.lastFormat[kind] = format
    const folder = folders[kind]
    if (isFileRef(folder))
      result.lastFolder[kind] = { spaceId: folder.spaceId, itemId: folder.itemId }
  }
  if (Number.isInteger(value.createdCount) && (value.createdCount as number) >= 0)
    result.createdCount = Math.min(value.createdCount as number, MAX_COUNT)
  return result
}

function mergeChanges(current: ViewPreferences, before: ViewPreferences, after: ViewPreferences) {
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
  const fields = [
    'lastKind',
    'columns',
    'templateFolder',
    'sort',
    'layout',
    'fileView',
    'band'
  ] as const
  for (const field of fields) {
    if (changed(before[field], after[field])) Object.assign(current, { [field]: after[field] })
  }
  for (const field of ['pinned', 'lastFormat', 'lastFolder'] as const) {
    for (const kind of officeKinds) {
      if (changed(before[field][kind], after[field][kind]))
        Object.assign(current[field], { [kind]: after[field][kind] })
    }
  }
  // Other tabs can create files too. Apply this view's increase to the shared count.
  const created = Math.max(0, after.createdCount - before.createdCount)
  current.createdCount = Math.min(MAX_COUNT, current.createdCount + created)
  return current
}

/**
 * Per-instance, per-user view choices. Nothing here describes file contents or grants access;
 * pinned IDs only reorder templates the user can already see.
 */
export function createViewPreferenceStore(
  scope: { instance: string; user: string },
  storage?: StoragePort,
  locks: LockPort | false | undefined = globalThis.navigator?.locks
) {
  if (!scope.instance || !scope.user) throw new Error('Authenticated preference scope required')
  const key = JSON.stringify(['office-view', 1, scope.instance, scope.user])
  let baseline = defaultViewPreferences()
  function read(): ViewPreferences {
    const serialized = storage?.getItem(key)
    try {
      return parseViewPreferences(JSON.parse(serialized ?? 'null'))
    } catch {
      return defaultViewPreferences()
    }
  }
  return {
    load(): ViewPreferences {
      try {
        baseline = read()
      } catch {
        baseline = defaultViewPreferences()
      }
      return structuredClone(baseline)
    },
    save(preferences: ViewPreferences) {
      if (!storage) return
      const before = baseline
      const after = parseViewPreferences(preferences)
      baseline = after
      if (JSON.stringify(before) === JSON.stringify(after)) return
      function saveChanges() {
        try {
          const current = mergeChanges(read(), before, after)
          storage?.setItem(key, JSON.stringify(current))
        } catch {
          /* Session-only when storage is unavailable. */
        }
      }
      // The lock serializes the read/merge/write across tabs when supported.
      if (locks) return locks.request(key, saveChanges).catch(() => {})
      saveChanges()
    }
  }
}

export function compactBand(preferences: Pick<ViewPreferences, 'band' | 'createdCount'>) {
  return (
    preferences.band === 'compact' ||
    (preferences.band === 'auto' && preferences.createdCount >= AUTO_COMPACT_AFTER)
  )
}

export function togglePin(list: readonly string[], id: string): string[] {
  return list.includes(id)
    ? list.filter((pinned) => pinned !== id)
    : [...list, id].slice(0, MAX_PINS)
}

export function movePin(list: readonly string[], id: string, to: number): string[] {
  const from = list.indexOf(id)
  if (from < 0) return [...list]
  const next = list.filter((pinned) => pinned !== id)
  next.splice(Math.max(0, Math.min(to, next.length)), 0, id)
  return next
}
