import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {collectCompatMatrix, validateCompatMatrix} from '../scripts/plugins/m5-compat-matrix.mjs'
import {HOST_API_VERSION, PluginError, validateManifest} from '../packages/plugin-sdk/contract.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const {outputFiles: registryOutput} = await build({
  entryPoints: ['src/services/pluginRegistry.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external'
})
const registryModule = {exports: {}}
new Function('module', 'require', registryOutput[0].text)(registryModule, createRequire(import.meta.url))
const {pluginCapability, pluginReleases, supportsPluginPermission} = registryModule.exports

const snapshot = {
  catalog: {expiresAt: 0, authors: [], plugins: [], revoked: []},
  status: 'online',
  installed: [],
  platform: 'android',
  appVersion: '0.6.2',
  executableHost: true,
  executablePermissions: ['files.read', 'views.open']
}

function makeRelease(overrides = {}) {
  return {
    version: '1.0.0',
    minAppVersion: '0.6.0',
    platforms: ['android'],
    permissions: [],
    changelog: [],
    size: 100,
    format: 'bmplugin/1',
    hostApiVersion: 2,
    ...overrides
  }
}

function makeEntry(releases) {
  return {
    id: 'fixture.platform-probe',
    name: '平台适配样本',
    description: '验证必需与可选能力',
    author: 'fixture',
    category: 'tool',
    keywords: [],
    screenshots: [],
    releases
  }
}

test('compatibility matrix reads aligned real versions, digests and is deterministic', () => {
  const matrix = collectCompatMatrix(root)
  assert.deepEqual(validateCompatMatrix(matrix), {ok: true, problems: []})

  assert.equal(matrix.host.packageVersion, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version)
  assert.equal(matrix.host.cargoPackageVersion, matrix.host.packageVersion)
  assert.equal(matrix.host.versionsAligned, true)
  assert.equal(matrix.host.hostApiVersion, HOST_API_VERSION)
  assert.match(matrix.host.baselineSha, /^[0-9a-f]{40}$/)

  const packages = matrix.packages
  assert.equal(packages['@bilimusic/plugin-tools'].dependencies['@bilimusic/plugin-sdk'], packages['@bilimusic/plugin-sdk'].version)
  assert.equal(matrix.alignment.aligned, true)
  assert.deepEqual(Object.keys(packages['@bilimusic/plugin-sdk'].exports).toSorted(), ['.', './contract', './limits', './permissions', './theme', './view'])
  assert.deepEqual(Object.keys(packages['@bilimusic/plugin-ui'].exports).toSorted(), ['.', './preact'])
  assert.deepEqual(Object.keys(packages['@bilimusic/plugin-tools'].exports).toSorted(), ['.', './core'])

  assert.equal(matrix.upstream.pluginPlatformCodec.status, 'pending_upstream_pr')
  assert.equal(matrix.upstream.pluginPlatformCodec.pr, '#220')
  assert.equal(matrix.upstream.pluginPlatformCodec.owner, 'Sunsy30')
  assert.equal(matrix.upstream.pluginPlatform.status, 'pending_upstream_pr')
  assert.equal(matrix.upstream.pluginPlatform.pr, '#220')
  assert.equal(matrix.upstream.runtimeFix.pr, '#222')
  assert.equal(matrix.upstream.runtimeFix.owner, 'Sunsy30')

  const contractFiles = Object.keys(matrix.contracts.digests)
  assert.equal(contractFiles.length, 6)
  for (const [file, entry] of Object.entries(matrix.contracts.digests)) {
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, file)
    const actual = createHash('sha256')
      .update(readFileSync(join(root, file)))
      .digest('hex')
    assert.equal(entry.sha256, actual, `${file} digest must match the real file`)
  }

  assert.deepEqual(collectCompatMatrix(root), matrix)
  assert.equal(collectCompatMatrix(root, {baselineSha: 'a'.repeat(40)}).host.baselineSha, 'a'.repeat(40))

  const misaligned = structuredClone(matrix)
  misaligned.packages['@bilimusic/plugin-tools'].dependencies['@bilimusic/plugin-sdk'] = '0.0.1'
  assert.equal(validateCompatMatrix(misaligned).ok, false)

  const leaked = structuredClone(matrix)
  leaked.platformDependencies.globalDependencies.push('objc2')
  assert.equal(validateCompatMatrix(leaked).ok, false)

  const missingDigest = structuredClone(matrix)
  missingDigest.contracts.digests['packages/plugin-sdk/permissions.json'].sha256 = 'not-a-digest'
  assert.equal(validateCompatMatrix(missingDigest).ok, false)
})

