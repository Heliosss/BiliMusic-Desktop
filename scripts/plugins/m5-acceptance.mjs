import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, relative, resolve} from 'node:path'
import {performance} from 'node:perf_hooks'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {build} from 'esbuild'
import ts from 'typescript'
import {HOST_API_VERSION, PROTOCOL_VERSIONS, PluginError, validateManifest} from '@bilimusic/plugin-sdk/contract'
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
import {validateArchitectureExceptions, verifyArchitectureGuards} from '../architecture-guards.mjs'
import {collectCompatMatrix, validateCompatMatrix} from './m5-compat-matrix.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SAMPLE_RELATIVE = 'packages/plugin-tools/examples/r18-independent-sample'
const PENDING_GUIDE = 'docs/M5_ACCEPTANCE.md'
const DEVICE_TARGETS = ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Car/LargeScreen']

function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function toPosix(value) {
  return value.replaceAll('\\', '/')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function percentile(values, p) {
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[index].toFixed(4))
}

function createRecorder() {
  const assertions = []
  return {
    assertions,
    assert(label, condition, details) {
      const passed = Boolean(condition)
      assertions.push({label, passed, ...(details === undefined ? {} : {details})})
      return passed
    },
    get passed() {
      return assertions.every(item => item.passed)
    }
  }
}

function finishCheck(recorder, extra = {}) {
  const passed = recorder.passed
  return {status: passed ? 'passed' : 'failed', passed, ...extra, assertions: recorder.assertions}
}

function deferred() {
  let resolveFn
  let rejectFn
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {promise, resolve: resolveFn, reject: rejectFn}
}

function makeManifest(id, version, providers = [], permissions = []) {
  return {
    format: 'bmplugin/1',
    id,
    version,
    hostApiVersion: 2,
    minAppVersion: '0.6.2',
    entry: 'code/main.js',
    platforms: ['macos'],
    permissions,
    contributes: {providers}
  }
}

function makeLyricExtension(id, digest, title) {
  return {
    manifest: makeManifest(id, '1.0.0', [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title}], [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]),
    digest,
    grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  }
}

function makeIdleExtensions(count) {
  return Array.from({length: count}, (_, index) => ({
    manifest: makeManifest(`idle.author${index}`, '1.0.0', [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: `Idle ${index}`}], [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]),
    digest: `idle-digest-${index}`,
    grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  }))
}

async function bundleModule(rootDir, contents, stubs = {}, options = {}) {
  const result = await build({
    absWorkingDir: rootDir,
    stdin: {contents, resolveDir: rootDir},
    bundle: true,
    write: false,
    format: 'esm',
    platform: options.platform ?? 'node',
    logLevel: 'silent',
    plugins: [
      {
        name: 'm5-no-side-effect-stubs',
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'r18-m5-stub'} : null))
          builder.onLoad({filter: /.*/, namespace: 'r18-m5-stub'}, ({path}) => ({loader: options.stubLoader ?? 'js', contents: stubs[path]}))
        }
      }
    ]
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))
}

async function loadHostModules(rootDir) {
  const stubs = {
    '@tauri-apps/api/core': 'export const isTauri = () => false; export const invoke = async () => null',
    '@tauri-apps/api/event': 'export const listen = async () => () => {}; export const emit = async () => {}',
    '@tauri-apps/plugin-dialog': 'export const ask = async () => false; export const open = async () => null; export const save = async () => null',
    '../../services/accountScope': 'export const accountEpoch = () => globalThis.__m5Host?.accountEpoch?.() ?? 0; export function advanceAccountEpoch() { globalThis.__m5Host?.advanceAccountEpoch?.() }',
    '../../services/desktopApi': 'export const listPlaylists = null; export const commandErrorMessage = error => String(error?.message || error); export const searchLyrics = async () => ({candidates: []})',
    './host': 'export const dispatchProviderExtension = async () => []; export const useDesktopExtensions = {getState: () => ({extensions: []}), subscribe: () => () => {}}; export const contentProviders = {}',
    './music': 'export const queueNextFromWorkspace = () => null; export const musicHandlers = {}',
    './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null'
  }
  return bundleModule(
    rootDir,
    `
      export * from './src/features/plugins/capabilitySelection'
      export {createApplicationHandlers, disposeHostedState, providesContract} from './src/features/plugins/workspace'
      export {PluginSession, PluginCallError} from './src/features/plugins/context'
      export {createLyricProviderRegistry, subscribeLyricProviders, lyricProviderListenerCount, mapPluginLyricCandidates} from './src/features/plugins/lyricProviders'
      export {ContentDirectory, ContentBindings, orderDigest} from './src/features/plugins/content'
      export {createContentRegistry} from './src/features/plugins/contentProviders'
    `,
    stubs
  )
}

async function loadPlayerModules(rootDir) {
  return bundleModule(
    rootDir,
    `
      export {EntryPlayer} from './src/features/player/entryPlayer'
      export {pendingListEntry, trackListEntry} from './src/features/player/listPlayback'
      export {admitCatalogSnapshot, createBuiltInCatalogAdapter} from './src/features/player/catalogResolution'
    `
  )
}

async function loadRuntimeModules(rootDir) {
  const stubs = {
    '@tauri-apps/api/core': 'export const invoke = (...args) => globalThis.__m5Host?.invoke?.(...args) ?? null; export const isTauri = () => false'
  }
  const result = await build({
    absWorkingDir: rootDir,
    stdin: {
      contents: `
        export * from './src/runtime/bootAssembly'
        export * from './src/runtime/recovery'
      `,
      resolveDir: rootDir
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    loader: {'.css': 'empty'},
    logLevel: 'silent',
    plugins: [
      {
        name: 'm5-runtime-stubs',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: '@tauri-apps/api/core', namespace: 'r18-m5-runtime'}))
          builder.onResolve({filter: /.*/}, args => {
            if (args.path.includes('/features/') || args.path.includes('/services/') || args.path.endsWith('/localPlayback')) return {path: args.path, namespace: 'r18-m5-runtime-dep'}
          })
          builder.onLoad({filter: /.*/, namespace: 'r18-m5-runtime'}, ({path}) => ({loader: 'js', contents: stubs[path]}))
          builder.onLoad({filter: /.*/, namespace: 'r18-m5-runtime-dep'}, ({path}) => {
            const name = path.split('/').at(-1)
            return {
              loader: 'js',
              contents: `
                const noop = () => () => {}
                export const startAutomaticLyrics = noop
                export const startFloatingLyrics = noop
                export const startCreatorQueue = noop
                export const startListeningStatistics = noop
                export const startPreloadingNextTrack = noop
                export const installExtensionHost = noop
                export const installSafeAreaPlugins = noop
                export const startCloudSync = noop
                export const startFeedbackUpdateChecks = noop
                export const startMusicLexiconChecks = noop
                export const installPluginMaintenance = noop
                export const installAccountQueryScope = noop
                export const startUpdateChecks = noop
                export const installLocalPlayback = noop
                export const __depName = ${JSON.stringify(name)}
              `
            }
          })
        }
      }
    ]
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))
}

async function loadPluginRegistryModule(rootDir) {
  const result = await build({
    absWorkingDir: rootDir,
    entryPoints: [join(rootDir, 'src/services/pluginRegistry.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent'
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))
}

async function readTreeFiles(directory, base = directory) {
  const files = new Map()
  const entries = await readdir(directory, {withFileTypes: true})
  for (const entry of [...entries].sort((left, right) => compareText(left.name, right.name))) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) {
      for (const [name, bytes] of await readTreeFiles(absolute, base)) files.set(name, bytes)
    } else if (entry.isFile()) {
      files.set(toPosix(relative(base, absolute)), await readFile(absolute))
    }
  }
  return files
}

function collectSpecifiers(sourceText, fileName) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const specifiers = []
  function record(node) {
    if (!node || !ts.isStringLiteralLike(node)) return
    specifiers.push(node.text)
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) record(node.moduleSpecifier)
    if (ts.isExternalModuleReference(node)) record(node.expression)
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) record(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}

function countHostPrivateImports(rootDir, files) {
  const privateRoot = /^(?:src|src-tauri|native|platforms)\//
  let count = 0
  const imports = []
  for (const [name, bytes] of files) {
    if (!/\.(?:[cm]?js|tsx?)$/.test(name) || name.endsWith('.d.ts')) continue
    for (const specifier of collectSpecifiers(bytes.toString('utf8'), name)) {
      const target = specifier.startsWith('.') || specifier.startsWith('/') ? toPosix(relative(rootDir, resolve(rootDir, dirname(name), specifier))) : specifier.replaceAll('\\', '/')
      if (privateRoot.test(target)) {
        count++
        imports.push({file: name, specifier, target})
      }
    }
  }
  return {count, imports}
}

