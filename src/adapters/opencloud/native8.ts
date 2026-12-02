import type { Resource, SpaceResource } from '@opencloud-eu/web-client'
import type { WebDAV } from '@opencloud-eu/web-client/webdav'
import {
  fail,
  ok,
  refKey,
  type CreationRequest,
  type CreationResult,
  type ActionFeedback,
  type FileRecord,
  type FileRef,
  type OfficeServices,
  type Preview,
  type Result
} from '../../contracts/office'
import { createRecentStore } from '../../preferences/recents'
import { createViewPreferenceStore } from '../../preferences/view'
import { canCopyTemplate, folderTemplates } from '../../services/templates'
import {
  createCatalog8,
  catalogError,
  normalizeReadMetadata,
  opaqueSegment,
  type ReadPort8
} from './catalog8'
import { createProviderCapabilities8, type ProviderPort8 } from './providers8'
import { nativeAccess8 } from './access8'
import { canonicalRootDrives8 } from './roots8'
import { HttpStatusError } from './errors8'
import { defaultConfiguration, type OfficeConfiguration } from '../../configuration'
import { CREATION_TIMEOUT_MS } from '../../services/creation'
import { waitForResult } from '../../services/cancellation'

export interface NativeResource8 {
  space: SpaceResource
  resource: Resource
  file: FileRecord
}
export interface NativePort8 extends ReadPort8, ProviderPort8 {
  webdav: ReadPort8['webdav'] & Pick<WebDAV, 'copyFiles' | 'getPathForFileId'>
  // Host-authenticated request and native routes; no credential values enter this adapter.
  requestNew(url: string, signal: AbortSignal): Promise<{ status: number }>
  open(item: NativeResource8, mode: 'view' | 'edit', signal: AbortSignal): Promise<boolean>
  files(item: NativeResource8, sharing: boolean): Promise<boolean>
  download(item: NativeResource8): Promise<void>
  preview(item: NativeResource8, signal: AbortSignal): Promise<string | undefined>
}
interface NativeOptions {
  instance: string
  user: string
  session: () => string | undefined
  storage?: Storage
  configuration?: OfficeConfiguration
  filters: OfficeServices['filters']
}

function mutationError(error: unknown) {
  const known = catalogError(error)
  if (known !== 'unknown') return known
  // An unclassified failure after dispatch might still have created the file. Never retry it.
  return 'timeout'
}
function fullPath(parent: string, name: string) {
  return `${parent.replace(/\/$/, '')}/${name}`
}

