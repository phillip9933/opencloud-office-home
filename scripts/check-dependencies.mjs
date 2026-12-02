import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Exercise the actual parent resolutions affected by transitive security overrides.
const require = createRequire(import.meta.url)
const from = (parent, name) => createRequire(parent.resolve(name))
const sdk = from(require, '@opencloud-eu/extension-sdk')
const federation = from(sdk, '@module-federation/vite')
const dts = from(federation, '@module-federation/dts-plugin')
const Zip = dts('adm-zip')
const gettext = createRequire(import.meta.resolve('vue3-gettext'))
const { globSync } = gettext('glob')
const eslint = from(require, 'eslint')
const { Minimatch } = eslint('minimatch')
const webClient = createRequire(import.meta.resolve('@opencloud-eu/web-client'))
const webdav = from(webClient, 'webdav')
const happyDom = createRequire(import.meta.resolve('happy-dom'))

const root = mkdtempSync(join(tmpdir(), 'office-dependency-check-'))
try {
  const archive = new Zip()
  archive.addFile('types/nested/example.d.ts', Buffer.from('export type Example = string\n'))
  // This is the DTS plugin's Buffer -> extractAllTo contract, including nested directories.
  new Zip(archive.toBuffer()).extractAllTo(join(root, 'extracted'), true)
  assert.equal(
    readFileSync(join(root, 'extracted/types/nested/example.d.ts'), 'utf8'),
    'export type Example = string\n'
  )
  mkdirSync(join(root, 'outside'))
  mkdirSync(join(root, 'guarded'))
  symlinkSync(join(root, 'outside'), join(root, 'guarded/types'))
  assert.throws(() => new Zip(archive.toBuffer()).extractAllTo(join(root, 'guarded'), true))
  writeFileSync(join(root, 'extracted/types/ignore.d.ts'), '')
  assert.deepEqual(
    globSync('**/*.d.ts', { cwd: join(root, 'extracted'), ignore: ['**/ignore.d.ts'] }),
    ['types/nested/example.d.ts']
  )
  // ESLint uses both normal and partial-directory matching when walking source trees.
  const matcher = new Minimatch('src/**/*.{ts,vue}', { dot: true })
  assert.equal(matcher.match('src/components', true), true)
  assert.equal(matcher.match('src/components/Home.vue'), true)
  assert.equal(matcher.match('src/components/Home.css'), false)
  const { minimatch: matchWebDavPath } = webdav('minimatch')
  assert.equal(matchWebDavPath('/documents/example.odt', '*.odt', { matchBase: true }), true)
  assert.equal(matchWebDavPath('/documents/example.ods', '*.odt', { matchBase: true }), false)

  for (const parent of [webClient, webdav]) {
    const { XMLBuilder, XMLParser, XMLValidator } = parent('fast-xml-parser')
    const options = { ignoreAttributes: false }
    const expected = { 'd:href': { '#text': '/documents/example.odt', '@_xmlns:d': 'DAV:' } }
    const xml = new XMLBuilder(options).build(expected)
    assert.equal(XMLValidator.validate(xml), true)
    assert.deepEqual(new XMLParser(options).parse(xml), expected)
  }

  const { WebSocketServer } = dts('ws')
  assert.equal(dts('isomorphic-ws'), dts('ws'))
  const WebSocket = happyDom('ws')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', (socket) => socket.send('Office Home'))
  try {
    await once(server, 'listening', { signal: AbortSignal.timeout(5000) })
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
    try {
      const [message] = await once(client, 'message', { signal: AbortSignal.timeout(5000) })
      assert.equal(message.toString(), 'Office Home')
    } finally {
      client.close()
    }
  } finally {
    server.close()
  }
  console.log('Dependency compatibility: archive, glob, matcher, XML and WebSocket checks passed.')
} finally {
  rmSync(root, { recursive: true, force: true })
}