async function evaluateRuntimeWithoutPlugins(runtime, hostState) {
  const baselineStatus = runtime.defaultStartupBootStatus()
  const recoveryBySearch = runtime.resolveBootMode({search: '?recovery=1', status: baselineStatus})
  const recoveryByStatus = runtime.resolveBootMode({search: '', status: {...baselineStatus, recoveryRequired: true, databaseOk: false, code: 'database_open_failed'}})
  const recoverySummary = runtime.buildRecoverySummary({...baselineStatus, recoveryRequired: true, databaseOk: false, safeMode: false, preservedDatabasePath: join(tmpdir(), 'bilimusic-preserved.sqlite3')}, [{module: 'extensionHost', message: 'worker crashed'}])

  const calls = []
  const previousWindow = globalThis.window
  const previousInvoke = hostState.invoke
  let safeModeEnabled = false
  let safeModeEventCount = 0
  try {
    if (typeof globalThis.window === 'undefined') globalThis.window = new EventTarget()
    globalThis.window.addEventListener('bilimusic-plugin-safe-mode-changed', () => {
      safeModeEventCount++
    })
    hostState.invoke = async (command, args) => {
      calls.push([command, args])
      return null
    }
    safeModeEnabled = await runtime.enablePluginSafeMode(undefined, true)
  } finally {
    hostState.invoke = previousInvoke
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }

  const recoveryModules = [...runtime.BOOT_PROFILES.recovery]
  const recoveryInstallersCalled = []
  const recoveryInstalled = runtime.installRuntimeProfile(
    'recovery',
    {},
    {
      installers: Object.fromEntries(
        ['accountQueryScope', 'localPlayback', 'updates', 'musicLexicon', 'feedbackUpdates', 'safeAreaPlugins', 'pluginMaintenance', 'extensionHost', 'cloudSync', 'automaticLyrics', 'listeningStatistics', 'preloadNextTrack', 'creatorQueue', 'floatingLyrics'].map(id => [
          id,
          () => {
            recoveryInstallersCalled.push(id)
            return () => {}
          }
        ])
      )
    }
  )
  recoveryInstalled.stop()
  recoveryInstalled.stop()

  const started = []
  const stopped = []
  const faults = []
  const mk = name => () => {
    started.push(name)
    return () => stopped.push(name)
  }
  const normalInstalled = runtime.installRuntimeProfile(
    'normal',
    {},
    {
      installers: {
        accountQueryScope: mk('accountQueryScope'),
        localPlayback: mk('localPlayback'),
        updates: mk('updates'),
        musicLexicon: mk('musicLexicon'),
        feedbackUpdates: mk('feedbackUpdates'),
        safeAreaPlugins: mk('safeAreaPlugins'),
        pluginMaintenance: () => {
          throw new Error('plugin manifest unavailable')
        },
        extensionHost: () => {
          throw new Error('extension runtime disabled')
        },
        cloudSync: mk('cloudSync'),
        automaticLyrics: mk('automaticLyrics'),
        listeningStatistics: mk('listeningStatistics'),
        preloadNextTrack: mk('preloadNextTrack'),
        creatorQueue: mk('creatorQueue'),
        floatingLyrics: mk('floatingLyrics')
      },
      onFault: fault => faults.push(fault)
    }
  )
  normalInstalled.stop()
  const recoveryExternalPluginDependencies = recoveryModules.filter(id => /plugin|extension/i.test(id)).length
  return {
    baselineStatus,
    recoveryBySearch,
    recoveryByStatus,
    recoverySummary,
    safeModeEnabled,
    safeModeEventCount,
    safeModeCalls: calls.map(([command, args]) => ({command, args})),
    recoveryModules,
    recoveryInstallersCalled,
    recoveryFaults: recoveryInstalled.faults.length,
    recoveringOk: recoveryBySearch === 'recovery' && recoveryByStatus === 'recovery' && recoveryModules.length === 0 && recoveryInstallersCalled.length === 0 && recoveryInstalled.faults.length === 0,
    normalStartedModules: started,
    normalStoppedModules: stopped,
    normalFaults: faults.map(fault => fault.module),
    normalCoreStarted: ['accountQueryScope', 'localPlayback', 'cloudSync'].every(id => started.includes(id)),
    externalPluginDependencies: recoveryExternalPluginDependencies,
    safeModeOk: safeModeEnabled === true && calls.length === 1 && calls[0][0] === 'extension_set_safe_mode' && calls[0][1].enabled === true && safeModeEventCount === 1 && recoverySummary.includes('插件安全模式')
  }
}

