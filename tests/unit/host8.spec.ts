import { effectScope } from 'vue'
import { expect, it, vi } from 'vitest'

const hostPolicy = vi.hoisted(() => ({
  favorites: true,
  vault: false,
  drives: vi.fn(),
  getFileInfo: vi.fn(),
  getPathForFileId: vi.fn(),
  getVaultClaim: vi.fn(),
  requestNew: vi.fn()
}))
vi.mock('@opencloud-eu/web-pkg', () => ({
  useExtensionRegistry: () => ({
    extensions: hostPolicy.vault ? [[{ type: 'vault' }]] : []
  }),
  getVaultClaim: hostPolicy.getVaultClaim,
  markVaultStatus: vi.fn(),
  useAbility: () => ({
    can: (action: string, subject: string) =>
      action === 'read' && subject === 'Favorite' && hostPolicy.favorites
  }),
  useClientService: () => ({
    graphAuthenticated: { drives: { listMyDrives: hostPolicy.drives }, tags: {}, activities: {} },
    webdav: { getFileInfo: hostPolicy.getFileInfo, getPathForFileId: hostPolicy.getPathForFileId },
    httpAuthenticated: { post: hostPolicy.requestNew }
  }),
  useConfigStore: () => ({ serverUrl: 'https://cloud.example' }),
  useAuthStore: () => ({ userContextReady: true }),
  useUserStore: () => ({ user: { id: 'synthetic-user' } }),
  useAppProviderService: () => ({ mimeTypes: [], loadData: () => Promise.resolve() }),
  useCapabilityStore: () => ({ filesAppProviders: [], filesTags: false }),
  usePreviewService: () => ({ loadPreview: vi.fn() }),
  useFileActions: () => ({ getAllOpenWithActions: vi.fn() }),
  useFolderLink: () => ({ getParentFolderLink: vi.fn() }),
  useDownloadFile: () => ({ downloadFile: vi.fn() }),
  // The native Favorites view is not named files-favorites. Its visibility follows ability.
  useRouter: () => ({ hasRoute: (name: string) => name === 'native-editor-route', push: vi.fn() })
}))
import { useNativeOffice8 } from '../../src/adapters/opencloud/host8'

it.each([true, false])(
  'uses native Favorite read ability (%s) instead of a guessed route name',
  async (allowed) => {
    hostPolicy.favorites = allowed
    const scope = effectScope()
    const { context } = scope.run(() => useNativeOffice8({}))!
    await vi.waitFor(() => expect(context.value?.services.filters.favorites).toBe(allowed))
    context.value?.dispose()
    scope.stop()
  }
)

it('loads static configuration without a shared-file read or settings-management ability', () => {
  const scope = effectScope()
  const configuration = {
    allowPersonalTemplates: false,
    templateFolder: { spaceId: 'space', itemId: 'templates' },
    creationFormats: { docs: ['odt'] }
  }
  const { context } = scope.run(() => useNativeOffice8(configuration))!
  expect(context.value?.services.configuration).toEqual(configuration)
  expect(context.value?.services.configuration?.templateFolder).toEqual(
    configuration.templateFolder
  )
  expect(context.value?.services).not.toHaveProperty('administration')
  context.value?.dispose()
  scope.stop()
})
it('fails closed on obsolete shared-file configuration instead of silently ignoring it', () => {
  const scope = effectScope()
  const { context, status } = scope.run(() =>
    useNativeOffice8({ settingsFile: { spaceId: 'space', itemId: 'old' } })
  )!
  expect(context.value).toBeUndefined()
  expect(status.value).toContain('config.json')
  scope.stop()
})

it('rejects a remembered folder now inside a vault using its canonical path', async () => {
  hostPolicy.vault = true
  const root = { fileId: 'root', name: 'Personal', path: '/', isFolder: true }
  hostPolicy.drives.mockResolvedValue([{ id: 'space', name: 'Personal', driveType: 'personal' }])
  hostPolicy.getFileInfo.mockResolvedValue(root)
  hostPolicy.getPathForFileId.mockResolvedValue('/Vault/Remembered')
  hostPolicy.getVaultClaim.mockImplementation((_extensions, _space, path: string) =>
    path.startsWith('/Vault/') ? { vaultRoot: '/Vault' } : null
  )
  const scope = effectScope()
  try {
    const { context } = scope.run(() => useNativeOffice8({}))!
    const services = context.value!.services
    await expect(services.catalog.listSpaces(new AbortController().signal)).resolves.toMatchObject({
      ok: true
    })
    hostPolicy.getFileInfo.mockClear()
    const destination = { spaceId: 'space', itemId: 'remembered' }
    await expect(services.catalog.resolve(destination)).resolves.toEqual({
      ok: false,
      error: 'forbiddenOrMissing'
    })
    await expect(
      services.creation.blank({
        kind: 'docs',
        destination,
        format: { extension: 'odt', mimeType: 'application/vnd.oasis.opendocument.text' },
        name: 'New.odt'
      })
    ).resolves.toMatchObject({ ok: false, outcome: 'notSubmitted' })
    expect(hostPolicy.getFileInfo).not.toHaveBeenCalled()
    expect(hostPolicy.requestNew).not.toHaveBeenCalled()
  } finally {
    scope.stop()
    hostPolicy.vault = false
    hostPolicy.drives.mockReset()
    hostPolicy.getFileInfo.mockReset()
    hostPolicy.getPathForFileId.mockReset()
    hostPolicy.getVaultClaim.mockReset()
  }
})
