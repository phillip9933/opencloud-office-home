import { describe, expect, it } from 'vitest'
import { createOfficeContext } from '../../src/app/context'
import { fixtureServices } from '../../src/fixtures/services'
import {
  AUTO_COMPACT_AFTER,
  compactBand,
  createViewPreferenceStore,
  defaultViewPreferences,
  movePin,
  parseViewPreferences,
  togglePin
} from '../../src/preferences/view'

function memory() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value)
  }
}

describe('view preferences', () => {
  it('keeps pins, order, compact band and layout per instance and user', () => {
    const storage = memory()
    const alice = createViewPreferenceStore({ instance: 'a', user: 'alice' }, storage)
    const saved = defaultViewPreferences()
    saved.band = 'compact'
    saved.layout = 'grid'
    saved.pinned.docs = ['t2', 't1']
    saved.columns = ['owner', 'created', 'tags']
    saved.lastKind = 'draw'
    saved.pinned.draw = ['drawing-template']
    saved.lastFormat.draw = 'odg'
    saved.lastFolder.draw = { spaceId: 'space', itemId: 'drawings' }
    saved.templateFolder = { spaceId: 'templates', itemId: 'approved-folder' }
    alice.save(saved)
    expect(alice.load()).toEqual(saved)
    expect(createViewPreferenceStore({ instance: 'a', user: 'bob' }, storage).load()).toEqual(
      defaultViewPreferences()
    )
  })
  it('merges preference changes and creation counts from stale tabs', async () => {
    const storage = memory()
    const scope = { instance: 'a', user: 'alice' }
    let queue = Promise.resolve()
    const locks = {
      request(_name: string, callback: () => void) {
        queue = queue.then(callback)
        return queue
      }
    }
    const firstTab = createViewPreferenceStore(scope, storage, locks)
    const secondTab = createViewPreferenceStore(scope, storage, locks)
    const first = firstTab.load()
    const second = secondTab.load()

    first.templateFolder = { spaceId: 'templates', itemId: 'new-folder' }
    first.lastFolder.docs = { spaceId: 'docs-space', itemId: 'docs-folder' }
    first.pinned.docs = ['document-template']
    first.createdCount++
    second.sort = 'name'
    second.lastFolder.draw = { spaceId: 'draw-space', itemId: 'draw-folder' }
    second.pinned.draw = ['drawing-template']
    second.createdCount++
    await Promise.all([firstTab.save(first), secondTab.save(second)])

    const reloadedTab = createViewPreferenceStore(scope, storage, locks)
    const merged = reloadedTab.load()
    expect(merged.templateFolder).toEqual(first.templateFolder)
    expect(merged.sort).toBe('name')
    expect(merged.lastFolder).toEqual({ ...first.lastFolder, ...second.lastFolder })
    expect(merged.pinned).toMatchObject({ docs: first.pinned.docs, draw: second.pinned.draw })
    expect(merged.createdCount).toBe(2)

    delete first.templateFolder
    second.layout = 'grid'
    await Promise.all([firstTab.save(first), secondTab.save(second)])
    expect(reloadedTab.load()).toEqual({
      ...merged,
      templateFolder: undefined,
      layout: 'grid'
    })
  })
  it('waits for a pending creation preference write before handing off to the editor', async () => {
    const storage = memory()
    const scope = { instance: 'a', user: 'alice' }
    const ready = Promise.withResolvers<void>()
    const locks = {
      request(_name: string, callback: () => void) {
        return ready.promise.then(callback)
      }
    }
    const services = fixtureServices()
    const viewPreferences = createViewPreferenceStore(scope, storage, locks)
    const context = createOfficeContext({ ...services, viewPreferences })
    const reloaded = createViewPreferenceStore(scope, storage, locks)
    const reports = { spaceId: 'personal', itemId: 'reports' }
    try {
      const saving = context.rememberCreation('docs', 'odt', reports)
      expect(reloaded.load().lastFolder.docs).toBeUndefined()
      ready.resolve()
      await saving
      expect(reloaded.load()).toMatchObject({
        lastFolder: { docs: reports },
        lastFormat: { docs: 'odt' },
        createdCount: 1
      })
    } finally {
      context.dispose()
    }
  })
  it('falls back safely for corrupt, unknown or oversized stored values', () => {
    expect(
      parseViewPreferences({
        sort: 'drop table',
        band: 'huge',
        lastKind: 'external-app',
        columns: ['owner', 'owner', 'unknown', 42],
        templateFolder: { spaceId: '', itemId: 'x' },
        pinned: { docs: ['ok', 42, 'ok', 'x'.repeat(2000), ...Array(40).fill('n')], slides: 'x' }
      })
    ).toEqual({
      ...defaultViewPreferences(),
      columns: ['owner'],
      pinned: { docs: ['ok', 'n'], sheets: [], slides: [], draw: [] }
    })
    const storage = memory()
    storage.values.set(JSON.stringify(['office-view', 1, 'a', 'u']), '{not json')
    expect(createViewPreferenceStore({ instance: 'a', user: 'u' }, storage).load()).toEqual(
      defaultViewPreferences()
    )
    expect(() => createViewPreferenceStore({ instance: '', user: 'u' })).toThrow()
  })
  it('remembers creation choices and the creation count, rejecting malformed values', () => {
    expect(
      parseViewPreferences({
        lastFormat: { docs: 'docx', sheets: '../x', slides: 7 },
        lastFolder: { docs: { spaceId: 's', itemId: 'f' }, sheets: { spaceId: '' }, slides: 'f' },
        createdCount: 5e9
      })
    ).toMatchObject({
      lastFormat: { docs: 'docx' },
      lastFolder: { docs: { spaceId: 's', itemId: 'f' } },
      createdCount: 1000
    })
    expect(parseViewPreferences({ createdCount: -2 }).createdCount).toBe(0)
  })
  it('collapses the automatic template band only after a few created files', () => {
    expect(defaultViewPreferences().band).toBe('auto')
    expect(compactBand({ band: 'auto', createdCount: AUTO_COMPACT_AFTER - 1 })).toBe(false)
    expect(compactBand({ band: 'auto', createdCount: AUTO_COMPACT_AFTER })).toBe(true)
    expect(compactBand({ band: 'row', createdCount: 99 })).toBe(false)
    expect(compactBand({ band: 'compact', createdCount: 0 })).toBe(true)
  })
  it('toggles and reorders pins without duplicates', () => {
    expect(togglePin(['a', 'b'], 'c')).toEqual(['a', 'b', 'c'])
    expect(togglePin(['a', 'b'], 'a')).toEqual(['b'])
    expect(movePin(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b'])
    expect(movePin(['a', 'b', 'c'], 'a', 9)).toEqual(['b', 'c', 'a'])
    expect(movePin(['a', 'b'], 'missing', 0)).toEqual(['a', 'b'])
  })
})

it('stores only canonical reference fields from browser preferences', () => {
  const preferences = parseViewPreferences({
    templateFolder: { spaceId: 'space', itemId: 'templates', unexpected: 'Discarded label' },
    lastFolder: { docs: { spaceId: 'space', itemId: 'destination', unexpected: 'Discarded label' } }
  })
  expect(preferences.templateFolder).toEqual({ spaceId: 'space', itemId: 'templates' })
  expect(preferences.lastFolder.docs).toEqual({ spaceId: 'space', itemId: 'destination' })
})