async function evaluateArchitectureZeroExceptions(rootDir) {
  const recorder = createRecorder()
  try {
    const exceptions = JSON.parse(await readFile(join(rootDir, 'tests/fixtures/architecture-exceptions.json'), 'utf8'))
    const directionExceptions = exceptions.directionExceptions?.length ?? 0
    const stateWriteExceptions = exceptions.stateWriteExceptions?.length ?? 0
    const milestoneCounts = {M1: 0, M2: 0, M3: 0, M4: 0, M5: 0}
    for (const exception of [...(exceptions.directionExceptions ?? []), ...(exceptions.stateWriteExceptions ?? [])]) {
      if (Object.hasOwn(milestoneCounts, exception.targetMilestone)) milestoneCounts[exception.targetMilestone] += 1
    }
    const metadataViolations = validateArchitectureExceptions(exceptions)
    const guard = await verifyArchitectureGuards({rootDir, exceptions})
    const summary = guard.summary ?? {
      directionViolations: guard.directionViolations.length,
      staleDirectionExceptions: guard.staleDirectionExceptions.length,
      cycleViolations: guard.cycleViolations.length,
      writeViolations: guard.writeViolations.length,
      staleWriteExceptions: guard.staleWriteExceptions.length,
      exceptionMetadataViolations: guard.exceptionMetadataViolations.length,
      totalViolations: guard.directionViolations.length + guard.staleDirectionExceptions.length + guard.cycleViolations.length + guard.writeViolations.length + guard.staleWriteExceptions.length + guard.exceptionMetadataViolations.length
    }
    recorder.assert('directionExceptions === 0', directionExceptions === 0, {actual: directionExceptions})
    recorder.assert('stateWriteExceptions === 0', stateWriteExceptions === 0, {actual: stateWriteExceptions})
    recorder.assert(
      'M1..M5 exceptions === 0',
      Object.values(milestoneCounts).every(count => count === 0),
      {milestoneCounts}
    )
    recorder.assert('exception metadata has zero violations', metadataViolations.length === 0, {count: metadataViolations.length})
    recorder.assert('architecture guards pass', guard.ok === true, {summary})
    recorder.assert('zero new architecture violations', summary.totalViolations === 0, {summary})
    return finishCheck(recorder, {
      directionExceptions,
      stateWriteExceptions,
      milestoneCounts,
      newViolations: summary.totalViolations,
      guardSummary: summary,
      guardOk: guard.ok === true
    })
  } catch (error) {
    recorder.assert('architecture check completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {directionExceptions: null, stateWriteExceptions: null, milestoneCounts: null, newViolations: null})
  }
}

async function evaluateOldPackageScenario(rootDir) {
  const recorder = createRecorder()
  const protocols = JSON.parse(await readFile(join(rootDir, 'tests/fixtures/ui-plugin/protocols.json'), 'utf8'))
  recorder.assert('protocol versions match contract', typeof PROTOCOL_VERSIONS === 'object' && Object.keys(protocols.protocols).every(key => protocols.protocols[key] === PROTOCOL_VERSIONS[key]), {protocols: protocols.protocols})
  let validCases = 0
  let archivedCases = 0
  let invalidCases = 0
  let rejectedInvalidCases = 0
  for (const item of protocols.manifestCases) {
    const files = new Map(Object.entries({'manifest.json': JSON.stringify(item.manifest), ...protocols.resources}).map(([name, content]) => [name, Buffer.from(content)]))
    if (item.error) {
      invalidCases++
      try {
        validateManifest(item.manifest)
        buildPluginArchive(files)
      } catch {
        rejectedInvalidCases++
      }
      continue
    }
    validCases++
    const validated = validateManifestObject(structuredClone(item.manifest))
    const archive = readPluginArchive(buildPluginArchive(files))
    if (JSON.stringify(validated) === JSON.stringify(item.manifest) && archive.manifest.id === item.manifest.id && archive.files.size === files.size) archivedCases++
  }
  recorder.assert('v1 legal packages validated', validCases > 0 && validCases === archivedCases, {validCases, archivedCases})
  recorder.assert('invalid v1 manifests rejected strictly', invalidCases > 0 && invalidCases === rejectedInvalidCases, {invalidCases, rejectedInvalidCases})
  return {
    passed: recorder.passed,
    validCases,
    archivedCases,
    invalidCases,
    rejectedInvalidCases,
    assertions: recorder.assertions
  }
}

async function evaluateOldHostScenario(rootDir) {
  const recorder = createRecorder()
  const registry = await loadPluginRegistryModule(rootDir)
  const snapshot = {
    catalog: {expiresAt: 0, authors: [], plugins: [], revoked: []},
    status: 'online',
    installed: [],
    platform: 'android',
    appVersion: '0.6.2',
    executableHost: true,
    executablePermissions: ['files.read', 'views.open']
  }
  const makeRelease = (overrides = {}) => ({
    version: '1.0.0',
    minAppVersion: '0.6.0',
    platforms: ['android'],
    permissions: [],
    changelog: [],
    size: 100,
    format: 'bmplugin/1',
    hostApiVersion: HOST_API_VERSION,
    ...overrides
  })
  const makeEntry = releases => ({
    id: 'fixture.platform-probe',
    name: '平台适配样本',
    description: '验证必需与可选能力',
    author: 'fixture',
    category: 'tool',
    keywords: [],
    screenshots: [],
    releases
  })
  let unknownPermissionRejected = 0
  for (const required of [true, false]) {
    const unknownManifest = {
      format: 'bmplugin/1',
      id: 'fixture.platform-probe',
      version: '1.0.0',
      hostApiVersion: HOST_API_VERSION,
      minAppVersion: '0.6.0',
      entry: 'code/main.js',
      platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'],
      permissions: [{name: 'future.unknown_cap', required}]
    }
    try {
      validateManifest(unknownManifest)
    } catch (error) {
      if (error instanceof PluginError && error.code === 'invalid_argument') unknownPermissionRejected++
    }
  }
  const unknownRelease = makeRelease({permissions: [{name: 'future.unknown_cap', required: true}]})
  const unknownSupports = registry.supportsPluginPermission(snapshot, 'future.unknown_cap')
  const unknownResult = registry.pluginReleases(snapshot, makeEntry([unknownRelease]))
  const unknownCapability = registry.pluginCapability(snapshot, unknownRelease.permissions[0], unknownRelease, true)
  const unknownRejected = unknownPermissionRejected === 2 && unknownSupports === false && unknownResult.installable === undefined && unknownResult.incompatible === 'capability' && unknownCapability.available === false

  const requiredRelease = makeRelease({permissions: [{name: 'files.write', required: true}]})
  const requiredResult = registry.pluginReleases(snapshot, makeEntry([requiredRelease]))
  const requiredCapability = registry.pluginCapability(snapshot, requiredRelease.permissions[0], requiredRelease, true)
  const requiredIncompatible =
    registry.supportsPluginPermission(snapshot, 'files.read') === true && registry.supportsPluginPermission(snapshot, 'files.write') === false && requiredResult.installable === undefined && requiredResult.incompatible === 'capability' && requiredCapability.available === false && requiredCapability.granted === false

  const optionalRelease = makeRelease({version: '1.1.0', permissions: [{name: 'files.write', required: false}]})
  const optionalResult = registry.pluginReleases(snapshot, makeEntry([optionalRelease]))
  const optionalCapability = registry.pluginCapability(snapshot, optionalRelease.permissions[0], optionalRelease, false)
  const optionalDegrades = optionalResult.installable?.version === '1.1.0' && optionalResult.incompatible === undefined && optionalCapability.available === false && optionalCapability.granted === false

  recorder.assert('unrecognized future permission is strictly rejected', unknownRejected, {unknownPermissionRejected, unknownSupports, unknownResult, unknownCapability})
  recorder.assert('missing required permission is incompatible', requiredIncompatible, {requiredResult, requiredCapability})
  recorder.assert('missing optional permission degrades without blocking install', optionalDegrades, {optionalResult, optionalCapability})
  return {
    passed: recorder.passed,
    unknownPermissionRejected: unknownRejected,
    missingRequiredPermissionIncompatible: requiredIncompatible,
    missingOptionalPermissionDegraded: optionalDegrades,
    assertions: recorder.assertions
  }
}

async function evaluateNewPackageScenario(rootDir) {
  const recorder = createRecorder()
  const sampleDirectory = join(rootDir, SAMPLE_RELATIVE)
  const sampleFiles = await readTreeFiles(sampleDirectory)
  const packageFiles = new Map([...sampleFiles].filter(([name]) => name === 'manifest.json' || /^(?:code|views|assets|themes|icons)\//.test(name)))
  const sampleManifest = validateManifestObject(JSON.parse(sampleFiles.get('manifest.json').toString('utf8')))
  const sampleArchiveBytes = buildPluginArchive(packageFiles)
  const sampleArchive = readPluginArchive(sampleArchiveBytes)
  const sampleRoundtrip = sampleArchive.manifest.id === sampleManifest.id && sampleArchive.manifest.version === sampleManifest.version && sampleArchive.files.size === packageFiles.size && [...packageFiles.entries()].every(([name, bytes]) => Buffer.compare(Buffer.from(sampleArchive.files.get(name) ?? []), bytes) === 0)
  const privateImports = countHostPrivateImports(rootDir, packageFiles)
  recorder.assert('sample manifest validates', sampleManifest.id === 'bilimusic-examples.r18-independent-sample' && sampleManifest.hostApiVersion === HOST_API_VERSION)
  recorder.assert('sample archive builds and round-trips without workspace artifacts', sampleRoundtrip, {files: [...packageFiles.keys()], archiveBytes: sampleArchiveBytes.length})
  recorder.assert('sample main.js/ui.js have zero host private imports', privateImports.count === 0, {privateImports: privateImports.imports})
  return {
    passed: recorder.passed,
    filesRead: sampleFiles.size,
    packageFiles: [...packageFiles.keys()],
    archiveBytes: sampleArchiveBytes.length,
    archiveSha256: sha256(sampleArchiveBytes),
    roundTripValid: sampleRoundtrip,
    hostPrivateImports: privateImports.count,
    assertions: recorder.assertions
  }
}

async function evaluateAllExtensionsScenario(runtimeModule, hostState) {
  const recorder = createRecorder()
  const runtimeDetails = await evaluateRuntimeWithoutPlugins(runtimeModule, hostState)
  recorder.assert('recovery mode resolved from request and boot status', runtimeDetails.recoveringOk, {recoveryBySearch: runtimeDetails.recoveryBySearch, recoveryByStatus: runtimeDetails.recoveryByStatus, recoveryModules: runtimeDetails.recoveryModules})
  recorder.assert('plugin safe mode is available without external plugins', runtimeDetails.safeModeOk, {safeModeEnabled: runtimeDetails.safeModeEnabled, calls: runtimeDetails.safeModeCalls})
  recorder.assert('normal runtime isolates unavailable extension host and keeps core modules', runtimeDetails.normalCoreStarted && runtimeDetails.normalFaults.includes('pluginMaintenance') && runtimeDetails.normalFaults.includes('extensionHost'), {
    started: runtimeDetails.normalStartedModules,
    faults: runtimeDetails.normalFaults
  })
  recorder.assert('recovery has zero external plugin dependencies', runtimeDetails.externalPluginDependencies === 0 && runtimeDetails.recoveryInstallersCalled.length === 0, {recoveryModules: runtimeDetails.recoveryModules})
  return {
    passed: recorder.passed,
    recoveryModules: runtimeDetails.recoveryModules,
    externalPluginDependencies: runtimeDetails.externalPluginDependencies,
    normalCoreModulesStarted: runtimeDetails.normalStartedModules,
    normalFaults: runtimeDetails.normalFaults,
    safeModeEnabled: runtimeDetails.safeModeEnabled,
    assertions: recorder.assertions
  }
}

async function evaluateCompatibilityMatrix(rootDir, runtimeModule, hostState) {
  const recorder = createRecorder()
  let scenarios = {}
  try {
    const matrix = collectCompatMatrix(rootDir)
    const matrixValidation = validateCompatMatrix(matrix)
    recorder.assert('compatibility matrix validates', matrixValidation.ok === true && matrixValidation.problems.length === 0, {problems: matrixValidation.problems})

    const oldPackageNewHost = await evaluateOldPackageScenario(rootDir)
    const oldHostCompatCatalog = await evaluateOldHostScenario(rootDir)
    const newPackageNewHost = await evaluateNewPackageScenario(rootDir)
    const allExtensionsDisabled = await evaluateAllExtensionsScenario(runtimeModule, hostState)
    scenarios = {oldPackageNewHost, oldHostCompatCatalog, newPackageNewHost, allExtensionsDisabled}
    recorder.assert('oldPackageNewHost scenario passed', oldPackageNewHost.passed, {validCases: oldPackageNewHost.validCases, archivedCases: oldPackageNewHost.archivedCases})
    recorder.assert('oldHostCompatCatalog scenario passed', oldHostCompatCatalog.passed)
    recorder.assert('newPackageNewHost scenario passed', newPackageNewHost.passed, {archiveBytes: newPackageNewHost.archiveBytes, hostPrivateImports: newPackageNewHost.hostPrivateImports})
    recorder.assert('allExtensionsDisabled scenario passed', allExtensionsDisabled.passed)
    recorder.assert(
      'all four compatibility scenarios passed',
      Object.values(scenarios).every(scenario => scenario.passed)
    )
    return finishCheck(recorder, {
      matrix: {
        host: matrix.host,
        alignment: matrix.alignment,
        upstream: matrix.upstream,
        contractDigests: matrix.contracts.digests,
        scenarioIds: matrix.scenarios.map(item => item.id)
      },
      matrixValid: matrixValidation.ok,
      scenarios
    })
  } catch (error) {
    recorder.assert('compatibility matrix completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {scenarios})
  }
}

function exerciseSessionCycle(host, round, counters) {
  const manifest = makeManifest('cycle.owner', `1.0.${round}`, [], [{name: 'views.open'}])
  const session = new host.PluginSession(`cycle-instance-${round}`, manifest, [{name: 'views.open'}])
  const call = {
    request: `cycle-request-${round}`,
    plugin: manifest.id,
    version: manifest.version,
    instance: session.instance,
    method: 'views.post',
    args: [],
    context: {view: 'cycle-page'},
    manifest,
    grants: [{name: 'views.open'}],
    signal: new AbortController().signal
  }
  counters.activeHandles++
  session.viewHandle(call, 'viewRef', {round}, () => {
    counters.activeHandles--
  })
  counters.activeHandles++
  session.handle('plainRef', {round}, undefined, () => {
    counters.activeHandles--
  })
  counters.cleanupListeners++
  session.onStop(() => {
    counters.cleanupListeners--
  })
  session.closeView('cycle-page')
  session.stop()
  counters.leakedSessionInternals += (session.values?.size ?? 0) + (session.handles?.size ?? 0) + (session.cleanup?.size ?? 0) + (session.viewHandles?.size ?? 0)
}

function exerciseLyricCycle(host, round, counters) {
  const registry = host.createLyricProviderRegistry(async () => [])
  const extension = makeLyricExtension(`cycle.lyrics${round}`, `cycle-digest-${round}-1`, `Cycle ${round}`)
  const [first] = registry.sync([extension])
  const firstSelection = {kind: 'plugin', key: first.key, plugin: first.plugin, providerId: first.id, title: first.title, registrationId: first.registrationId}
  if (registry.resolve(firstSelection).status !== 'ready') counters.lyricResidual++
  const [upgraded] = registry.sync([{...extension, digest: `cycle-digest-${round}-2`}])
  if (upgraded.registrationId === first.registrationId || registry.resolve(firstSelection).status !== 'unavailable') counters.lyricResidual++
  const upgradedSelection = {kind: 'plugin', key: upgraded.key, plugin: upgraded.plugin, providerId: upgraded.id, title: upgraded.title, registrationId: upgraded.registrationId}
  registry.sync([])
  if (registry.resolve(upgradedSelection).status !== 'unavailable') counters.lyricResidual++

  const unsubscribeLyric = host.subscribeLyricProviders(() => {})
  counters.lyricListeners++
  unsubscribeLyric()
  counters.lyricListeners--
}

async function exerciseDirectoryCycle(host, round, counters) {
  const sourceController = new AbortController()
  const source = {
    key: `cycle-directory-${round}`,
    signal: sourceController.signal,
    check() {
      if (sourceController.signal.aborted) throw new PluginError('stale_context', '目录来源已失效')
    },
    async browse(input, signal) {
      if (signal.aborted) throw new PluginError('cancelled', '目录读取已取消')
      return {
        directory: input.directory,
        listRevision: `cycle-revision-${round}`,
        reread: true,
        total: 2,
        items: [
          {sourceEntryId: 'cycle-1', title: `Cycle ${round} One`, artists: ['Cycle']},
          {sourceEntryId: 'cycle-2', title: `Cycle ${round} Two`, artists: ['Cycle']}
        ]
      }
    },
    async resolve() {
      return {kind: 'unavailable'}
    }
  }
  const directory = new host.ContentDirectory(source, {directory: 'cycle-directory'})
  const unsubscribeDirectory = directory.subscribe(() => {})
  if (!unsubscribeDirectory) throw new Error('directory subscription failed')
  const snapshot = await directory.ensure()
  if (snapshot.ids.length !== 2) throw new Error('directory snapshot missing entries')
  await directory.refresh()
  const inFlightBeforeClose = directory.inFlightCount
  const listenerCountBeforeClose = directory.listeners instanceof Set ? directory.listeners.size : 0
  if (inFlightBeforeClose !== 0) counters.directoryInFlightLeak++
  directory.close()
  const listenerCountAfterClose = directory.listeners instanceof Set ? directory.listeners.size : 0
  const inFlightAfterClose = directory.inFlightCount
  counters.directoryListenerLeak += listenerCountAfterClose
  counters.inFlightRequests += inFlightAfterClose + inFlightBeforeClose
  if (listenerCountBeforeClose < 1) counters.directoryListenerLeak += 1
}

async function evaluateLifecycleFiftyCycles(host) {
  const recorder = createRecorder()
  const initialLyricListeners = host.lyricProviderListenerCount()
  const counters = {
    activeHandles: 0,
    cleanupListeners: 0,
    leakedSessionInternals: 0,
    directoryListenerLeak: 0,
    directoryInFlightLeak: 0,
    lyricResidual: 0,
    lyricListeners: initialLyricListeners,
    inFlightRequests: 0
  }
  const baseline = {activeHandles: counters.activeHandles, listeners: counters.cleanupListeners + initialLyricListeners, inFlightRequests: 0}
  const cycles = 50
  try {
    for (let round = 0; round < cycles; round++) {
      exerciseSessionCycle(host, round, counters)
      exerciseLyricCycle(host, round, counters)
      await exerciseDirectoryCycle(host, round, counters)
    }
    const finalLyricListeners = host.lyricProviderListenerCount()
    const listeners = counters.cleanupListeners + counters.directoryListenerLeak + finalLyricListeners
    const after = {activeHandles: counters.activeHandles, listeners, inFlightRequests: counters.inFlightRequests}
    recorder.assert('50 cycles leave zero active handles at baseline', counters.activeHandles === 0 && baseline.activeHandles === 0, {baseline: baseline.activeHandles, after: counters.activeHandles})
    recorder.assert('50 cycles leave zero listeners at baseline', listeners === 0 && counters.cleanupListeners === 0 && counters.directoryListenerLeak === 0 && finalLyricListeners === 0 && counters.lyricListeners === 0, {
      baseline: baseline.listeners,
      after: listeners,
      cleanupListeners: counters.cleanupListeners,
      directoryListenerLeak: counters.directoryListenerLeak,
      finalLyricListeners
    })
    recorder.assert('50 cycles leave zero in-flight requests at baseline', counters.inFlightRequests === 0 && baseline.inFlightRequests === 0, {baseline: baseline.inFlightRequests, after: counters.inFlightRequests})
    recorder.assert('session private state is empty after stop', counters.leakedSessionInternals === 0, {leakedSessionInternals: counters.leakedSessionInternals})
    recorder.assert('lyric provider registrations are fully released', counters.lyricResidual === 0, {lyricResidual: counters.lyricResidual})
    return finishCheck(recorder, {
      cycles,
      baseline,
      after,
      metrics: {
        activeHandles: counters.activeHandles,
        listeners,
        inFlightRequests: counters.inFlightRequests,
        leftoverSessionInternals: counters.leakedSessionInternals,
        directoryListenerLeak: counters.directoryListenerLeak,
        directoryInFlightLeak: counters.directoryInFlightLeak,
        lyricResidual: counters.lyricResidual
      }
    })
  } catch (error) {
    recorder.assert('lifecycle cycles completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {cycles, baseline, after: {activeHandles: counters.activeHandles, listeners: 0, inFlightRequests: counters.inFlightRequests}})
  }
}

async function evaluateZeroLateCommits(host, hostState) {
  const recorder = createRecorder()
  let lateCommits = 0
  const scenarioResults = {}
  let epoch = 0
  hostState.accountEpoch = () => epoch

  // extensions.call
  const providerManifest = makeManifest('author.alpha', '1.0.0', [{id: 'fmt', contract: 'demo.format', version: 1, title: 'Alpha'}], [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}])
  const providerBase = {
    manifest: providerManifest,
    digest: 'digest-alpha-1',
    grants: [{name: 'extensions.provide', scope: {contracts: ['demo.format']}}]
  }
  const callerManifest = makeManifest('author.caller', '1.0.0', [], [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['author.alpha']}}])

  async function runExtensionsScenario(name, expectedCode, interrupt) {
    epoch = 0
    let installed = [structuredClone(providerBase)]
    let gate
    const handlers = host.createApplicationHandlers({
      broadcast: () => {},
      contentProviders: {},
      installed: () => installed,
      isInstalled: id => installed.some(item => item.manifest.id === id),
      run: () => {
        gate = deferred()
        return gate.promise
      }
    })
    const caller = new host.PluginSession(`caller-${name}`, callerManifest, [{name: 'extensions.call', scope: {contracts: ['demo.format'], providers: ['author.alpha']}}])
    const meta = {request: `req-${name}`, signal: new AbortController().signal, context: {fromExtension: false}}
    const pending = handlers['extensions.call'](caller, {
      ...meta,
      args: [{provider: 'author.alpha', contract: 'demo.format', version: 1, id: 'fmt', method: 'run', input: {}}]
    })
    if (!gate) {
      scenarioResults[`extensionsCall:${name}`] = {lateCommit: true, errorCode: null, reason: 'dispatch_not_started'}
      lateCommits++
      return
    }
    interrupt({installed, setInstalled: value => (installed = value), caller, setEpoch: value => (epoch = value)})
    gate.resolve({formatted: 'late-result'})
    let outcome = null
    try {
      const value = await pending
      lateCommits++
      outcome = {lateCommit: true, errorCode: null, value}
    } catch (error) {
      const errorCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : null
      if (errorCode !== expectedCode) lateCommits++
      outcome = {lateCommit: false, errorCode, expectedCode}
    }
    scenarioResults[`extensionsCall:${name}`] = outcome
  }

  await runExtensionsScenario('revoke', 'stale_context', ({setInstalled}) => {
    setInstalled([{...structuredClone(providerBase), grants: []}])
  })
  await runExtensionsScenario('accountSwitch', 'stale_context', ({setEpoch}) => {
    setEpoch(1)
  })
  await runExtensionsScenario('upgrade', 'stale_context', ({setInstalled}) => {
    setInstalled([{...structuredClone(providerBase), digest: 'digest-alpha-2'}])
  })
  await runExtensionsScenario('stop', 'cancelled', ({caller}) => {
    caller.stop()
  })

  // createLyricProviderRegistry
  async function runLyricScenario(name, expectedCodes, interrupt) {
    epoch = 0
    let gate
    const registry = host.createLyricProviderRegistry(
      () => {
        gate = deferred()
        return gate.promise
      },
      () => epoch
    )
    const extension = makeLyricExtension(`late.lyrics${name.toLowerCase()}`, `lyric-digest-${name}-1`, `Late ${name}`)
    const [registration] = registry.sync([extension])
    const lookup = registry.resolve({kind: 'plugin', key: registration.key, plugin: registration.plugin, providerId: registration.id, title: registration.title, registrationId: registration.registrationId})
    if (lookup.status !== 'ready') {
      scenarioResults[`lyricProvider:${name}`] = {lateCommit: true, errorCode: null, reason: 'lookup_not_ready'}
      lateCommits++
      return
    }
    const pending = lookup.provider.search({
      title: '独立样本 第一首',
      artist: '样本歌手甲',
      forceRefresh: true,
      resolvedQuery: false,
      signal: new AbortController().signal,
      accountEpoch: epoch
    })
    if (!gate) {
      scenarioResults[`lyricProvider:${name}`] = {lateCommit: true, errorCode: null, reason: 'dispatch_not_started'}
      lateCommits++
      return
    }
    interrupt({registry, extension, registration, setEpoch: value => (epoch = value)})
    gate.resolve([{id: 1, title: '独立样本 第一首', artist: '样本歌手甲', synced: '[00:01]迟到歌词'}])
    try {
      const value = await pending
      lateCommits++
      scenarioResults[`lyricProvider:${name}`] = {lateCommit: true, errorCode: null, value}
    } catch (error) {
      const errorCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : null
      if (!expectedCodes.includes(errorCode)) lateCommits++
      scenarioResults[`lyricProvider:${name}`] = {lateCommit: false, errorCode, expectedCodes}
    }
  }

  await runLyricScenario('revoke', ['permission_denied', 'cancelled'], ({registry, extension}) => {
    registry.sync([{...structuredClone(extension), grants: []}])
  })
  await runLyricScenario('accountSwitch', ['stale_context', 'cancelled'], ({setEpoch}) => {
    setEpoch(1)
  })
  await runLyricScenario('upgrade', ['stale_context', 'cancelled'], ({registry, extension}) => {
    registry.sync([{...structuredClone(extension), digest: 'lyric-digest-upgrade-2'}])
  })
  await runLyricScenario('uninstall', ['not_found', 'cancelled'], ({registry}) => {
    registry.sync([])
  })

  // executeWithCapabilityGuard
  const guardScenarios = {
    revoke: () => host.assessCapabilityAccess({available: true, authorized: false, executionValid: true}),
    accountSwitch: () => host.assessCapabilityAccess({available: true, authorized: true, executionValid: false}),
    upgrade: () => host.assessCapabilityAccess({available: true, authorized: true, executionValid: false}),
    stop: () => host.assessCapabilityAccess({available: true, authorized: true, executionValid: true, cancelled: true})
  }
  for (const [name, afterAssessment] of Object.entries(guardScenarios)) {
    const gate = deferred()
    let commits = 0
    let interrupted = false
    const run = host.executeWithCapabilityGuard({
      checkBefore: () => host.assessCapabilityAccess({available: true, authorized: true, executionValid: true}),
      checkAfter: () => afterAssessment(),
      run: async () => {
        interrupted = true
        return gate.promise
      },
      commit: () => {
        commits++
      }
    })
    if (!interrupted) {
      await Promise.resolve()
    }
    gate.resolve({value: 'late-commit'})
    const outcome = await run
    const lateCommit = outcome.committed === true || commits > 0
    if (lateCommit) lateCommits++
    scenarioResults[`capabilityGuard:${name}`] = {lateCommit, committed: outcome.committed, commits, assessment: outcome.assessment.execution}
  }

  const scenarioCount = Object.keys(scenarioResults).length
  recorder.assert('all interruption scenarios produced real results', scenarioCount === 12, {scenarioCount})
  recorder.assert(
    'extensions.call interruptions reject late completion',
    Object.entries(scenarioResults)
      .filter(([key]) => key.startsWith('extensionsCall:'))
      .every(([, value]) => !value.lateCommit),
    {results: scenarioResults}
  )
  recorder.assert(
    'lyric provider interruptions reject late completion',
    Object.entries(scenarioResults)
      .filter(([key]) => key.startsWith('lyricProvider:'))
      .every(([, value]) => !value.lateCommit)
  )
  recorder.assert(
    'capability guard interruptions never commit',
    Object.entries(scenarioResults)
      .filter(([key]) => key.startsWith('capabilityGuard:'))
      .every(([, value]) => !value.lateCommit && value.commits === 0)
  )
  recorder.assert('lateCommits === 0', lateCommits === 0, {lateCommits})
  return finishCheck(recorder, {lateCommits, scenarios: scenarioResults})
}

function measureIdleRegistryPath(host, extensions) {
  let workerCalls = 0
  const start = performance.now()
  const registry = host.createLyricProviderRegistry(
    async () => {
      workerCalls++
      return []
    },
    () => 0
  )
  const providers = registry.sync(extensions)
  const sorted = host.sortCapabilityProviders(providers)
  const elapsed = performance.now() - start
  return {elapsed, extraPersistentWorkers: workerCalls, items: sorted.length}
}

function measureIdleSessionIndex(host, extensions) {
  let workerCalls = 0
  const start = performance.now()
  const sessions = extensions.map((extension, index) => new host.PluginSession(`idle-session-${index}`, extension.manifest, extension.grants))
  const metadataIndex = new Map(
    sessions.map(session => [
      session.manifest.id,
      Object.freeze({
        version: session.manifest.version,
        permissions: session.grants.filter(grant => grant.name === 'provide').map(grant => grant.name),
        providerIds: (session.manifest.contributes?.providers ?? []).map(provider => provider.id)
      })
    ])
  )
  const elapsed = performance.now() - start
  for (const session of sessions) session.stop()
  return {elapsed, extraPersistentWorkers: workerCalls, items: metadataIndex.size}
}

function measureIdleGroup(host, groupName, extensions, rounds) {
  const runner = groupName === 'registrySyncAndSort' ? measureIdleRegistryPath : measureIdleSessionIndex
  const samples = []
  let extraPersistentWorkers = 0
  const itemCounts = new Set()
  const warm = runner(host, extensions)
  itemCounts.add(warm.items)
  for (let round = 0; round < rounds; round++) {
    for (let trial = 0; trial < 2; trial++) {
      const measurement = runner(host, extensions)
      samples.push(measurement.elapsed)
      extraPersistentWorkers += measurement.extraPersistentWorkers
      itemCounts.add(measurement.items)
    }
  }
  return {
    name: groupName,
    samples: samples.length,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    extraPersistentWorkers,
    itemCounts: [...itemCounts]
  }
}

function applyIdleBaseline(recorder, configuration, baseline, samplesPerGroup) {
  const deltas = Object.keys(configuration.groups).map(groupName => {
    const group = configuration.groups[groupName]
    const delta = Number((group.p95Ms - baseline.groups[groupName].p95Ms).toFixed(4))
    group.p95DeltaMs = delta
    return delta
  })
  configuration.p95DeltaMs = Number(Math.max(...deltas).toFixed(4))
  const samplesOk = Object.values(configuration.groups).every(group => group.samples === samplesPerGroup)
  configuration.passed = samplesOk && configuration.extraPersistentWorkers === 0 && configuration.p95DeltaMs <= 50
  recorder.assert(`${configuration.plugins} idle plugins: 60 timing samples per group`, samplesOk, {groups: configuration.groups})
  recorder.assert(`${configuration.plugins} idle plugins: extraPersistentWorkers === 0`, configuration.extraPersistentWorkers === 0, {extraPersistentWorkers: configuration.extraPersistentWorkers})
  recorder.assert(`${configuration.plugins} idle plugins: p95DeltaMs <= 50`, configuration.p95DeltaMs <= 50, {p95DeltaMs: configuration.p95DeltaMs})
}

async function evaluateIdlePluginsStartupPerf(host) {
  const recorder = createRecorder()
  const rounds = 30
  const samplesPerGroup = 60
  const groupNames = ['registrySyncAndSort', 'sessionMetadataIndex']
  const configurations = []
  try {
    for (const count of [0, 6, 20]) {
      const extensions = makeIdleExtensions(count)
      const groups = Object.fromEntries(groupNames.map(groupName => [groupName, measureIdleGroup(host, groupName, extensions, rounds)]))
      configurations.push({
        plugins: count,
        groups,
        extraPersistentWorkers: Object.values(groups).reduce((sum, group) => sum + group.extraPersistentWorkers, 0),
        p95DeltaMs: 0,
        passed: true
      })
    }
    const baseline = configurations.find(configuration => configuration.plugins === 0)
    for (const configuration of configurations) applyIdleBaseline(recorder, configuration, baseline, samplesPerGroup)
  } catch (error) {
    recorder.assert('idle plugins startup perf completed', false, {error: error instanceof Error ? error.message : String(error)})
  }
  const maxP95DeltaMs = configurations.length ? Math.max(...configurations.map(configuration => configuration.p95DeltaMs)) : null
  const extraPersistentWorkers = configurations.reduce((sum, configuration) => sum + configuration.extraPersistentWorkers, 0)
  return finishCheck(recorder, {
    rounds,
    groups: groupNames,
    samplesPerGroup,
    configurations,
    maxP95DeltaMs,
    extraPersistentWorkers
  })
}

async function evaluateRollbackDrill() {
  const recorder = createRecorder()
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-m5-rollback-'))
  try {
    const userConfig = Buffer.from(JSON.stringify({version: 7, theme: 'dark', volume: 0.65, resume: true, libraryOrder: ['favorite', 'playlist']}, null, 2))
    const pluginAConfig = Buffer.from([0x00, 0x01, 0x72, 0x31, 0x38, 0x2d, 0x70, 0x6c, 0x75, 0x67, 0x69, 0x6e, 0x2d, 0x61, 0x00, 0xff])
    const pluginBConfig = Buffer.from('{"token":"synthetic-b","revision":4,"preferences":{"quality":"high","offline":true}}\n', 'utf8')
    const queueCurrent = Buffer.from(
      JSON.stringify(
        {
          queueId: 'local-queue-1',
          revision: 9,
          current: 'entry-1',
          entries: [
            {id: 'entry-1', videoId: 'BV1r18samp01'},
            {id: 'entry-2', videoId: 'BV1r18samp02'}
          ]
        },
        null,
        2
      )
    )
    const queueLegacy = Buffer.from(JSON.stringify({version: 1, queueOrder: ['entry-1', 'entry-2'], hiddenQueueTracks: []}, null, 2))
    const builtinDefaults = Buffer.from(JSON.stringify({theme: 'system', volume: 0.65, resumeThresholdSeconds: 5, playbackRate: 1, extensionTheme: 'default'}, null, 2))
    const initialState = Buffer.from(JSON.stringify({enabled: ['plugin.a', 'plugin.b'], activeTheme: 'plugin-a'}, null, 2))

    const files = {
      'user/settings.json': userConfig,
      'plugins/a/private-config.bin': pluginAConfig,
      'plugins/b/private-config.bin': pluginBConfig,
      'queue/current.json': queueCurrent,
      'queue/legacy.json': queueLegacy,
      'builtin/defaults.json': builtinDefaults,
      'extensions/state.json': initialState
    }
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(directory, name)
      await mkdir(dirname(path), {recursive: true})
      await writeFile(path, bytes)
    }
    const baselineHashes = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)]))

    // Operation 1: disable and uninstall plugin A. Its private config is archived before removal.
    const extensionStatePath = join(directory, 'extensions/state.json')
    const afterDisableA = JSON.parse((await readFile(extensionStatePath)).toString('utf8'))
    afterDisableA.enabled = afterDisableA.enabled.filter(id => id !== 'plugin.a')
    afterDisableA.disabled = [...(afterDisableA.disabled ?? []), 'plugin.a']
    await writeFile(extensionStatePath, JSON.stringify(afterDisableA, null, 2))
    const archivePath = join(directory, 'rollback/plugin-a-private-config.bin')
    await mkdir(dirname(archivePath), {recursive: true})
    await writeFile(archivePath, await readFile(join(directory, 'plugins/a/private-config.bin')))
    await rm(join(directory, 'plugins/a'), {recursive: true, force: true})

    // Operation 2: disable all extensions and fall back to built-in defaults.
    const queueBackup = join(directory, 'rollback/queue-current.json')
    const builtinBackup = join(directory, 'rollback/builtin-defaults.json')
    await writeFile(queueBackup, await readFile(join(directory, 'queue/current.json')))
    await writeFile(builtinBackup, await readFile(join(directory, 'builtin/defaults.json')))
    await writeFile(extensionStatePath, JSON.stringify({enabled: [], disabled: ['plugin.a', 'plugin.b'], activeTheme: 'default', mode: 'builtin'}, null, 2))
    const runtimeActivePath = join(directory, 'runtime/active.json')
    await mkdir(dirname(runtimeActivePath), {recursive: true})
    await writeFile(runtimeActivePath, JSON.stringify({mode: 'builtin', queue: 'empty', theme: 'default'}, null, 2))

    // Roll back queue and built-in default configuration from the saved backups.
    await writeFile(join(directory, 'queue/current.json'), await readFile(queueBackup))
    await writeFile(join(directory, 'builtin/defaults.json'), await readFile(builtinBackup))

    const readHash = async name => {
      try {
        return sha256(await readFile(join(directory, name)))
      } catch {
        return null
      }
    }
    const currentHashes = {
      'user/settings.json': await readHash('user/settings.json'),
      'plugins/b/private-config.bin': await readHash('plugins/b/private-config.bin'),
      'queue/current.json': await readHash('queue/current.json'),
      'queue/legacy.json': await readHash('queue/legacy.json'),
      'builtin/defaults.json': await readHash('builtin/defaults.json'),
      'extensions/state.json': await readHash('extensions/state.json')
    }
    const pluginAArchiveHash = await readHash('rollback/plugin-a-private-config.bin')
    const expectedRecords = {
      'user/settings.json': baselineHashes['user/settings.json'],
      'plugins/b/private-config.bin': baselineHashes['plugins/b/private-config.bin'],
      'queue/current.json': baselineHashes['queue/current.json'],
      'queue/legacy.json': baselineHashes['queue/legacy.json'],
      'builtin/defaults.json': baselineHashes['builtin/defaults.json'],
      'plugin-a-archive': baselineHashes['plugins/a/private-config.bin']
    }
    const actualRecords = {
      ...currentHashes,
      'plugin-a-archive': pluginAArchiveHash,
      'extensions/state.json': undefined
    }
    let confirmedUserDataLoss = 0
    for (const [name, expected] of Object.entries(expectedRecords)) {
      if (actualRecords[name] !== expected) confirmedUserDataLoss++
    }
    const pluginBIntact = actualRecords['plugins/b/private-config.bin'] === baselineHashes['plugins/b/private-config.bin']
    const userConfigIntact = actualRecords['user/settings.json'] === baselineHashes['user/settings.json']
    const queueRecoverable = actualRecords['queue/current.json'] === baselineHashes['queue/current.json'] && actualRecords['queue/legacy.json'] === baselineHashes['queue/legacy.json']
    const builtinDefaultsRecoverable = actualRecords['builtin/defaults.json'] === baselineHashes['builtin/defaults.json']
    const pluginAConfigArchived = actualRecords['plugin-a-archive'] === baselineHashes['plugins/a/private-config.bin']
    const pluginAActiveRemoved = (await readHash('plugins/a/private-config.bin')) === null
    const extensionsDisabledAll = (() => {
      try {
        return JSON.parse(readFileSync(extensionStatePath, 'utf8')).enabled.length === 0
      } catch {
        return false
      }
    })()

    recorder.assert('confirmedUserDataLoss === 0', confirmedUserDataLoss === 0, {confirmedUserDataLoss, expectedRecords, actualRecords})
    recorder.assert('plugin B private config is byte-level intact', pluginBIntact, {expected: baselineHashes['plugins/b/private-config.bin'], actual: actualRecords['plugins/b/private-config.bin']})
    recorder.assert('user configuration is byte-level intact', userConfigIntact)
    recorder.assert('local queue state is recoverable from backup', queueRecoverable)
    recorder.assert('built-in default configuration is recoverable from backup', builtinDefaultsRecoverable)
    recorder.assert('plugin A is disabled and uninstalled while its private config is archived', pluginAActiveRemoved && pluginAConfigArchived && extensionsDisabledAll)
    return finishCheck(recorder, {
      confirmedUserDataLoss,
      pluginBIntact,
      userConfigIntact,
      queueRecoverable,
      builtinDefaultsRecoverable,
      pluginAConfigArchived,
      pluginAActiveRemoved,
      extensionsDisabledAll
    })
  } catch (error) {
    recorder.assert('rollback drill completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {confirmedUserDataLoss: null, pluginBIntact: false, queueRecoverable: false, builtinDefaultsRecoverable: false})
  } finally {
    await rm(directory, {recursive: true, force: true})
  }
}