/** Session-scoped integration with the host's file, creation and editor services. */
export function createNativeServices8(port: NativePort8, options: NativeOptions) {
  const initialSession = options.session()
  const session = () =>
    !disposed && options.session() === initialSession ? initialSession : undefined
  let disposed = false
  const configuration = options.configuration ?? defaultConfiguration()
  const catalog = createCatalog8(port, session, nativeAccess8, canonicalRootDrives8(port))
  const capabilities = createProviderCapabilities8(port, configuration.creationFormats)
  const pendingNames = new Set<string>()
  const previewUrls = new Set<string>()
  const abort = new AbortController()

  async function read(ref: FileRef, signal = abort.signal): Promise<Result<NativeResource8>> {
    if (!session()) return fail('unauthenticated')
    if (signal.aborted) return fail('cancelled')
    if (!opaqueSegment(ref.spaceId) || !opaqueSegment(ref.itemId)) return fail('forbiddenOrMissing')
    const space = catalog.space(ref.spaceId)
    if (!space) return fail('spaceUnavailable')
    try {
      const resource = await port.webdav.getFileInfo(
        space,
        { fileId: ref.itemId },
        { signal, extraProps: ['d:creationdate'] }
      )
      if (!session()) return fail('unauthenticated')
      if (signal.aborted) return fail('cancelled')
      const result = normalizeReadMetadata(space.id, resource)
      if (!result.ok) return result
      if (refKey(result.value.ref) !== refKey(ref)) return fail('forbiddenOrMissing')
      result.value.access = nativeAccess8(resource)
      if (!result.value.access.read) return fail('forbiddenOrMissing')
      return ok({ space, resource, file: result.value })
    } catch (error) {
      return fail(session() ? catalogError(error) : 'unauthenticated')
    }
  }

  async function confirmCreatedFile(
    input: CreationRequest,
    space: SpaceResource,
    path: string,
    signal: AbortSignal
  ): Promise<Result<FileRecord>> {
    if (!session()) return fail('unauthenticated')
    const resource = await port.webdav.getFileInfo(space, { path }, { signal })
    if (!session()) return fail('unauthenticated')
    if (signal.aborted) return fail('cancelled')
    const result = normalizeReadMetadata(space.id, resource)
    if (!result.ok) return fail('timeout')
    const file = result.value
    file.access = nativeAccess8(resource)
    if (
      !file.access.read ||
      file.kind !== 'file' ||
      file.name !== input.name ||
      file.mimeType !== input.format.mimeType
    )
      return fail('timeout')

    // A path lookup by itself cannot confirm which folder contained the returned file.
    if (resource.parentFolderId)
      return resource.parentFolderId === input.destination.itemId ? result : fail('timeout')

    const listing = await catalog.list({
      folder: input.destination,
      kind: 'any',
      signal
    })
    if (!session()) return fail('unauthenticated')
    if (!listing.ok) return fail('timeout')
    const named = listing.value.items.filter((item) => item.name === input.name)
    const member = named[0]
    if (
      named.length !== 1 ||
      member?.kind !== 'file' ||
      !member.access.read ||
      member.mimeType !== file.mimeType ||
      refKey(member.ref) !== refKey(file.ref)
    )
      return fail('timeout')
    return result
  }

  async function resolveFolderPath(
    ref: FileRef,
    space: SpaceResource,
    signal: AbortSignal
  ): Promise<Result<{ path: string; resource: Resource }>> {
    // ID-addressed DAV hrefs do not necessarily carry a space-relative path.
    const path: unknown = await port.webdav.getPathForFileId(ref.itemId, { signal })
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.length > 4096 ||
      /[\\\u0000-\u001f\u007f]/.test(path) ||
      path.split('/').some((part) => part === '.' || part === '..')
    )
      return fail('forbiddenOrMissing')
    signal.throwIfAborted()
    const resource = await port.webdav.getFileInfo(space, { path }, { signal })
    if (!session()) return fail('unauthenticated')
    signal.throwIfAborted()
    if (resource.fileId !== ref.itemId || !resource.isFolder || !nativeAccess8(resource).read)
      return fail('forbiddenOrMissing')
    return ok({ path, resource })
  }

  function findCreatedFile(
    input: CreationRequest,
    caller: AbortSignal
  ): Promise<Result<FileRecord | null>> {
    const deadline = AbortSignal.timeout(CREATION_TIMEOUT_MS)
    const signal = AbortSignal.any([abort.signal, caller, deadline])
    async function lookup(): Promise<Result<FileRecord | null>> {
      if (signal.aborted) return fail('cancelled')
      try {
        const destination = input.destination
        const folder = await read(destination, signal)
        if (!folder.ok) return folder
        if (folder.value.file.kind !== 'folder') return fail('forbiddenOrMissing')
        const { space } = folder.value
        const parent = await resolveFolderPath(destination, space, signal)
        if (!parent.ok) return parent
        const path = fullPath(parent.value.path, input.name)
        let resource: Resource
        try {
          resource = await port.webdav.getFileInfo(space, { path }, { signal })
        } catch (error) {
          if (isNotFound(error)) return ok(null)
          throw error
        }
        signal.throwIfAborted()
        if (!session()) return fail('unauthenticated')
        const result = normalizeReadMetadata(space.id, resource)
        if (!result.ok) return result
        const file = result.value
        file.access = nativeAccess8(resource)
        if (
          file.kind !== 'file' ||
          file.name !== input.name ||
          file.mimeType !== input.format.mimeType ||
          !file.access.read ||
          (resource.parentFolderId && resource.parentFolderId !== destination.itemId)
        )
          return fail('forbiddenOrMissing')

        // Verify the same object's current path and the selected folder without listing siblings.
        const currentPath = await port.webdav.getPathForFileId(file.ref.itemId, { signal })
        if (currentPath !== path) return fail('forbiddenOrMissing')
        const currentParent = await resolveFolderPath(destination, space, signal)
        if (!currentParent.ok) return currentParent
        return currentParent.value.path === parent.value.path ? result : fail('forbiddenOrMissing')
      } catch (error) {
        return fail(signal.aborted ? 'cancelled' : catalogError(error))
      }
    }
    return waitForResult(lookup(), signal).then((result) =>
      signal.reason === deadline.reason && deadline.aborted ? fail('timeout') : result
    )
  }

  async function create(input: CreationRequest, source?: FileRef): Promise<CreationResult> {
    const deadline = AbortSignal.timeout(CREATION_TIMEOUT_MS)
    const signal = AbortSignal.any([abort.signal, deadline])
    let dispatched = false
    let acknowledged = false
    let acquired = false
    const lock = `${refKey(input.destination)}:${input.name.toLowerCase()}`
    async function execute(): Promise<Result<FileRecord>> {
      if (!session()) return fail('unauthenticated')
      if (pendingNames.has(lock)) return fail('conflict')
      if (
        !input.name.trim() ||
        input.name.length > 255 ||
        /[/\\\u0000-\u001f\u007f]/.test(input.name) ||
        !input.name.toLowerCase().endsWith(`.${input.format.extension}`)
      )
        return fail('invalidName')
      pendingNames.add(lock)
      acquired = true
      try {
        const destination = await read(input.destination, signal)
        if (!destination.ok) return destination
        if (!destination.value.file.access.createChild) return fail('forbiddenOrMissing')
        const formats = await capabilities.creationFormats(input.kind)
        if (!formats.ok) return formats
        if (
          !formats.value.some(
            (f) => f.extension === input.format.extension && f.mimeType === input.format.mimeType
          )
        )
          return fail('unsupportedType')
        const parent = await resolveFolderPath(input.destination, destination.value.space, signal)
        if (!parent.ok) return parent
        if (!nativeAccess8(parent.value.resource).createChild) return fail('forbiddenOrMissing')
        const parentPath = parent.value.path
        const path = fullPath(parentPath, input.name)
        // Refuse pre-existing names; COPY additionally uses Overwrite:F. The app-provider remains
        // authoritative for a concurrent blank-name collision (verified live before release).
        try {
          await port.webdav.getFileInfo(destination.value.space, { path }, { signal })
          return fail('conflict')
        } catch (error) {
          if (catalogError(error) !== 'forbiddenOrMissing' || !isNotFound(error)) throw error
        }
        if (!session()) return fail('unauthenticated')
        signal.throwIfAborted()
        if (source) {
          const original = await read(source, signal)
          if (!original.ok) return original
          // DEV-LIMIT(DL-006): ODF template containers need native editor conversion, never rename.
          if (!canCopyTemplate(original.value.file, input.format)) return fail('unsupportedType')
          if (!session()) return fail('unauthenticated')
          signal.throwIfAborted()
          dispatched = true
          const copied = await port.webdav.copyFiles(
            original.value.space,
            { fileId: source.itemId },
            destination.value.space,
            { parentFolderId: input.destination.itemId, name: input.name },
            { overwrite: false, signal }
          )
          if (copied.status !== 201) return fail('timeout')
        } else {
          const capability = port.capabilities.filesAppProviders[0]
          if (!capability?.new_url) return fail('providerNotConfigured')
          const endpoint = new URL(capability.new_url, options.instance)
          if (
            endpoint.origin !== new URL(options.instance).origin ||
            endpoint.username ||
            endpoint.password
          )
            return fail('providerNotConfigured')
          endpoint.searchParams.set('parent_container_id', input.destination.itemId)
          endpoint.searchParams.set('filename', input.name)
          dispatched = true
          const response = await port.requestNew(endpoint.href, signal)
          if (response.status !== 200) throw new HttpStatusError(response.status)
        }
        acknowledged = true
        signal.throwIfAborted()
        return await confirmCreatedFile(input, destination.value.space, path, signal)
      } catch (error) {
        return fail(
          acknowledged ? 'timeout' : dispatched ? mutationError(error) : catalogError(error)
        )
      }
    }
    const completed = await waitForResult(execute(), signal)
    if (acquired) pendingNames.delete(lock)
    const result = deadline.aborted ? fail('timeout') : completed
    if (result.ok) return result
    return {
      ...result,
      outcome: !dispatched
        ? 'notSubmitted'
        : acknowledged ||
            ['network', 'timeout', 'unknown', 'cancelled', 'unauthenticated'].includes(result.error)
          ? 'uncertain'
          : 'rejected'
    }
  }

  const services: OfficeServices = {
    mode: 'native',
    configuration,
    catalog,
    capabilities,
    filters: options.filters,
    recents: createRecentStore(
      options,
      options.storage,
      Date.now,
      globalThis.navigator?.locks ?? false
    ),
    viewPreferences: createViewPreferenceStore(options, options.storage),
    creation: {
      blank: (input) => create(input),
      fromTemplate: (input) => create(input, input.template.source),
      find: findCreatedFile
    },
    templates(kind, selectedFolder, signal) {
      const folder = selectedFolder ?? configuration.templateFolder
      if (!folder) return Promise.resolve(ok({ items: [], partial: false }))
      const lifetime = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
      return folderTemplates(catalog, folder, kind, lifetime, canCopyTemplate)
    },
    editor: {
      async open(input) {
        const signal = input.signal ? AbortSignal.any([abort.signal, input.signal]) : abort.signal
        const item = await waitForResult(read(input.file, signal), signal)
        if (!item.ok) return item
        if (input.mode === 'edit' && !item.value.file.access.write)
          return fail('forbiddenOrMissing')
        try {
          if (!session()) return fail('unauthenticated')
          if (signal.aborted) return fail('cancelled')
          const accepted = await port.open(item.value, input.mode, signal)
          if (!session()) return fail('unauthenticated')
          if (accepted) return ok({ status: 'launchAccepted' })
          return fail(signal.aborted ? 'cancelled' : 'editorUnavailable')
        } catch (error) {
          return fail(catalogError(error))
        }
      }
    },
    actions: {
      showInFiles: (file) => files(file.ref, false),
      share: (file) => files(file.ref, true),
      async download(file) {
        const item = await read(file.ref)
        if (!item.ok) return item
        try {
          if (!session()) return fail('unauthenticated')
          await port.download(item.value)
          return session() ? ok({}) : fail('unauthenticated')
        } catch (error) {
          return fail(catalogError(error))
        }
      }
    },
    async preview(ref, signal): Promise<Result<Preview>> {
      const item = await read(ref)
      if (!item.ok) return item
      try {
        if (!session()) return fail('unauthenticated')
        const url = await port.preview(item.value, signal)
        if (!url) return fail('unsupportedType')
        if (!url.startsWith('blob:')) return fail('unsupportedType')
        if (!session() || signal.aborted) {
          URL.revokeObjectURL(url)
          return fail('cancelled')
        }
        previewUrls.add(url)
        return ok({
          url,
          release() {
            previewUrls.delete(url)
            URL.revokeObjectURL(url)
          }
        })
      } catch (error) {
        return fail(catalogError(error))
      }
    }
  }
  async function files(ref: FileRef, sharing: boolean): Promise<Result<ActionFeedback>> {
    const item = await read(ref)
    if (!item.ok) return item
    try {
      if (!session()) return fail('unauthenticated')
      return (await port.files(item.value, sharing)) ? ok({}) : fail('editorUnavailable')
    } catch (error) {
      return fail(catalogError(error))
    }
  }
  return {
    services,
    dispose() {
      disposed = true
      abort.abort()
      catalog.dispose()
      for (const url of previewUrls) URL.revokeObjectURL(url)
      previewUrls.clear()
    }
  }
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('statusCode' in error && error.statusCode === 404) return true
  if ('status' in error && error.status === 404) return true
  if (
    'response' in error &&
    error.response &&
    typeof error.response === 'object' &&
    'status' in error.response &&
    error.response.status === 404
  )
    return true
  return false
}