test('Cargo platform-only dependencies stay inside their target cfg blocks', () => {
  const matrix = collectCompatMatrix(root)
  const {globalDependencies, targetBlocks, violations, isolated} = matrix.platformDependencies
  assert.equal(isolated, true)
  assert.deepEqual(violations, [])

  const platformCrates = ['objc2', 'mac-notification-sys', 'windows', 'winreg', 'webview2-com', 'tauri-plugin-android-player', 'tauri-plugin-ios-player', 'gtk']
  for (const crate of platformCrates) {
    assert.ok(!globalDependencies.includes(crate), `${crate} must not leak into global [dependencies]`)
  }
  const blockHas = (platformCondition, crate) =>
    targetBlocks.some(block => {
      const normalized = block.cfg
        .split('=')
        .map(part => part.trim())
        .join('=')
      return normalized.includes(`target_os="${platformCondition}"`) && block.dependencies.includes(crate)
    })
  assert.ok(blockHas('macos', 'objc2'))
  assert.ok(blockHas('windows', 'windows'))
  assert.ok(blockHas('windows', 'winreg'))
  assert.ok(blockHas('android', 'tauri-plugin-android-player'))
  assert.ok(blockHas('ios', 'tauri-plugin-ios-player'))
  assert.ok(blockHas('linux', 'gtk'))
})

test('required capabilities block incompatible platforms while optional capabilities degrade without blocking install', () => {
  assert.equal(supportsPluginPermission(snapshot, 'files.read'), true)
  assert.equal(supportsPluginPermission(snapshot, 'files.write'), false)

  const requiredRelease = makeRelease({permissions: [{name: 'files.write', required: true}]})
  const requiredEntry = makeEntry([requiredRelease])
  assert.equal(pluginReleases(snapshot, requiredEntry).installable, undefined)
  assert.equal(pluginReleases(snapshot, requiredEntry).incompatible, 'capability')
  const requiredCapability = pluginCapability(snapshot, requiredRelease.permissions[0], requiredRelease, true)
  assert.equal(requiredCapability.available, false)
  assert.equal(requiredCapability.granted, false)
  assert.ok(['implementation_missing', 'host_unsupported'].includes(requiredCapability.reason))

  const optionalRelease = makeRelease({version: '1.1.0', permissions: [{name: 'files.write', required: false}]})
  const optionalEntry = makeEntry([optionalRelease])
  const optionalResult = pluginReleases(snapshot, optionalEntry)
  assert.equal(optionalResult.installable?.version, '1.1.0')
  assert.equal(optionalResult.incompatible, undefined)
  const optionalCapability = pluginCapability(snapshot, optionalRelease.permissions[0], optionalRelease, false)
  assert.equal(optionalCapability.available, false)
  assert.equal(optionalCapability.granted, false)
  assert.ok(['implementation_missing', 'host_unsupported'].includes(optionalCapability.reason))

  const excludedPermission = {name: 'files.read', required: false, platforms: ['macos']}
  const excludedRelease = makeRelease({version: '1.2.0', permissions: [excludedPermission]})
  const excludedResult = pluginReleases(snapshot, makeEntry([excludedRelease]))
  assert.equal(excludedResult.installable?.version, '1.2.0')
  assert.equal(pluginCapability(snapshot, excludedPermission, excludedRelease, false).reason, 'platform_excluded')

  const supportedSnapshot = {...snapshot, executablePermissions: [...snapshot.executablePermissions, 'files.write']}
  assert.equal(supportsPluginPermission(supportedSnapshot, 'files.write'), true)
  assert.equal(pluginReleases(supportedSnapshot, requiredEntry).installable?.version, '1.0.0')
})

test('old clients and contract validation reject unrecognized permissions without crashing', () => {
  const manifest = {
    format: 'bmplugin/1',
    id: 'fixture.platform-probe',
    version: '1.0.0',
    hostApiVersion: HOST_API_VERSION,
    minAppVersion: '0.6.0',
    entry: 'code/main.js',
    platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'],
    permissions: [{name: 'files.read'}]
  }
  assert.doesNotThrow(() => validateManifest(manifest))

  for (const required of [true, false]) {
    const unknownManifest = {...manifest, permissions: [{name: 'future.unknown_cap', required}]}
    assert.throws(
      () => validateManifest(unknownManifest),
      error => error instanceof PluginError && error.code === 'invalid_argument'
    )
  }

  const unknownRelease = makeRelease({permissions: [{name: 'future.unknown_cap', required: true}]})
  assert.equal(supportsPluginPermission(snapshot, 'future.unknown_cap'), false)
  assert.equal(pluginReleases(snapshot, makeEntry([unknownRelease])).installable, undefined)
  assert.equal(pluginReleases(snapshot, makeEntry([unknownRelease])).incompatible, 'capability')
  const unknownCapability = pluginCapability(snapshot, unknownRelease.permissions[0], unknownRelease, true)
  assert.equal(unknownCapability.available, false)
  assert.ok(['implementation_missing', 'host_unsupported'].includes(unknownCapability.reason))
})

test('architecture exceptions are fully cleared', () => {
  const exceptions = JSON.parse(readFileSync(join(root, 'tests/fixtures/architecture-exceptions.json'), 'utf8'))
  assert.equal(exceptions.directionExceptions.length, 0)
  assert.equal(exceptions.stateWriteExceptions.length, 0)
  assert.deepEqual(exceptions.directionExceptions, [])
  assert.deepEqual(exceptions.stateWriteExceptions, [])
})