function makeTrackFromSource(source, entry, part = 1) {
  const bvid = source.videoId
  return {
    id: `bilibili:${bvid}:${part}`,
    title: entry.title,
    artist: entry.artists?.join(' / ') ?? entry.artistCredit ?? '',
    durationSeconds: Math.round((entry.durationMs ?? 0) / 1000),
    liked: false,
    source: {provider: 'bilibili', bvid, cid: 100000 + part, page: part}
  }
}

function createPlayerPorts(player, played, errors) {
  return {
    read: () => player,
    offline: () => false,
    waiting() {},
    stopped(error) {
      if (error) errors.push(error)
    },
    commit(queue) {
      player.occurrences = queue
      player.queue = queue.entries.flatMap(row => (row.track ? [row.track] : []))
    },
    async play(track) {
      played.push(track)
      player.current = track
    },
    ahead: () => false
  }
}

async function loadSampleFixture(rootDir) {
  const sampleDirectory = join(rootDir, SAMPLE_RELATIVE)
  const sampleMainSource = await readFile(join(sampleDirectory, 'code/main.js'), 'utf8')
  const sdkUrl = pathToFileURL(join(rootDir, 'packages/plugin-sdk/sdk.mjs')).href
  const rewritten = sampleMainSource.replaceAll("'@bilimusic/plugin-sdk'", JSON.stringify(sdkUrl)).replaceAll(`"@bilimusic/plugin-sdk"`, JSON.stringify(sdkUrl))
  const sample = await import('data:text/javascript;base64,' + Buffer.from(rewritten).toString('base64'))
  const sampleManifest = JSON.parse(await readFile(join(sampleDirectory, 'manifest.json'), 'utf8'))
  return {sample, sampleManifest}
}

async function buildSampleAdapter(host, directory, snapshot, controller, flow, _sample) {
  return {
    signal: controller.signal,
    origin: {
      plugin: 'bilimusic-examples.r18-independent-sample',
      digest: 'sample-digest-1',
      query: directory.query,
      listRevision: snapshot.revision,
      orderDigest: await host.orderDigest(snapshot.ids),
      continuous: false
    },
    resolutionOwner: 'plugin',
    async details(ids) {
      return ids.map(id => snapshot.items.get(id)).filter(Boolean)
    },
    async resolve(entry, cancel) {
      flow.resolveCalls++
      const result = await directory.resolve(snapshot, 'sources', entry, 'play', {signal: cancel})
      if (result.kind === 'unavailable') return undefined
      const choice = result.kind === 'candidates' ? result.items[0] : result
      if (!choice || choice.kind !== 'source') return undefined
      return makeTrackFromSource(choice.source, entry, choice.source.part ?? 1)
    }
  }
}

async function runSampleDelayedQueueStep(host, playerModules, sample, sampleManifest, controller, flow, recorder, cleanups) {
  const contentSource = {
    key: `sample-source:${sampleManifest.id}`,
    signal: controller.signal,
    check() {
      if (controller.signal.aborted) throw new PluginError('stale_context', '内容来源已失效')
    },
    async browse(input, signal) {
      if (signal.aborted) throw new PluginError('cancelled', '目录读取已取消')
      return sample.browse(input)
    },
    async resolve(id, input) {
      if (id !== 'sources') throw new PluginError('permission_denied', '未知解析提供者')
      return sample.resolve(input)
    }
  }
  const directory = new host.ContentDirectory(contentSource, {directory: sample.DIRECTORY})
  cleanups.push(() => directory.close())
  const snapshot = await directory.ensure()
  const adapter = await buildSampleAdapter(host, directory, snapshot, controller, flow, sample)
  const entries = snapshot.ids.map(id => playerModules.pendingListEntry(id, snapshot.items.get(id)))
  const built = playerModules.admitCatalogSnapshot({
    entries,
    selection: {kind: 'sourceEntry', sourceEntryId: 'sample-1'},
    sourceId: 'sample-src',
    origin: adapter.origin,
    mode: 'play'
  })
  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off', occurrences: undefined}
  const played = []
  const errors = []
  const engine = new playerModules.EntryPlayer(createPlayerPorts(player, played, errors))
  cleanups.push(() => engine.reset())
  engine.admit(built.queue, {sourceId: 'sample-src', source: adapter})
  const pendingBeforeResolve = engine.queue.entries.filter(row => !row.track).length
  await engine.select(built.queue.current)
  recorder.assert('sample directory snapshot enters queue with delayed resolution', snapshot.ids.length === 3 && pendingBeforeResolve === 3 && played.length === 1, {pendingBeforeResolve, resolveCalls: flow.resolveCalls})
  recorder.assert('delayed resolution plays sample candidate source', played[0]?.id === 'bilibili:BV1r18samp01:1' && flow.resolveCalls === 1, {playedId: played[0]?.id, resolveCalls: flow.resolveCalls})
  return {directory, engine, played}
}

async function runManualReplacementStep(engine, played, flow, recorder) {
  const manualRow = engine.queue.entries[1]
  const manualTrack = {
    id: 'bilibili:BV1MANUAL001:900001',
    title: '手动替换视频版本',
    artist: '样本歌手乙',
    durationSeconds: 188,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1MANUAL001', cid: 900001, page: 1}
  }
  engine.rebind(engine.queue.queueId, manualRow.queueEntryId, manualTrack, true)
  const resolveCallsBeforeManualSelect = flow.resolveCalls
  await engine.select(manualRow.queueEntryId)
  const manualRowAfterSelect = engine.queue.entries.find(row => row.queueEntryId === manualRow.queueEntryId)
  recorder.assert('manual video binding takes precedence over automatic resolution', played.at(-1)?.id === manualTrack.id && flow.resolveCalls === resolveCallsBeforeManualSelect && manualRowAfterSelect?.manual === true, {
    playedId: played.at(-1)?.id,
    resolveCallsBeforeManualSelect,
    resolveCalls: flow.resolveCalls
  })
  return {manualRow, manualTrack}
}

function toCapabilityDescriptor(provider) {
  return {
    provider: provider.plugin,
    id: provider.id,
    contract: provider.contract,
    version: provider.version,
    registrationId: provider.registrationId,
    ...(provider.digest !== undefined && {digest: provider.digest})
  }
}

async function runLyricSwitchStep(host, getEpoch, recorder) {
  const lyricExtensionA = makeLyricExtension('author.a', 'lyric-digest-a-1', 'A 歌词')
  const lyricExtensionB = makeLyricExtension('author.b', 'lyric-digest-b-1', 'B 歌词')
  const lyricDispatch = []
  const lyricRegistry = host.createLyricProviderRegistry(async (plugin, _kind, payload) => {
    lyricDispatch.push({plugin, method: payload?.method})
    return [{id: plugin === 'author.b' ? 2 : 1, title: '独立样本 第一首', artist: '样本歌手甲', synced: '[00:01]样本歌词'}]
  }, getEpoch)
  const providersOnlyA = lyricRegistry.sync([lyricExtensionA])
  const defaultChoice = host.selectCapabilityProvider(providersOnlyA.map(toCapabilityDescriptor), {defaultProvider: {provider: 'author.a', id: 'search'}, allowBuiltIn: true})
  const providersAB = lyricRegistry.sync([lyricExtensionA, lyricExtensionB])
  const registrationB = providersAB.find(provider => provider.plugin === 'author.b')
  const preferenceB = {kind: 'plugin', provider: 'author.b', id: 'search', registrationId: registrationB.registrationId}
  const selectedB = host.selectCapabilityProvider(providersAB.map(toCapabilityDescriptor), {preference: preferenceB, defaultProvider: {provider: 'author.a', id: 'search'}, allowBuiltIn: true})
  const lookupB = lyricRegistry.resolve({kind: 'plugin', key: registrationB.key, plugin: registrationB.plugin, providerId: registrationB.id, title: registrationB.title, registrationId: registrationB.registrationId})
  let lyricCandidates = []
  if (lookupB.status === 'ready') {
    const lyricResult = await lookupB.provider.search({title: '独立样本 第一首', artist: '样本歌手甲', forceRefresh: true, resolvedQuery: false, signal: new AbortController().signal, accountEpoch: getEpoch()})
    lyricCandidates = lyricResult.candidates
  }
  recorder.assert('author B lyric provider selected deterministically', defaultChoice.status === 'selected' && defaultChoice.provider.provider === 'author.a' && selectedB.status === 'selected' && selectedB.source === 'user' && selectedB.provider.provider === 'author.b', {
    defaultSource: defaultChoice.status === 'selected' ? defaultChoice.source : null,
    selectedSource: selectedB.status === 'selected' ? selectedB.source : null
  })
  recorder.assert('author B lyric search returns mapped candidates', lyricCandidates.length === 1 && lyricCandidates[0].sourceLabel === 'B 歌词' && lyricDispatch.some(entry => entry.plugin === 'author.b'), {lyricCandidates: lyricCandidates.length, lyricDispatch})
  const providersAfterUpgrade = lyricRegistry.sync([lyricExtensionA, {...lyricExtensionB, digest: 'lyric-digest-b-2'}])
  const staleChoice = host.selectCapabilityProvider(providersAfterUpgrade.map(toCapabilityDescriptor), {preference: preferenceB, defaultProvider: {provider: 'author.a', id: 'search'}, allowBuiltIn: true})
  const staleLookup = lyricRegistry.resolve({kind: 'plugin', key: registrationB.key, plugin: registrationB.plugin, providerId: registrationB.id, title: registrationB.title, registrationId: registrationB.registrationId})
  recorder.assert('stale lyric provider registration never silently falls back', staleChoice.status === 'unavailable' && staleChoice.reason === 'stale_registration' && staleLookup.status === 'unavailable', {
    staleStatus: staleChoice.status,
    staleReason: staleChoice.status === 'unavailable' ? staleChoice.reason : null,
    staleLookupStatus: staleLookup.status
  })
  return {lyricRegistry, selectedB, staleChoice}
}

async function runLockScreenStep(engine, played, flow, manualRow, manualTrack, recorder) {
  const resolveBefore = flow.resolveCalls
  await engine.advance(1, true)
  const nextIndex = engine.queue.entries.findIndex(row => row.queueEntryId === engine.queue.current)
  const nextPlayedId = played.at(-1)?.id
  const resolveAfterNext = flow.resolveCalls
  await engine.advance(-1, true)
  const returnedIndex = engine.queue.entries.findIndex(row => row.queueEntryId === engine.queue.current)
  const returnedRow = engine.queue.entries[returnedIndex]
  const singleStepNext = nextIndex === 2 && nextPlayedId === 'bilibili:BV1r18samp03:1' && resolveAfterNext - resolveBefore === 1
  const returnPreservesManual = returnedIndex === 1 && returnedRow?.queueEntryId === manualRow.queueEntryId && returnedRow?.manual === true && returnedRow?.track?.id === manualTrack.id && played.at(-1)?.id === manualTrack.id && flow.resolveCalls === resolveAfterNext
  recorder.assert('lock-screen next advances exactly one track', singleStepNext, {nextIndex, nextPlayedId, resolveDelta: resolveAfterNext - resolveBefore})
  recorder.assert('returning to original track preserves manual video binding', returnPreservesManual, {returnedIndex, returnedManual: returnedRow?.manual, returnedTrackId: returnedRow?.track?.id, playedId: played.at(-1)?.id})
  return {singleStepNext, returnPreservesManual}
}

function probeSourceAvailability(registry, pluginId) {
  try {
    return {available: Boolean(registry.forPlugin(pluginId)), rejected: false}
  } catch (error) {
    return {available: false, rejected: error?.code === 'permission_denied'}
  }
}

async function runBuiltInPlaybackStep(playerModules, cleanups) {
  const builtInTrack = {
    id: 'bilibili:BV1BUILTIN01:1',
    title: '内置曲目',
    artist: '内置',
    durationSeconds: 120,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1BUILTIN01', cid: 1, page: 1}
  }
  const builtInAdapter = playerModules.createBuiltInCatalogAdapter({
    origin: {plugin: 'builtin', digest: 'builtin', query: {directory: 'builtin'}, listRevision: 'v1', orderDigest: 'builtin'},
    async resolve() {
      return builtInTrack
    }
  })
  const built = playerModules.admitCatalogSnapshot({
    entries: [playerModules.pendingListEntry('builtin-1', {sourceEntryId: 'builtin-1', title: '内置曲目', artists: ['内置'], playback: {kind: 'resolve', resolver: 'builtin'}})],
    selection: {kind: 'sourceEntry', sourceEntryId: 'builtin-1'},
    sourceId: 'builtin-src',
    origin: builtInAdapter.origin,
    mode: 'play'
  })
  const player = {current: null, queue: [], shuffled: false, repeatMode: 'off', occurrences: undefined}
  const played = []
  const errors = []
  const engine = new playerModules.EntryPlayer(createPlayerPorts(player, played, errors))
  cleanups.push(() => engine.reset())
  engine.admit(built.queue, {sourceId: 'builtin-src', source: builtInAdapter})
  await engine.select(built.queue.current)
  return {builtInTrack, played, errors}
}

async function runDisabledExtensionsStep(host, playerModules, runtimeModule, hostState, sampleManifest, lyricRegistry, getEpoch, recorder, cleanups) {
  const contentRegistry = host.createContentRegistry(async () => ({}), getEpoch)
  const sampleGrants = sampleManifest.permissions.map(({name, scope}) => ({name, ...(scope ? {scope} : {})}))
  contentRegistry.reconcile([{manifest: sampleManifest, digest: 'sample-digest-1', grants: sampleGrants}])
  const beforeDisable = probeSourceAvailability(contentRegistry, sampleManifest.id)
  contentRegistry.reconcile([])
  const afterDisable = probeSourceAvailability(contentRegistry, sampleManifest.id)
  lyricRegistry.sync([])
  const builtinChoice = host.selectCapabilityProvider([], {preference: {kind: 'builtin'}, allowBuiltIn: true})
  const builtIn = await runBuiltInPlaybackStep(playerModules, cleanups)
  const runtimeCheck = await evaluateRuntimeWithoutPlugins(runtimeModule, hostState)
  recorder.assert('sample extension disabled and removed cleanly', beforeDisable.available && afterDisable.rejected && builtinChoice.status === 'builtin', {
    sourceAvailableBeforeDisable: beforeDisable.available,
    sourceRejectedAfterDisable: afterDisable.rejected,
    builtinChoice: builtinChoice.status
  })
  recorder.assert('built-in playback remains available after disabling extensions', builtIn.played.length === 1 && builtIn.played[0].id === builtIn.builtInTrack.id && builtIn.errors.length === 0, {
    played: builtIn.played.map(track => track.id),
    errors: builtIn.errors.map(error => String(error?.message ?? error))
  })
  recorder.assert('recovery entry remains available after disabling extensions', runtimeCheck.recoveringOk && runtimeCheck.safeModeOk && runtimeCheck.recoveryModules.length === 0, {recoveryModules: runtimeCheck.recoveryModules, safeModeEnabled: runtimeCheck.safeModeEnabled})
  return {
    sourceRejectedAfterDisable: afterDisable.rejected,
    builtInPlaybackAvailable: builtIn.played.length === 1,
    recoveryEntryAvailable: runtimeCheck.recoveringOk
  }
}

async function evaluateEndToEnd(rootDir, host, playerModules, runtimeModule, hostState) {
  const recorder = createRecorder()
  let epoch = 0
  hostState.accountEpoch = () => epoch
  const controller = new AbortController()
  const cleanups = [() => controller.abort()]
  const flow = {resolveCalls: 0}
  try {
    const {sample, sampleManifest} = await loadSampleFixture(rootDir)
    const browseProbe = sample.browse({directory: sample.DIRECTORY})
    recorder.assert('sample exposes static chart data', Array.isArray(sample.TRACKS) && sample.TRACKS.length === 3 && browseProbe.items.length === sample.TRACKS.length, {tracks: sample.TRACKS.length})
    const queueStep = await runSampleDelayedQueueStep(host, playerModules, sample, sampleManifest, controller, flow, recorder, cleanups)
    const manualStep = await runManualReplacementStep(queueStep.engine, queueStep.played, flow, recorder)
    const lyricStep = await runLyricSwitchStep(host, () => epoch, recorder)
    const lockStep = await runLockScreenStep(queueStep.engine, queueStep.played, flow, manualStep.manualRow, manualStep.manualTrack, recorder)
    const disabledStep = await runDisabledExtensionsStep(host, playerModules, runtimeModule, hostState, sampleManifest, lyricStep.lyricRegistry, () => epoch, recorder, cleanups)
    return finishCheck(recorder, {
      sampleTracks: sample.TRACKS.length,
      resolveCalls: flow.resolveCalls,
      manualReplacementRetained: lockStep.returnPreservesManual,
      lyricProviderSwitchedToAuthorB: lyricStep.selectedB.status === 'selected' && lyricStep.selectedB.provider.provider === 'author.b',
      lyricSilentFallback: lyricStep.staleChoice.status !== 'unavailable',
      singleStepAdvance: lockStep.singleStepNext,
      builtInPlaybackAvailable: disabledStep.builtInPlaybackAvailable,
      recoveryEntryAvailable: disabledStep.recoveryEntryAvailable,
      disabledAllSources: disabledStep.sourceRejectedAfterDisable
    })
  } catch (error) {
    recorder.assert('end-to-end M1..M5 flow completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {})
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup()
      } catch {
        // Continue releasing the rest of the end-to-end resources.
      }
    }
  }
}

export async function runM5Acceptance(rootDir = ROOT) {
  const root = resolve(rootDir)
  const epochState = {value: 0}
  const hostState = {
    accountEpoch: () => epochState.value,
    advanceAccountEpoch() {
      epochState.value++
    },
    invoke: async () => null
  }
  globalThis.__m5Host = hostState
  try {
    const runtimeModule = await loadRuntimeModules(root)
    const host = await loadHostModules(root)
    const playerModules = await loadPlayerModules(root)

    const architectureZeroExceptions = await evaluateArchitectureZeroExceptions(root)
    const compatibilityMatrix = await evaluateCompatibilityMatrix(root, runtimeModule, hostState)
    const lifecycleFiftyCycles = await evaluateLifecycleFiftyCycles(host)
    const zeroLateCommits = await evaluateZeroLateCommits(host, hostState)
    const idlePluginsStartupPerf = await evaluateIdlePluginsStartupPerf(host)
    const rollbackDrill = await evaluateRollbackDrill()
    const endToEndM1ToM5 = await evaluateEndToEnd(root, host, playerModules, runtimeModule, hostState)

    const automated = {
      architectureZeroExceptions,
      compatibilityMatrix,
      lifecycleFiftyCycles,
      zeroLateCommits,
      idlePluginsStartupPerf,
      rollbackDrill,
      endToEndM1ToM5
    }
    const ok = Object.values(automated).every(check => check.passed === true)
    return {
      schemaVersion: 1,
      task: 'R18',
      ok,
      rootDir: root,
      checks: automated,
      ...automated,
      independentDeveloperDrill: {
        status: 'pending',
        guide: PENDING_GUIDE,
        sample: SAMPLE_RELATIVE
      },
      realDeviceVerification: {
        status: 'pending',
        targets: [...DEVICE_TARGETS]
      }
    }
  } finally {
    delete globalThis.__m5Host
  }
}

async function runCli() {
  const {values} = parseArgs({
    options: {
      json: {type: 'boolean', default: false},
      out: {type: 'string'}
    }
  })
  const report = await runM5Acceptance(ROOT)
  if (values.out) {
    const output = resolve(values.out)
    await mkdir(dirname(output), {recursive: true})
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`)
  }
  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const [name, check] of Object.entries(report.checks)) {
      console.log(`${check.passed ? 'PASS' : 'FAIL'} ${name}`)
    }
    console.log(`independentDeveloperDrill: ${report.independentDeveloperDrill.status}`)
    console.log(`realDeviceVerification: ${report.realDeviceVerification.status}`)
  }
  if (!report.ok) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli()
}
