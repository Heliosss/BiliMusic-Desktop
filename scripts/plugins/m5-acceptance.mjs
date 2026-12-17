import {spawnSync} from 'node:child_process'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, relative, resolve} from 'node:path'
import {performance} from 'node:perf_hooks'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {Window as RemoteDomWindow} from '@remote-dom/polyfill'
import {build} from 'esbuild'
import ts from 'typescript'
import {HOST_API_VERSION, HOST_CONTRACTS, PROTOCOL_VERSIONS, STANDARD_COMPONENTS, STANDARD_UI_FEATURES, PluginError, permissionsForCall, validateManifest, validateProtocolPayload, validateRequest} from '@bilimusic/plugin-sdk/contract'
import {createSdk, decodeSdkValue} from '../../packages/plugin-sdk/sdk.mjs'
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
import {validateArchitectureExceptions, verifyArchitectureGuards} from '../architecture-guards.mjs'
import {rustTestArgs, rustTestEnv} from '../rust-test.mjs'
import {buildCatalog} from './catalog.mjs'
import {collectCompatMatrix, compareCompatLock, validateCompatMatrix, verifyCatalogAndInstallerMatrix} from './m5-compat-matrix.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SAMPLE_RELATIVE = 'packages/plugin-tools/examples/r18-independent-sample'
const PENDING_GUIDE = 'docs/M5_ACCEPTANCE.md'
const DEVICE_TARGETS = ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Car/LargeScreen', 'HarmonyOS']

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

function allOf(...conditions) {
  return conditions.every(Boolean)
}

function anyOf(...conditions) {
  return conditions.some(Boolean)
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

function createAcceptanceEnvironment() {
  const listeners = new Map()
  const storage = new Map()
  const sessionStorage = new Map()
  const audio = []
  const audioPlayLog = []
  const addListener = (type, callback) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(callback)
  }
  const removeListener = (type, callback) => {
    listeners.get(type)?.delete(callback)
  }
  const localStorage = {
    get length() {
      return storage.size
    },
    key: index => [...storage.keys()][index] ?? null,
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
    clear: () => storage.clear()
  }
  const remoteWindow = new RemoteDomWindow()
  const document = remoteWindow.document
  document.hidden = false
  document.visibilityState = 'visible'
  document.activeElement = null
  if (document.documentElement && !document.documentElement.dataset) document.documentElement.dataset = {}
  const windowObject = {
    addEventListener: addListener,
    removeEventListener: removeListener,
    dispatchEvent(event) {
      for (const callback of [...(listeners.get(event?.type) ?? [])]) callback(event)
      return true
    },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout,
    clearTimeout,
    location: {search: ''},
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    localStorage
  }
  windowObject.document = document
  class FakeAudio {
    src = ''
    currentTime = 0
    volume = 1
    muted = false
    duration = 120
    playbackRate = 1
    paused = true
    ended = false
    seeking = false
    readyState = 3
    error = null
    plays = 0
    preload = 'metadata'
    handlers = new Map()
    callbacks = {}
    constructor() {
      audio.push(this)
    }
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, new Set())
      this.handlers.get(name).add(callback)
      this.callbacks[name] = () => {
        for (const handler of [...(this.handlers.get(name) ?? [])]) handler()
      }
    }
    removeEventListener(name, callback) {
      this.handlers.get(name)?.delete(callback)
    }
    pause() {
      if (this.paused) return
      this.paused = true
      this.callbacks.pause?.()
    }
    load() {}
    removeAttribute(name) {
      if (name === 'src') this.src = ''
    }
    async play() {
      this.paused = false
      this.plays++
      audioPlayLog.push({src: this.src, at: audioPlayLog.length + 1})
      this.callbacks.playing?.()
    }
  }
  const HTMLElement = remoteWindow.HTMLElement
  return {
    window: windowObject,
    document,
    localStorage,
    sessionStorage,
    audio,
    audioPlayLog,
    FakeAudio,
    HTMLElement,
    customElements: remoteWindow.customElements,
    addListener,
    removeListener
  }
}

function installAcceptanceEnvironment(hostState) {
  const keys = ['window', 'document', 'localStorage', 'sessionStorage', 'Audio', 'HTMLElement', 'requestAnimationFrame', 'customElements']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const environment = createAcceptanceEnvironment()
  globalThis.window = environment.window
  globalThis.document = environment.document
  globalThis.customElements = environment.customElements
  globalThis.localStorage = environment.localStorage
  globalThis.sessionStorage = {
    getItem: key => environment.sessionStorage.get(key) ?? null,
    setItem: (key, value) => environment.sessionStorage.set(key, String(value)),
    removeItem: key => environment.sessionStorage.delete(key)
  }
  globalThis.Audio = environment.FakeAudio
  globalThis.HTMLElement = environment.HTMLElement
  globalThis.requestAnimationFrame = callback => {
    callback?.(0)
    return 0
  }
  hostState.audio = environment.audio
  hostState.audioPlayLog = environment.audioPlayLog
  return {
    environment,
    restore() {
      for (const key of keys) {
        const descriptor = previous.get(key)
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  }
}

const acceptanceStubs = {
  '@tauri-apps/api/core': `
    export const isTauri = () => false
    export const invoke = (...args) => {
      const host = globalThis.__m5Host
      return Promise.resolve(host?.invoke ? host.invoke(...args) : null)
    }
    export const addPluginListener = async () => ({unregister: async () => {}})
    export class Channel { onmessage = null }
  `,
  '@tauri-apps/api/event': 'export const listen = async () => () => {}; export const emit = async () => {}',
  '@tauri-apps/plugin-dialog': 'export const ask = async () => false; export const open = async () => null; export const save = async () => null',
  '../../services/accountScope': 'export const accountEpoch = () => globalThis.__m5Host?.accountEpoch?.() ?? 0; export function advanceAccountEpoch() { globalThis.__m5Host?.advanceAccountEpoch?.() }',
  '../../services/platform':
    'export const isLargeScreen = false; export const isMobile = false; export const isIOS = false; export const isAndroid = false; export const isOHOS = false; export const externalDesktopPlugins = false; export const supportsSafeAreaTweak = false; export const needsDecodedFrameBeforeVideoSeek = false',
  '../../services/desktopApi': `
    export const inDesktopShell = true
    export const FAVORITES_PLAYLIST_ID = 'system:favorites'
    export const listPlaylists = async () => []
    export const commandErrorMessage = error => String(error?.message || error)
    export const searchLyrics = async () => ({candidates: []})
    export const searchMetadataCatalog = async () => null
    export const loadRecognitionUploaderAffinities = async () => globalThis.__m5Host?.uploaderAffinities ?? new Map()
    export const getVideoParts = bvid => {
      const host = globalThis.__m5Host
      return Promise.resolve(host?.getVideoParts ? host.getVideoParts(bvid) : null)
    }
    export const toTrackInput = track => track
    export const fromStoredTrack = track => track
    export const lyricMatchVersion = async () => 'first'
    export const configureLoudnessMode = async () => ({gainDb: 0})
    export const getTrackPlaybackPlan = async track => ({
      url: globalThis.__m5Host?.playbackUrl?.(track.id) ?? 'm5-audio://' + encodeURIComponent(track.id),
      loudnessGainDb: 0,
      source: 'online',
      requestedQuality: 0,
      actualQuality: 0,
      codec: 'aac'
    })
    export const getTrackPlaybackUrl = async track => globalThis.__m5Host?.playbackUrl?.(track.id) ?? 'm5-audio://' + encodeURIComponent(track.id)
    export const recordPlayedTrack = async track => (globalThis.__m5Host?.recordPlayedTrack ? globalThis.__m5Host.recordPlayedTrack(track) : track)
    export const getVideoSource = async () => ({videoUrl: '', mimeType: '', codecs: '', bandwidth: 0})
    export const getPlaybackSource = async () => ({qualityId: 0, audioUrl: '', backupUrls: [], mimeType: '', codecs: '', bandwidth: 0})
    export const searchBilibili = async () => ({items: [], pageSize: 20, total: 0})
  `,
  './host': 'export const dispatchProviderExtension = async () => []; export const useDesktopExtensions = {getState: () => ({extensions: []}), subscribe: () => () => {}}; export const contentProviders = {}',
  './library': 'export const libraryHandlers = {}; export const playlistInfo = null; export const pluginPlaylistTracks = null',
  '../library/demoTracks': 'export const demoTracks = []',
  '../../services/mediaSources': 'export const getSeason = () => null; export const seasonTracks = () => []; export const videoDetailFromTrack = () => ({parts: []}); export const favoriteVideoTrack = () => null; export const seasonCollection = () => null',
  '../../services/playlistImport': 'export const findImportCandidates = async () => []; export const searchReplacementVideos = async () => ({items: [], pageSize: 20, total: 0})',
  '../../services/playbackChapters': 'export const listOfficialChapters = async () => []; export const readSavedChapters = async () => ({revision: "", chapters: []}); export const writeSavedChapters = async () => {}',
  '../../services/videoPages': 'export const getVideoPages = async () => []'
}

let hostBundleCounter = 0

async function loadHostModules(rootDir, options = {}) {
  const result = await build({
    absWorkingDir: rootDir,
    stdin: {
      contents: `
        export const __m5AcceptanceBundleNonce = ${++hostBundleCounter}
        export * from './src/features/plugins/capabilitySelection'
        export {createApplicationHandlers, disposeHostedState, providesContract} from './src/features/plugins/workspace'
        export {PluginSession, PluginCallError, requireAction, failure, record, string, integer, list} from './src/features/plugins/context'
        export {createLyricProviderRegistry, subscribeLyricProviders, lyricProviderListenerCount, mapPluginLyricCandidates} from './src/features/plugins/lyricProviders'
        export {ContentDirectory, ContentBindings, orderDigest} from './src/features/plugins/content'
        export {createContentRegistry} from './src/features/plugins/contentProviders'
        export {useStandardPages, openStandard, findStandard, discardStandard, StandardPage} from './src/features/plugins/standardPages'
        export * from './src/features/plugins/providerGenerations'
        export {entryHandlers} from './src/features/plugins/entryHandlers'
        export {musicHandlers} from './src/features/plugins/music'
        export {usePlayerStore, entryPlayer} from './src/features/player/playerStore'
        export {EntryPlayer} from './src/features/player/entryPlayer'
        export {pendingListEntry, trackListEntry} from './src/features/player/listPlayback'
        export {admitCatalogSnapshot, createBuiltInCatalogAdapter} from './src/features/player/catalogResolution'
      `,
      resolveDir: rootDir
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    plugins: [
      {
        name: 'm5-host-boundary',
        setup(builder) {
          builder.onResolve({filter: /.*/}, args => (Object.hasOwn(acceptanceStubs, args.path) ? {path: args.path, namespace: 'r18-m5-stub'} : null))
          builder.onLoad({filter: /.*/, namespace: 'r18-m5-stub'}, ({path}) => ({loader: 'js', contents: acceptanceStubs[path]}))
        }
      },
      ...(options.buildPlugins ?? [])
    ]
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))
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

function packageFileMap(sampleFiles) {
  return new Map([...sampleFiles].filter(([name]) => name === 'manifest.json' || /^(?:code|views|assets|themes|icons)\//.test(name)))
}

async function readPackagedSample(sampleDirectory) {
  const sampleFiles = await readTreeFiles(sampleDirectory)
  const packageFiles = packageFileMap(sampleFiles)
  const manifest = validateManifestObject(JSON.parse(sampleFiles.get('manifest.json').toString('utf8')))
  const archiveBytes = buildPluginArchive(packageFiles)
  const archive = readPluginArchive(archiveBytes)
  const entryBytes = archive.files.get(manifest.entry)
  const view = manifest.contributes?.views?.find(item => item.renderer === 'standard')
  const uiBytes = view ? archive.files.get(view.uiEntry) : undefined
  if (!entryBytes || !uiBytes) throw new Error('Packaged sample archive is missing its logic or standard UI entry')
  return {
    filesRead: sampleFiles.size,
    packageFiles,
    manifest,
    archiveBytes,
    archive,
    archiveFiles: [...archive.files.keys()].sort(compareText),
    digest: sha256(archiveBytes),
    mainSource: Buffer.from(entryBytes).toString('utf8'),
    uiEntry: view.uiEntry,
    uiSource: Buffer.from(uiBytes).toString('utf8')
  }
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

async function evaluateNewPackageScenario(rootDir, packed) {
  const recorder = createRecorder()
  const sample = packed ?? (await readPackagedSample(join(rootDir, SAMPLE_RELATIVE)))
  const {packageFiles, manifest: sampleManifest, archiveBytes, archive: sampleArchive} = sample
  const sampleRoundtrip = sampleArchive.manifest.id === sampleManifest.id && sampleArchive.manifest.version === sampleManifest.version && sampleArchive.files.size === packageFiles.size && [...packageFiles.entries()].every(([name, bytes]) => Buffer.compare(Buffer.from(sampleArchive.files.get(name) ?? []), bytes) === 0)
  const privateImports = countHostPrivateImports(rootDir, packageFiles)
  recorder.assert('sample manifest validates', sampleManifest.id === 'bilimusic-examples.r18-independent-sample' && sampleManifest.hostApiVersion === HOST_API_VERSION)
  recorder.assert('sample archive builds and round-trips without workspace artifacts', sampleRoundtrip, {files: [...packageFiles.keys()], archiveBytes: archiveBytes.length})
  recorder.assert('sample main.js/ui.js have zero host private imports', privateImports.count === 0, {privateImports: privateImports.imports})
  return {
    passed: recorder.passed,
    filesRead: sample.filesRead,
    packageFiles: [...packageFiles.keys()],
    archiveBytes: archiveBytes.length,
    archiveSha256: sha256(archiveBytes),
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

function makeFixtureManifest(id, version, minAppVersion, permissions = []) {
  return {
    format: 'bmplugin/1',
    id,
    version,
    hostApiVersion: 2,
    minAppVersion,
    platforms: ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony'],
    entry: 'code/main.js',
    permissions
  }
}

function makeFixtureRelease(manifest, changelog) {
  return {
    format: manifest.format,
    hostApiVersion: manifest.hostApiVersion,
    version: manifest.version,
    minAppVersion: manifest.minAppVersion,
    platforms: [...manifest.platforms],
    permissions: structuredClone(manifest.permissions),
    changelog: [changelog]
  }
}

function writeFixtureArchive(manifest) {
  const bytes = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', Buffer.from('export function activate() {}\n')]
    ])
  )
  return bytes
}

async function createSignedCatalogFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-m5-signed-catalog-'))
  const source = join(directory, 'source')
  await mkdir(join(source, 'authors'), {recursive: true})
  await mkdir(join(source, 'packages'), {recursive: true})
  await writeFile(join(source, 'registry.json'), `${JSON.stringify({schemaVersion: 1, revoked: []}, null, 2)}\n`)
  await writeFile(join(source, 'authors/fixture.json'), `${JSON.stringify({id: 'fixture', name: 'Fixture Author', description: 'M5 acceptance signed catalog fixture.'}, null, 2)}\n`)
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const privateKeyPath = join(directory, 'private.pem')
  const publicKeyPath = join(directory, 'public.pem')
  await writeFile(privateKeyPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
  await writeFile(publicKeyPath, publicKey.export({type: 'spki', format: 'pem'}))

  const legacyManifest = makeFixtureManifest('fixture.legacy-probe', '1.0.0', '0.6.0')
  const modernOldManifest = makeFixtureManifest('fixture.modern-probe', '1.0.0', '0.5.2')
  const modernNewManifest = makeFixtureManifest('fixture.modern-probe', '2.0.0', '0.6.2', [
    {name: 'files.read', required: true},
    {name: 'views.open', required: false}
  ])
  const definitions = [
    {
      id: 'fixture.legacy-probe',
      name: '旧版兼容探针',
      description: '验证旧包在新宿主下仍可按签名目录安装。',
      releases: [{manifest: legacyManifest, changelog: '旧版兼容探针首次发布。'}]
    },
    {
      id: 'fixture.modern-probe',
      name: '新版能力探针',
      description: '验证新旧宿主选包、必需与可选能力降级。',
      releases: [
        {manifest: modernNewManifest, changelog: '新版能力探针发布。'},
        {manifest: modernOldManifest, changelog: '旧宿主兼容版本。'}
      ]
    }
  ]
  const packages = {}
  for (const definition of definitions) {
    const packageDir = join(source, 'packages', definition.id)
    await mkdir(packageDir, {recursive: true})
    const releases = definition.releases.map(item => makeFixtureRelease(item.manifest, item.changelog))
    await writeFile(
      join(packageDir, 'plugin.json'),
      `${JSON.stringify(
        {
          id: definition.id,
          name: definition.name,
          description: definition.description,
          author: 'fixture',
          category: 'tool',
          keywords: [],
          releases
        },
        null,
        2
      )}\n`
    )
    for (const {manifest} of definition.releases) {
      const target = join(packageDir, `${manifest.version}.bmplugin`)
      const bytes = writeFixtureArchive(manifest)
      await writeFile(target, bytes)
      packages[`${manifest.id}@${manifest.version}`] = {path: target, bytes}
    }
  }
  const catalogDir = join(directory, 'catalog')
  await buildCatalog({
    source,
    output: catalogDir,
    privateKey: privateKeyPath,
    revision: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    firstRelease: true,
    desktopOnly: true
  })
  return {directory, catalogDir, publicKeyPath, packages}
}

async function evaluateCargoPlatformIsolation(rootDir, matrix) {
  const recorder = createRecorder()
  const packageJson = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'))
  const isolation = matrix.platformDependencies
  const platformCrates = ['objc2', 'mac-notification-sys', 'windows', 'winreg', 'webview2-com', 'tauri-plugin-android-player', 'tauri-plugin-ios-player', 'gtk']
  recorder.assert('Cargo package version matches package.json', isolation.cargoPackageVersion === packageJson.version && isolation.matchesPackageJson, {cargo: isolation.cargoPackageVersion, packageJson: packageJson.version})
  recorder.assert(
    'Cargo platform-only crates stay out of global [dependencies]',
    platformCrates.every(crate => !isolation.globalDependencies.includes(crate)),
    {globalDependencies: isolation.globalDependencies}
  )
  recorder.assert('Cargo target dependency blocks have zero leaks', isolation.isolated === true && isolation.violations.length === 0, {violations: isolation.violations})
  recorder.assert(
    'Cargo effective dependencies isolate platform crates',
    isolation.effectiveDependenciesByTarget.windows.includes('winreg') &&
      !isolation.effectiveDependenciesByTarget.linux.includes('winreg') &&
      isolation.effectiveDependenciesByTarget.macos.includes('objc2') &&
      !isolation.effectiveDependenciesByTarget.windows.includes('objc2') &&
      isolation.effectiveDependenciesByTarget.android.includes('tauri-plugin-android-player') &&
      isolation.effectiveDependenciesByTarget.linux.includes('gtk') &&
      !isolation.effectiveDependenciesByTarget.harmony.includes('gtk')
  )
  return finishCheck(recorder, {
    targetBlocks: isolation.targetBlocks.length,
    effectiveDependenciesByTarget: isolation.effectiveDependenciesByTarget
  })
}

async function evaluateCompatibilityLock(rootDir, matrix) {
  const recorder = createRecorder()
  let lock = null
  let comparison = null
  try {
    lock = JSON.parse(await readFile(join(rootDir, 'docs/plugin-platform/m5-compat-lock.json'), 'utf8'))
    comparison = compareCompatLock(matrix, lock)
    recorder.assert('frozen R17 compatibility lock matches live matrix', comparison.ok === true && comparison.differences.length === 0, {problems: comparison.problems})
    recorder.assert(
      'lock records all contract digests',
      Object.keys(lock.contracts?.digests ?? {}).length === Object.keys(matrix.contracts.digests).length && Object.keys(lock.contracts.digests).every(file => lock.contracts.digests[file].sha256 === matrix.contracts.digests[file]?.sha256 && lock.contracts.digests[file].bytes === matrix.contracts.digests[file]?.bytes)
    )
  } catch (error) {
    recorder.assert('compatibility lock comparison completed', false, {error: error instanceof Error ? error.message : String(error)})
  }
  return finishCheck(recorder, {lockPath: 'docs/plugin-platform/m5-compat-lock.json', comparison})
}

async function evaluateSignedCatalogAndInstaller(rootDir) {
  const recorder = createRecorder()
  let fixture
  let verification
  let legacyVerification
  let pending
  try {
    fixture = await createSignedCatalogFixture()
    verification = await verifyCatalogAndInstallerMatrix(rootDir, {
      catalog: fixture.catalogDir,
      package: fixture.packages['fixture.modern-probe@2.0.0'].path,
      publicKey: fixture.publicKeyPath,
      desktopOnly: true,
      platform: 'android'
    })
    legacyVerification = await verifyCatalogAndInstallerMatrix(rootDir, {
      catalog: fixture.catalogDir,
      package: fixture.packages['fixture.legacy-probe@1.0.0'].path,
      publicKey: fixture.publicKeyPath,
      desktopOnly: true,
      platform: 'android'
    })
    pending = await verifyCatalogAndInstallerMatrix(rootDir, {})
    recorder.assert('real signed catalog and package verify', verification.ok === true && verification.catalog.status === 'verified' && verification.package.status === 'verified' && verification.package.catalogMatch === true, {
      problems: verification.problems,
      catalog: verification.catalog,
      package: verification.package
    })
    recorder.assert(
      'installer selects compatible release and rejects incompatible old-host release',
      verification.scenarios.every(scenario => scenario.status === 'verified'),
      {scenarios: verification.scenarios.map(scenario => ({id: scenario.id, status: scenario.status, problems: scenario.problems}))}
    )
    recorder.assert('tampered catalog/package bytes are rejected', verification.tamper.status === 'verified', {tamper: verification.tamper})
    recorder.assert('legacy package still verifies through signed catalog', legacyVerification.ok === true && legacyVerification.package.id === 'fixture.legacy-probe' && legacyVerification.scenarios.find(scenario => scenario.id === 'old-package-new-host')?.status === 'verified', {problems: legacyVerification.problems})
    recorder.assert('official external release remains pending without external input', pending.ok === true && pending.catalog.status === 'pending' && pending.package.status === 'pending' && pending.officialRelease.status === 'pending', {official: pending.officialRelease})
  } catch (error) {
    recorder.assert('signed catalog verification completed', false, {error: error instanceof Error ? error.message : String(error)})
  } finally {
    if (fixture) await rm(fixture.directory, {recursive: true, force: true})
  }
  return finishCheck(recorder, {
    catalogStatus: verification?.catalog?.status ?? null,
    packageStatus: verification?.package?.status ?? null,
    packageId: verification?.package?.id ?? null,
    packageVersion: verification?.package?.version ?? null,
    packageSha256: verification?.package?.sha256 ?? null,
    tamperStatus: verification?.tamper?.status ?? null,
    scenarioStatuses: verification?.scenarios?.map(scenario => ({id: scenario.id, status: scenario.status})) ?? [],
    legacyPackageVerified: legacyVerification?.ok === true,
    officialReleaseStatus: pending?.officialRelease?.status ?? null
  })
}

async function evaluateCompatibilityMatrix(rootDir, runtimeModule, hostState, options = {}) {
  const recorder = createRecorder()
  let scenarios = {}
  let matrix = null
  let matrixValidation = null
  let cargoIsolation = null
  let compatibilityLock = null
  let signedCatalogAndInstaller = null
  const rules = createRecorder()
  try {
    matrix = collectCompatMatrix(rootDir)
    matrixValidation = validateCompatMatrix(matrix)
    recorder.assert('compatibility matrix validates', matrixValidation.ok === true && matrixValidation.problems.length === 0, {problems: matrixValidation.problems})
    rules.assert('compatibility matrix rule validation passes', matrixValidation.ok === true && matrixValidation.problems.length === 0, {problems: matrixValidation.problems})

    cargoIsolation = await evaluateCargoPlatformIsolation(rootDir, matrix)
    compatibilityLock = await evaluateCompatibilityLock(rootDir, matrix)
    signedCatalogAndInstaller = await evaluateSignedCatalogAndInstaller(rootDir)
    recorder.assert('live Cargo.toml platform isolation passes', cargoIsolation.passed, {cargoIsolation})
    recorder.assert('frozen compatibility lock passes', compatibilityLock.passed, {lockComparison: compatibilityLock.comparison})
    recorder.assert('real signed catalog and installer matrix passes', signedCatalogAndInstaller.passed, {signedCatalogAndInstaller})

    const oldPackageNewHost = await evaluateOldPackageScenario(rootDir)
    const oldHostCompatCatalog = await evaluateOldHostScenario(rootDir)
    const newPackageNewHost = await evaluateNewPackageScenario(rootDir, options.packed)
    const allExtensionsDisabled = await evaluateAllExtensionsScenario(runtimeModule, hostState)
    scenarios = {oldPackageNewHost, oldHostCompatCatalog, newPackageNewHost, allExtensionsDisabled}
    rules.assert('oldPackageNewHost rule scenario passed', oldPackageNewHost.passed, {validCases: oldPackageNewHost.validCases, archivedCases: oldPackageNewHost.archivedCases})
    rules.assert('oldHostCompatCatalog rule scenario passed', oldHostCompatCatalog.passed)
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
      cargoIsolation,
      compatibilityLock,
      signedCatalogAndInstaller,
      rules: finishCheck(rules, {
        matrix: {host: matrix.host, alignment: matrix.alignment, upstream: matrix.upstream, contractDigests: matrix.contracts.digests, scenarioIds: matrix.scenarios.map(item => item.id)},
        scenarios
      }),
      scenarios
    })
  } catch (error) {
    recorder.assert('compatibility matrix completed', false, {error: error instanceof Error ? error.message : String(error)})
    rules.assert('compatibility matrix rules completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {scenarios, cargoIsolation, compatibilityLock, signedCatalogAndInstaller, rules: finishCheck(rules, {scenarios})})
  }
}

function errorCodeOf(fn) {
  try {
    fn()
    return null
  } catch (error) {
    return error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'
  }
}

function observeSessionCycle(host, round) {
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
  const released = {view: 0, handle: 0, cleanup: 0}
  const viewRef = session.viewHandle(call, 'viewRef', {round}, () => {
    released.view++
  })
  const handleRef = session.handle('plainRef', {round}, undefined, () => {
    released.handle++
  })
  session.onStop(() => {
    released.cleanup++
  })
  const before = {
    values: session.values?.size ?? -1,
    handles: session.handles?.size ?? -1,
    viewHandles: session.viewHandles?.size ?? -1,
    cleanup: session.cleanup?.size ?? -1
  }
  session.closeView('cycle-page')
  const afterClose = {
    viewReadCode: errorCodeOf(() => session.read('viewRef', viewRef)),
    plainReadCode: errorCodeOf(() => session.read('plainRef', handleRef))
  }
  session.stop()
  return {
    signalAborted: session.signal.aborted,
    valuesSize: session.values?.size ?? -1,
    handlesSize: session.handles?.size ?? -1,
    viewHandlesSize: session.viewHandles?.size ?? -1,
    cleanupSize: session.cleanup?.size ?? -1,
    closedViewsSize: session.closedViews?.size ?? -1,
    artworkBytes: session.artworkBytes,
    before,
    afterClose,
    released,
    readAfterStopCode: errorCodeOf(() => session.read('plainRef', handleRef))
  }
}

function sessionViolations(round, observed) {
  const violations = []
  if (!observed.signalAborted) violations.push('session.signal.aborted === false')
  if (observed.valuesSize !== 0) violations.push(`session.values.size === ${observed.valuesSize}`)
  if (observed.handlesSize !== 0) violations.push(`session.handles.size === ${observed.handlesSize}`)
  if (observed.viewHandlesSize !== 0) violations.push(`session.viewHandles.size === ${observed.viewHandlesSize}`)
  if (observed.cleanupSize !== 0) violations.push(`session.cleanup.size === ${observed.cleanupSize}`)
  if (observed.closedViewsSize !== 0) violations.push(`session.closedViews.size === ${observed.closedViewsSize}`)
  if (observed.artworkBytes !== 0) violations.push(`session.artworkBytes === ${observed.artworkBytes}`)
  if (observed.released.view !== 1) violations.push(`view release callback count === ${observed.released.view}`)
  if (observed.released.handle !== 1) violations.push(`handle release callback count === ${observed.released.handle}`)
  if (observed.released.cleanup !== 1) violations.push(`stop cleanup callback count === ${observed.released.cleanup}`)
  if (observed.afterClose.viewReadCode !== 'stale_context') violations.push(`view handle read code === ${observed.afterClose.viewReadCode}`)
  if (observed.afterClose.plainReadCode !== null) violations.push(`plain handle unexpectedly invalid after view close: ${observed.afterClose.plainReadCode}`)
  if (observed.readAfterStopCode !== 'cancelled') violations.push(`handle read after stop code === ${observed.readAfterStopCode}`)
  return violations.map(message => ({round, message}))
}

function observeLyricCycle(host, round) {
  const registry = host.createLyricProviderRegistry(async () => [])
  const extension = makeLyricExtension(`cycle.lyrics${round}`, `cycle-digest-${round}-1`, `Cycle ${round}`)
  const firstProviders = registry.sync([extension])
  const [first] = firstProviders
  const firstSelection = {kind: 'plugin', key: first.key, plugin: first.plugin, providerId: first.id, title: first.title, registrationId: first.registrationId}
  const firstReady = registry.resolve(firstSelection).status
  const upgradedProviders = registry.sync([{...extension, digest: `cycle-digest-${round}-2`}])
  const [upgraded] = upgradedProviders
  const oldAfterUpgrade = registry.resolve(firstSelection).status
  const upgradedSelection = {kind: 'plugin', key: upgraded.key, plugin: upgraded.plugin, providerId: upgraded.id, title: upgraded.title, registrationId: upgraded.registrationId}
  const afterEmpty = registry.sync([])
  const upgradedAfterEmpty = registry.resolve(upgradedSelection).status

  const listenerBaseline = host.lyricProviderListenerCount()
  const unsubscribe = host.subscribeLyricProviders(() => {})
  const listenerDuring = host.lyricProviderListenerCount()
  unsubscribe()
  const listenerAfter = host.lyricProviderListenerCount()
  return {
    providerCounts: [firstProviders.length, upgradedProviders.length, afterEmpty.length],
    firstRegistration: first.registrationId,
    upgradedRegistration: upgraded.registrationId,
    firstReady,
    oldAfterUpgrade,
    upgradedAfterEmpty,
    listenerBaseline,
    listenerDuring,
    listenerAfter
  }
}

function lyricViolations(round, observed) {
  const violations = []
  if (observed.firstReady !== 'ready') violations.push(`initial resolve === ${observed.firstReady}`)
  if (observed.firstRegistration === observed.upgradedRegistration) violations.push('upgrade reused registrationId')
  if (observed.oldAfterUpgrade !== 'unavailable') violations.push(`stale selection after upgrade === ${observed.oldAfterUpgrade}`)
  if (observed.upgradedAfterEmpty !== 'unavailable') violations.push(`selection after uninstall === ${observed.upgradedAfterEmpty}`)
  if (observed.listenerDuring !== observed.listenerBaseline + 1) violations.push(`listener count during subscribe === ${observed.listenerDuring}, baseline ${observed.listenerBaseline}`)
  if (observed.listenerAfter !== observed.listenerBaseline) violations.push(`listener count after unsubscribe === ${observed.listenerAfter}, baseline ${observed.listenerBaseline}`)
  if (observed.providerCounts.join(',') !== '1,1,0') violations.push(`active provider counts ${observed.providerCounts.join('/')}`)
  return violations.map(message => ({round, message}))
}

async function observeDirectoryCycle(host, round) {
  const sourceController = new AbortController()
  let browseCalls = 0
  let refreshSignal
  let abortedSignals = 0
  const source = {
    key: `cycle-directory-${round}`,
    signal: sourceController.signal,
    check() {
      if (sourceController.signal.aborted) throw new PluginError('stale_context', '目录来源已失效')
    },
    async browse(input, signal) {
      if (signal.aborted) throw new PluginError('cancelled', '目录读取已取消')
      browseCalls++
      if (browseCalls === 1) {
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
      }
      refreshSignal = signal
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortedSignals++
          reject(new PluginError('cancelled', '目录读取已取消'))
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, {once: true})
      })
    },
    async resolve() {
      return {kind: 'unavailable'}
    }
  }
  const directory = new host.ContentDirectory(source, {directory: 'cycle-directory'})
  const unsubscribeDirectory = directory.subscribe(() => {})
  const snapshot = await directory.ensure()
  const snapshotState = {
    ids: [...snapshot.ids],
    currentMatches: directory.current === snapshot,
    listenersBefore: directory.listeners instanceof Set ? directory.listeners.size : -1,
    inFlightBefore: directory.inFlightCount,
    unsubscribeIsFunction: typeof unsubscribeDirectory === 'function'
  }
  const refreshOutcome = directory.refresh().then(
    () => ({ok: true, code: null}),
    error => ({ok: false, code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'})
  )
  await Promise.resolve()
  const activeRefresh = Boolean(directory.activeRefresh)
  directory.close()
  const refresh = await refreshOutcome
  const afterClose = {
    lifecycleAborted: directory.lifecycle?.signal?.aborted === true,
    closed: directory.closed === true,
    listeners: directory.listeners instanceof Set ? directory.listeners.size : -1,
    inFlight: directory.inFlightCount,
    refreshSignalAborted: refreshSignal?.aborted === true,
    abortedSignals,
    currentCode: errorCodeOf(() => directory.current),
    moreCode: await directory.more(snapshot).then(
      () => null,
      error => (error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error')
    ),
    ensureCode: await directory.ensure().then(
      () => null,
      error => (error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error')
    )
  }
  if (unsubscribeDirectory) unsubscribeDirectory()
  return {snapshot: snapshotState, refresh, activeRefresh, afterClose}
}

function directoryViolations(round, observed) {
  const violations = []
  if (observed.snapshot.ids.length !== 2) violations.push(`snapshot ids === ${observed.snapshot.ids.length}`)
  if (!observed.snapshot.currentMatches) violations.push('directory.current did not match committed snapshot')
  if (observed.snapshot.listenersBefore !== 1) violations.push(`listeners before close === ${observed.snapshot.listenersBefore}`)
  if (observed.snapshot.inFlightBefore !== 0) violations.push(`in-flight before close === ${observed.snapshot.inFlightBefore}`)
  if (!observed.activeRefresh) violations.push('refresh was not active in directory state')
  if (!observed.afterClose.lifecycleAborted) violations.push('directory lifecycle AbortSignal not aborted')
  if (!observed.afterClose.closed) violations.push('directory.closed !== true')
  if (observed.afterClose.listeners !== 0) violations.push(`listeners after close === ${observed.afterClose.listeners}`)
  if (observed.afterClose.inFlight !== 0) violations.push(`in-flight after close === ${observed.afterClose.inFlight}`)
  if (!observed.afterClose.refreshSignalAborted) violations.push('refresh browse AbortSignal not aborted')
  if (observed.afterClose.abortedSignals !== 1) violations.push(`aborted signal observations === ${observed.afterClose.abortedSignals}`)
  if (observed.refresh.ok || observed.refresh.code !== 'stale_context') violations.push(`refresh result code === ${observed.refresh.code}`)
  if (observed.afterClose.currentCode !== 'stale_context') violations.push(`closed current read code === ${observed.afterClose.currentCode}`)
  if (observed.afterClose.moreCode !== 'stale_context') violations.push(`paging after close code === ${observed.afterClose.moreCode}`)
  if (observed.afterClose.ensureCode !== 'stale_context') violations.push(`ensure after close code === ${observed.afterClose.ensureCode}`)
  return violations.map(message => ({round, message}))
}

function observeWorkspaceCycle(host, round) {
  const providerManifest = makeManifest(`cycle.provider${round}`, '1.0.0', [{id: 'search', contract: 'catalog.lyrics-search', version: 1, title: `Cycle ${round}`}], [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}])
  const providerExtension = {
    manifest: providerManifest,
    digest: `cycle-provider-digest-${round}`,
    grants: [{name: 'extensions.provide', scope: {contracts: ['catalog.lyrics-search']}}]
  }
  let installed = [providerExtension]
  const ports = {
    send() {},
    broadcast() {},
    run: async () => null,
    contentProviders: {},
    installed: () => installed,
    isInstalled: id => installed.some(item => item.manifest.id === id),
    sessionInstance: () => `cycle-provider-session-${round}`
  }
  const handlers = host.createApplicationHandlers(ports)
  const providerSession = new host.PluginSession(`cycle-provider-session-${round}`, providerManifest, providerExtension.grants)
  const registerCall = {
    request: `cycle-register-${round}`,
    plugin: providerManifest.id,
    version: providerManifest.version,
    instance: providerSession.instance,
    method: '$register',
    args: ['extension', 'catalog.lyrics-search@1', {id: 'search', contract: 'catalog.lyrics-search', version: 1, title: `Cycle ${round}`}],
    context: {},
    manifest: providerManifest,
    grants: providerExtension.grants,
    signal: providerSession.signal
  }
  handlers.$registerExtension(providerSession, registerCall)
  const callerManifest = makeManifest('cycle.caller', '1.0.0', [], [{name: 'extensions.call', scope: {contracts: ['catalog.lyrics-search']}}])
  const caller = new host.PluginSession(`cycle-caller-${round}`, callerManifest, [{name: 'extensions.call', scope: {contracts: ['catalog.lyrics-search']}}])
  const listCall = {
    request: `cycle-list-${round}`,
    plugin: callerManifest.id,
    version: callerManifest.version,
    instance: caller.instance,
    method: 'extensions.list',
    args: ['catalog.lyrics-search'],
    context: {},
    manifest: callerManifest,
    grants: caller.grants,
    signal: caller.signal
  }
  const scope = host.providerScope(ports)
  const visibleBefore = handlers['extensions.list'](caller, listCall)
  const dynamicBefore = host.dynamicProviderRecords(scope).length
  installed = []
  providerSession.stop()
  host.disposeHostedState(providerSession, ports)
  const visibleAfter = handlers['extensions.list'](caller, listCall)
  const dynamicAfter = host.dynamicProviderRecords(scope).length
  caller.stop()
  return {
    visibleBefore: visibleBefore.length,
    visibleAfter: visibleAfter.length,
    dynamicBefore,
    dynamicAfter,
    providerAborted: providerSession.signal.aborted
  }
}

function workspaceViolations(round, observed) {
  const violations = []
  if (observed.visibleBefore !== 1) violations.push(`extensions.list visible registrations before uninstall === ${observed.visibleBefore}`)
  if (observed.visibleAfter !== 0) violations.push(`extensions.list visible registrations after uninstall === ${observed.visibleAfter}`)
  if (observed.dynamicBefore !== 1) violations.push(`dynamic provider count before uninstall === ${observed.dynamicBefore}`)
  if (observed.dynamicAfter !== 0) violations.push(`dynamic provider count after uninstall === ${observed.dynamicAfter}`)
  if (!observed.providerAborted) violations.push('provider session signal not aborted')
  return violations.map(message => ({round, message}))
}

async function evaluateLifecycleFiftyCycles(host) {
  const recorder = createRecorder()
  const cycles = 50
  const baselineLyricListeners = host.lyricProviderListenerCount()
  const violations = {session: [], lyric: [], directory: [], workspace: []}
  let lastSession = null
  let lastLyric = null
  let lastDirectory = null
  let lastWorkspace = null
  try {
    for (let round = 0; round < cycles; round++) {
      lastSession = observeSessionCycle(host, round)
      violations.session.push(...sessionViolations(round, lastSession))
      lastLyric = observeLyricCycle(host, round)
      violations.lyric.push(...lyricViolations(round, lastLyric))
      lastDirectory = await observeDirectoryCycle(host, round)
      violations.directory.push(...directoryViolations(round, lastDirectory))
      lastWorkspace = observeWorkspaceCycle(host, round)
      violations.workspace.push(...workspaceViolations(round, lastWorkspace))
    }
    const finalLyricListeners = host.lyricProviderListenerCount()
    const after = {
      activeHandles: (lastSession?.valuesSize ?? 0) + (lastSession?.handlesSize ?? 0) + (lastSession?.viewHandlesSize ?? 0),
      listeners: (lastSession?.cleanupSize ?? 0) + (lastDirectory?.afterClose.listeners ?? 0) + finalLyricListeners,
      inFlightRequests: lastDirectory?.afterClose.inFlight ?? -1
    }
    const baseline = {activeHandles: 0, listeners: baselineLyricListeners, inFlightRequests: 0}
    recorder.assert('50 cycles leave every PluginSession aborted and empty (actual internal state)', violations.session.length === 0 && lastSession?.signalAborted === true && lastSession?.valuesSize === 0 && lastSession?.handlesSize === 0 && lastSession?.viewHandlesSize === 0 && lastSession?.cleanupSize === 0, {
      violations: violations.session.slice(0, 5),
      last: lastSession
    })
    recorder.assert('50 cycles release every handle and stop callback (actual callbacks)', violations.session.length === 0 && lastSession?.released.view === 1 && lastSession?.released.handle === 1 && lastSession?.released.cleanup === 1, {
      violations: violations.session.slice(0, 5),
      released: lastSession?.released
    })
    recorder.assert('50 cycles leave zero lyric providers/listeners at baseline (actual registry state)', violations.lyric.length === 0 && finalLyricListeners === baselineLyricListeners && lastLyric?.providerCounts.join(',') === '1,1,0', {
      baselineLyricListeners,
      finalLyricListeners,
      violations: violations.lyric.slice(0, 5),
      last: lastLyric
    })
    recorder.assert('50 cycles leave zero directory listeners/in-flight and abort active refresh (actual ContentDirectory state)', violations.directory.length === 0 && lastDirectory?.afterClose.listeners === 0 && lastDirectory?.afterClose.inFlight === 0 && lastDirectory?.afterClose.refreshSignalAborted === true, {
      violations: violations.directory.slice(0, 5),
      last: lastDirectory
    })
    recorder.assert('50 cycles leave zero visible workspace extension registrations (actual extensions.list state)', violations.workspace.length === 0 && lastWorkspace?.visibleBefore === 1 && lastWorkspace?.visibleAfter === 0 && lastWorkspace?.dynamicAfter === 0, {
      violations: violations.workspace.slice(0, 5),
      last: lastWorkspace
    })
    recorder.assert('50 cycles leave zero in-flight requests at baseline', after.inFlightRequests === 0 && baseline.inFlightRequests === 0, {baseline: baseline.inFlightRequests, after: after.inFlightRequests})
    recorder.assert('no session private internals remain after stop', after.activeHandles === 0 && lastSession?.artworkBytes === 0, {activeHandles: after.activeHandles, artworkBytes: lastSession?.artworkBytes})
    return finishCheck(recorder, {
      cycles,
      baseline,
      after,
      metrics: {
        activeHandles: after.activeHandles,
        listeners: after.listeners,
        inFlightRequests: after.inFlightRequests,
        leftoverSessionInternals: after.activeHandles,
        directoryListenerLeak: lastDirectory?.afterClose.listeners ?? -1,
        directoryInFlightLeak: lastDirectory?.afterClose.inFlight ?? -1,
        lyricActiveProviders: lastLyric?.providerCounts.at(-1) ?? -1,
        lyricListeners: finalLyricListeners,
        workspaceVisibleRegistrations: lastWorkspace?.visibleAfter ?? -1,
        observedState: {
          session: lastSession,
          lyric: lastLyric,
          directory: lastDirectory,
          workspace: lastWorkspace
        }
      }
    })
  } catch (error) {
    recorder.assert('lifecycle cycles completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {cycles, baseline: {activeHandles: 0, listeners: baselineLyricListeners, inFlightRequests: 0}, after: {activeHandles: -1, listeners: -1, inFlightRequests: -1}})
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

async function loadRollbackProductModules(rootDir) {
  const stubs = {
    '@tauri-apps/api/core': 'export const isTauri = () => true; export const invoke = (...args) => globalThis.__m5Drill.invoke(...args)'
  }
  return bundleModule(
    rootDir,
    `
      export * from './src/domain/playbackQueue'
      export {QueueJournal, QueueIndex, restoreLegacyPlayer} from './src/features/player/queueJournal'
      export {usePluginStore, isPluginActive, pluginCapability, readPluginSnapshot} from './src/services/pluginRegistry'
    `,
    stubs
  )
}

function createRollbackHostBridge(directory) {
  const statePath = join(directory, 'host-state.json')
  async function readState() {
    return JSON.parse(await readFile(statePath, 'utf8'))
  }
  async function writeState(state) {
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
  }
  function nativeSnapshot(state) {
    return {
      catalog: state.catalog,
      status: 'online',
      installed: [],
      platform: state.platform,
      appVersion: state.appVersion,
      executableHost: true,
      executablePermissions: state.executablePermissions,
      desktopCatalog: state.catalog,
      desktopInstalled: state.installed.map(row => ({
        id: row.id,
        version: row.version,
        enabled: row.enabled,
        revoked: false,
        compatible: true,
        trusted: true,
        manifest: row.manifest,
        grants: row.grants,
        entry: {
          id: row.id,
          name: row.name ?? row.id,
          description: '',
          author: 'fixture',
          category: 'tool',
          keywords: [],
          screenshots: [],
          releases: [
            {
              format: 'bmplugin/1',
              hostApiVersion: 2,
              version: row.version,
              minAppVersion: '0.6.2',
              platforms: row.manifest.platforms,
              permissions: row.manifest.permissions,
              changelog: []
            }
          ]
        }
      }))
    }
  }
  async function invoke(command, args = {}) {
    if (command === 'plugin_snapshot' || command === 'plugin_market_refresh') return nativeSnapshot(await readState())
    if (command === 'plugin_market_stats') return {available: false, counts: {}, ratings: {}, myRatings: {}}
    if (command === 'plugin_market_display') return {}
    if (command === 'account_session') return 'r18-rollback-session'
    if (command === 'plugin_set_enabled') {
      const state = await readState()
      const row = state.installed.find(item => item.id === args.id)
      if (!row) throw new Error('not installed')
      row.enabled = Boolean(args.enabled)
      await writeState(state)
      return nativeSnapshot(state)
    }
    if (command === 'plugin_uninstall') {
      const state = await readState()
      const index = state.installed.findIndex(item => item.id === args.id)
      if (index < 0) throw new Error('not installed')
      const [row] = state.installed.splice(index, 1)
      const active = join(directory, row.privateDir)
      if (args.retainPrivate) {
        const detached = join(directory, 'detached', row.id)
        await rm(detached, {recursive: true, force: true})
        await mkdir(dirname(detached), {recursive: true})
        await rename(active, detached)
        state.detached = {...(state.detached ?? {}), [row.id]: {path: `detached/${row.id}`, privateDir: row.privateDir}}
      } else {
        await rm(active, {recursive: true, force: true})
      }
      await writeState(state)
      return nativeSnapshot(state)
    }
    throw new Error(`Unsupported rollback drill host command: ${command}`)
  }
  return {invoke}
}

function activeExtensionsFromStore(product, snapshot) {
  return (snapshot?.installed ?? []).filter(product.isPluginActive).map(row => ({
    manifest: row.manifest,
    digest: `${row.package.id}@${row.package.version}`,
    grants: row.grants ?? []
  }))
}

function rollbackDamageViolations(baseline, after) {
  const violations = []
  if (after.queueTrackIds.join('|') !== baseline.queueTrackIds.join('|') || after.queueCurrent !== baseline.queueCurrent || after.queueSnapshotHash !== baseline.queueSnapshotHash) violations.push('protected_local_queue_changed')
  if (after.playlistHash !== baseline.playlistHash) violations.push('confirmed_playlist_changed')
  if (after.pluginBHash !== baseline.pluginBHash) violations.push('plugin_b_private_config_changed')
  if (after.userSettingsHash !== baseline.userSettingsHash) violations.push('user_settings_changed')
  if (after.builtinDefaultsHash !== baseline.builtinDefaultsHash) violations.push('builtin_defaults_changed')
  if (!after.pluginAArchived || after.pluginAArchiveHash !== baseline.pluginAHash) violations.push('plugin_a_rollback_archive_changed')
  if (!after.builtinAvailable) violations.push('builtin_fallback_unavailable')
  if (!after.recoveryAvailable) violations.push('recovery_entry_unavailable')
  return violations
}

function manifestGrants(manifest) {
  return manifest.permissions.map(permission => (permission.scope ? {name: permission.name, scope: permission.scope} : {name: permission.name}))
}

async function writeRollbackFixtureFiles(directory, files) {
  for (const [name, bytes] of Object.entries(files)) {
    const target = join(directory, name)
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, bytes)
  }
}

function createRollbackQueueTransport(directory, legacySnapshot) {
  const statePath = join(directory, 'queue/host-queue-state.json')
  return async (command, payload) => {
    if (command === 'account_session') return 'r18-rollback-session'
    if (command === 'playback_queue_read') {
      if (payload?.backup) return {session: 'r18-rollback-session', legacy: legacySnapshot}
      try {
        return JSON.parse(await readFile(statePath, 'utf8'))
      } catch {
        return {session: 'r18-rollback-session'}
      }
    }
    if (command === 'playback_queue_commit') {
      const next = {session: payload.session, document: payload.change.document, checkpoint: payload.change.checkpoint, legacy: payload.change.legacy, stamp: `stamp-${Date.now()}`}
      await writeFile(statePath, JSON.stringify(next, null, 2))
      return next.stamp
    }
    throw new Error(`Unsupported queue transport command: ${command}`)
  }
}

function restoreRollbackGlobals(previous) {
  if (previous.drill === undefined) delete globalThis.__m5Drill
  else globalThis.__m5Drill = previous.drill
  if (previous.localStorage === undefined) delete globalThis.localStorage
  else globalThis.localStorage = previous.localStorage
  delete globalThis.biliMusicQueueRecoveryReady
  if (previous.window === undefined) delete globalThis.window
  else globalThis.window = previous.window
  if (previous.document === undefined) delete globalThis.document
  else globalThis.document = previous.document
}

function migratedTrackIdsOf(migrated) {
  const entries = migrated?.state?.occurrences?.entries
  if (entries) return entries.flatMap(row => (row.track ? [row.track.id] : []))
  return (migrated?.state?.queue ?? []).map(track => track.id)
}

async function cleanupRollbackDrill(cleanups, directory, previous) {
  for (const cleanup of cleanups.reverse()) {
    try {
      cleanup()
    } catch {
      // Continue releasing rollback drill resources.
    }
  }
  restoreRollbackGlobals(previous)
  await rm(directory, {recursive: true, force: true})
}

const RUST_HOST_ASSERTION_LABEL = 'real Rust PluginRegistry uninstall/private storage/set_enabled/rollback tests pass'
const RUST_ROLLBACK_FILTERS = ['legacy_storage_import_restarts_and_uninstall_can_retain_or_remove_private_data', 'signed_desktop_activation_grants_update_and_rollback_are_local', 'signed_theme_install_enable_and_reset_preserve_other_plugins_and_restart_state']
const RUST_TEST_TIMEOUT_MS = 180_000
const RUST_NOT_EXECUTED_REASON = 'includeRustHostTests=false; desktop Rust host tests were skipped in Node-only mode'

function summarizeCommandOutput(value, maxLines = 12, maxLength = 1600) {
  const normalized = String(value ?? '').trimEnd()
  if (!normalized) return ''
  const tail = normalized.split('\n').slice(-maxLines).join('\n')
  return tail.length > maxLength ? tail.slice(tail.length - maxLength) : tail
}

function normalizeRunnerError(error) {
  if (!error) return null
  if (error instanceof Error) return error.message
  return String(error)
}

function runRustRollbackHostTests(rootDir, options = {}) {
  const runner = typeof options.rustTestRunner === 'function' ? options.rustTestRunner : (args, spawnOptions) => spawnSync('cargo', args, spawnOptions)
  return RUST_ROLLBACK_FILTERS.map(filter => {
    const args = rustTestArgs([filter])
    const spawnOptions = {cwd: rootDir, encoding: 'utf8', env: rustTestEnv(), timeout: RUST_TEST_TIMEOUT_MS}
    let result
    try {
      result = runner(args, spawnOptions) ?? {}
    } catch (error) {
      result = {error}
    }
    const stdout = String(result.stdout ?? '')
    const stderr = String(result.stderr ?? '')
    const runningMatch = /running (\d+) tests?/.exec(stdout)
    const summaryMatch = /test result: ok\. (\d+) passed; (\d+) failed/.exec(stdout)
    const runningCount = Number(runningMatch?.[1] ?? 0)
    const passedCount = Number(summaryMatch?.[1] ?? 0)
    const failedCount = Number(summaryMatch?.[2] ?? 0)
    const matchedTargets = stdout.split('\n').filter(line => line.startsWith('test ') && line.endsWith(' ... ok') && line.includes(filter))
    const error = normalizeRunnerError(result.error)
    const status = typeof result.status === 'number' ? result.status : null
    const signal = result.signal ? String(result.signal) : null
    const ran = !error && status === 0 && runningCount >= 1 && passedCount >= 1 && failedCount === 0 && matchedTargets.length >= 1
    return {
      filter,
      command: ['cargo', ...args].join(' '),
      status,
      signal,
      passed: !error && status === 0 && ran,
      ran,
      runningCount,
      passedCount,
      failedCount,
      matchedTests: matchedTargets.length,
      targetTests: matchedTargets.map(line => line.replace(/^test /, '').replace(/ \.\.\. ok$/, '')),
      error,
      stderrSummary: summarizeCommandOutput(stderr),
      stdoutSummary: summarizeCommandOutput(stdout),
      stdoutTail: stdout.split('\n').slice(-8).join('\n'),
      stderrTail: stderr.split('\n').slice(-4).join('\n')
    }
  })
}

async function evaluateRollbackDrill(rootDir, host, runtimeModule, playerModules, options = {}) {
  const recorder = createRecorder()
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-m5-rollback-'))
  const previousGlobals = {drill: globalThis.__m5Drill, localStorage: globalThis.localStorage, window: globalThis.window, document: globalThis.document}
  const cleanups = []
  const includeRustHostTests = options.includeRustHostTests !== false
  let rustTests = []
  let rustHostVerification = 'not_executed'
  let rustHostVerificationReason = includeRustHostTests ? 'rollback drill ended before desktop Rust host tests completed' : RUST_NOT_EXECUTED_REASON
  try {
    const trackOne = {
      id: 'bilibili:BV1r18samp01:1',
      title: '独立样本 第一首',
      artist: '样本歌手甲',
      durationSeconds: 201,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r18samp01', cid: 100001, page: 1}
    }
    const trackTwo = {
      id: 'bilibili:BV1r18samp02:1',
      title: '独立样本 第二首',
      artist: '样本歌手乙',
      durationSeconds: 188,
      liked: false,
      source: {provider: 'bilibili', bvid: 'BV1r18samp02', cid: 100002, page: 1}
    }
    const legacySnapshot = {
      version: 2,
      state: {
        queueId: 'confirmed-local-queue',
        queueOrder: [trackOne.id, trackTwo.id],
        hiddenQueueTracks: [],
        queueBase: [trackOne, trackTwo],
        queue: [trackOne, trackTwo],
        current: trackOne,
        currentIndex: 0,
        queueSource: {kind: 'playlist', id: 'confirmed-playlist'},
        progressSeconds: 42,
        durationSeconds: 201,
        volume: 0.65,
        muted: false,
        lastAudibleVolume: 0.65,
        rate: 1,
        shuffled: false,
        repeatMode: 'off',
        resumeThresholdSeconds: 5
      }
    }
    const userSettings = {version: 7, theme: 'dark', volume: 0.65, resume: true, libraryOrder: ['favorite', 'playlist']}
    const playlists = {activePlaylistId: 'confirmed-playlist', playlists: [{id: 'confirmed-playlist', name: '已确认本地歌单', tracks: [trackOne, trackTwo]}]}
    const builtinDefaults = {theme: 'system', volume: 0.65, resumeThresholdSeconds: 5, playbackRate: 1, extensionTheme: 'default'}
    const pluginAContent = Buffer.from([0x00, 0x01, 0x72, 0x31, 0x38, 0x2d, 0x70, 0x6c, 0x75, 0x67, 0x69, 0x6e, 0x2d, 0x61, 0x00, 0xff])
    const pluginBContent = Buffer.from('{"token":"synthetic-b","revision":4,"preferences":{"quality":"high","offline":true}}\n', 'utf8')

    const manifestA = makeManifest(
      'plugin.a',
      '1.0.0',
      [
        {id: 'charts', contract: 'bilimusic.content.browse', version: 1, title: 'A 榜单'},
        {id: 'lyrics', contract: 'catalog.lyrics-search', version: 1, title: 'A 歌词'}
      ],
      [{name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse', 'catalog.lyrics-search']}}]
    )
    const manifestB = makeManifest(
      'plugin.b',
      '1.0.0',
      [
        {id: 'charts-b', contract: 'bilimusic.content.browse', version: 1, title: 'B 榜单'},
        {id: 'lyrics-b', contract: 'catalog.lyrics-search', version: 1, title: 'B 歌词'}
      ],
      [{name: 'extensions.provide', scope: {contracts: ['bilimusic.content.browse', 'catalog.lyrics-search']}}]
    )
    const grantsA = manifestGrants(manifestA)
    const grantsB = manifestGrants(manifestB)
    const hostState = {
      catalog: {expiresAt: 0, authors: [], plugins: [], revoked: []},
      platform: 'macos',
      appVersion: '0.6.2',
      executablePermissions: ['extensions.provide', 'views.open', 'player.control'],
      installed: [
        {id: 'plugin.a', name: '插件 A', version: '1.0.0', enabled: true, manifest: manifestA, grants: grantsA, privateDir: 'plugins/plugin.a'},
        {id: 'plugin.b', name: '插件 B', version: '1.0.0', enabled: true, manifest: manifestB, grants: grantsB, privateDir: 'plugins/plugin.b'}
      ]
    }
    const files = {
      'user/settings.json': Buffer.from(`${JSON.stringify(userSettings, null, 2)}\n`),
      'plugins/plugin.a/private-config.bin': pluginAContent,
      'plugins/plugin.b/private-config.bin': pluginBContent,
      'queue/legacy-snapshot.json': Buffer.from(`${JSON.stringify(legacySnapshot, null, 2)}\n`),
      'library/playlists.json': Buffer.from(`${JSON.stringify(playlists, null, 2)}\n`),
      'builtin/defaults.json': Buffer.from(`${JSON.stringify(builtinDefaults, null, 2)}\n`),
      'host-state.json': Buffer.from(`${JSON.stringify(hostState, null, 2)}\n`)
    }
    await writeRollbackFixtureFiles(directory, files)
    const readHash = async relativePath => {
      try {
        return sha256(await readFile(join(directory, relativePath)))
      } catch {
        return null
      }
    }
    const baseline = {
      userSettingsHash: await readHash('user/settings.json'),
      pluginAHash: await readHash('plugins/plugin.a/private-config.bin'),
      pluginBHash: await readHash('plugins/plugin.b/private-config.bin'),
      playlistHash: await readHash('library/playlists.json'),
      builtinDefaultsHash: await readHash('builtin/defaults.json'),
      queueSnapshotHash: await readHash('queue/legacy-snapshot.json'),
      queueTrackIds: [trackOne.id, trackTwo.id],
      queueCurrent: trackOne.id
    }

    if (includeRustHostTests) {
      rustTests = runRustRollbackHostTests(rootDir, {rustTestRunner: options.rustTestRunner})
      rustHostVerification = allOf(
        rustTests.length === 3,
        rustTests.every(test => test.passed === true && test.ran === true && test.matchedTests >= 1)
      )
        ? 'passed'
        : 'failed'
      rustHostVerificationReason = rustHostVerification === 'passed' ? null : 'one or more desktop Rust rollback host tests failed or matched zero cases'
      recorder.assert(RUST_HOST_ASSERTION_LABEL, rustHostVerification === 'passed', {tests: rustTests, verification: rustHostVerification})
    }

    const localStorageData = new Map([['resonance-player-v1', JSON.stringify(legacySnapshot)]])
    globalThis.localStorage = {
      get length() {
        return localStorageData.size
      },
      key: index => [...localStorageData.keys()][index] ?? null,
      getItem: key => localStorageData.get(key) ?? null,
      setItem: (key, value) => localStorageData.set(key, String(value)),
      removeItem: key => localStorageData.delete(key)
    }
    let epoch = 0
    const bridge = createRollbackHostBridge(directory)
    globalThis.__m5Drill = {
      invoke: bridge.invoke,
      accountEpoch: () => epoch
    }
    const product = await loadRollbackProductModules(rootDir)
    await product.usePluginStore.getState().refresh()
    const initialSnapshot = product.usePluginStore.getState().snapshot
    recorder.assert(
      'real usePluginStore reads both installed plugins from temp host state',
      allOf(
        initialSnapshot?.installed.length === 2,
        initialSnapshot.installed.every(row => row.enabled)
      ),
      {installed: initialSnapshot?.installed?.map(row => row.id)}
    )

    let extA = {manifest: manifestA, digest: 'plugin.a@1.0.0', grants: grantsA}
    let extB = {manifest: manifestB, digest: 'plugin.b@1.0.0', grants: grantsB}
    const contentDispatches = []
    const contentRegistry = host.createContentRegistry(
      async (plugin, kind, payload) => {
        contentDispatches.push({plugin, kind, method: payload?.method, contract: payload?.contract})
        if (payload?.method === 'browse') {
          return {
            directory: payload.input.directory,
            listRevision: 'v1',
            reread: true,
            total: 1,
            items: [{sourceEntryId: `${plugin}:1`, title: `${plugin} 条目`, artists: [plugin]}]
          }
        }
        if (payload?.method === 'resolve') return {kind: 'candidates', items: [{kind: 'source', source: {provider: 'bilibili', videoId: 'BV1r18samp01', part: 1}}]}
        return {kind: 'unavailable'}
      },
      () => epoch
    )
    contentRegistry.reconcile([extA, extB])
    const sourceA = contentRegistry.forPlugin('plugin.a')
    const sourceB = contentRegistry.forPlugin('plugin.b')
    const directoryA = sourceA.open({directory: 'a-chart'})
    const directoryB = sourceB.open({directory: 'b-chart'})
    const snapshotA = await directoryA.ensure()
    const snapshotB = await directoryB.ensure()
    const sessionA = new host.PluginSession('drill-session-a', manifestA, grantsA)
    const sessionB = new host.PluginSession('drill-session-b', manifestB, grantsB)
    const handleA = sessionA.handle('selectedSource', 'plugin.a')
    const handleB = sessionB.handle('selectedSource', 'plugin.b')
    const lyricRegistry = host.createLyricProviderRegistry(async () => [])
    const providersBefore = lyricRegistry.sync([extA, extB])
    const registrationA = providersBefore.find(provider => provider.plugin === 'plugin.a' && provider.id === 'lyrics')
    const preferenceA = {kind: 'plugin', provider: 'plugin.a', id: 'lyrics', registrationId: registrationA.registrationId}
    const selectionA = host.selectCapabilityProvider(providersBefore.map(toCapabilityDescriptor), {preference: preferenceA, defaultProvider: {provider: 'plugin.b', id: 'lyrics-b'}, allowBuiltIn: true})
    recorder.assert(
      'plugin A selected chart and lyric providers are live before rollback',
      allOf(
        snapshotA.ids.length === 1,
        snapshotB.ids.length === 1,
        sessionA.read('selectedSource', handleA) === 'plugin.a',
        selectionA.status === 'selected',
        selectionA.provider.provider === 'plugin.a',
        contentDispatches.some(item => item.plugin === 'plugin.a' && item.method === 'browse')
      ),
      {
        snapshotA: snapshotA.ids,
        snapshotB: snapshotB.ids,
        selection: selectionA.provider?.provider ?? selectionA.status
      }
    )

    const disabled = await product.usePluginStore.getState().setEnabled('plugin.a', false)
    const afterDisable = product.usePluginStore.getState().snapshot
    const activeAfterDisable = activeExtensionsFromStore(product, afterDisable)
    contentRegistry.reconcile(activeAfterDisable)
    const providerARejectedAfterDisable = probeSourceAvailability(contentRegistry, 'plugin.a')
    const providerBAfterDisable = contentRegistry.forPlugin('plugin.b')
    const remainingLyricProviders = lyricRegistry.sync(activeAfterDisable)
    const lyricAResolveAfterDisable = lyricRegistry.resolve({kind: 'plugin', key: registrationA.key, plugin: registrationA.plugin, providerId: registrationA.id, title: registrationA.title, registrationId: registrationA.registrationId})
    const lyricAChoiceAfterDisable = host.selectCapabilityProvider(remainingLyricProviders.map(toCapabilityDescriptor), {preference: preferenceA, defaultProvider: {provider: 'plugin.b', id: 'lyrics-b'}, allowBuiltIn: true})
    sessionA.stop()
    host.disposeHostedState(sessionA, {send() {}, broadcast() {}, run: async () => null, contentProviders: contentRegistry, installed: () => activeAfterDisable, isInstalled: id => activeAfterDisable.some(item => item.manifest.id === id)})
    const handleAAfterDisable = errorCodeOf(() => sessionA.read('selectedSource', handleA))
    const directoryAPagingAfterDisable = await directoryA.more(snapshotA).then(
      () => false,
      error => error?.code === 'stale_context'
    )
    recorder.assert(
      'disabling plugin A immediately invalidates its providers, directory and handles without touching plugin B',
      allOf(
        disabled,
        afterDisable.installed.find(row => row.id === 'plugin.a')?.enabled === false,
        sourceA.signal.aborted === true,
        providerARejectedAfterDisable.rejected,
        providerBAfterDisable === sourceB,
        sourceB.signal.aborted === false,
        errorCodeOf(() => directoryA.current) === 'stale_context',
        directoryAPagingAfterDisable,
        handleAAfterDisable === 'cancelled',
        sessionB.read('selectedSource', handleB) === 'plugin.b',
        lyricAResolveAfterDisable.status === 'unavailable',
        lyricAChoiceAfterDisable.status === 'unavailable',
        remainingLyricProviders.length === 1,
        remainingLyricProviders[0].plugin === 'plugin.b'
      ),
      {
        providerARejectedAfterDisable,
        sourceAaborted: sourceA.signal.aborted,
        sourceBaborted: sourceB.signal.aborted,
        handleAAfterDisable,
        lyricAResolve: lyricAResolveAfterDisable.status,
        lyricAChoice: lyricAChoiceAfterDisable.status,
        remainingLyricProviders: remainingLyricProviders.map(provider => provider.plugin)
      }
    )

    const uninstalled = await product.usePluginStore.getState().uninstall('plugin.a', true)
    const afterUninstall = product.usePluginStore.getState().snapshot
    const activeAfterUninstall = activeExtensionsFromStore(product, afterUninstall)
    contentRegistry.reconcile(activeAfterUninstall)
    const providerARejectedAfterUninstall = probeSourceAvailability(contentRegistry, 'plugin.a')
    const builtinSelection = host.selectCapabilityProvider([], {preference: {kind: 'builtin'}, allowBuiltIn: true})
    const defaultStatus = runtimeModule.defaultStartupBootStatus()
    const recoveryStatus = {...defaultStatus, recoveryRequired: true, databaseOk: false, code: 'database_open_failed', safeMode: true}
    const recoveryMode = runtimeModule.resolveBootMode({search: '', status: recoveryStatus})
    const recoverySummary = runtimeModule.buildRecoverySummary(recoveryStatus, [])
    const recoveryProfile = runtimeModule.installRuntimeProfile('recovery', {}, {installers: {}})
    recoveryProfile.stop()
    const builtIn = await runBuiltInPlaybackStep(playerModules, cleanups)
    const recoveryAvailable = allOf(recoveryMode === 'recovery', recoveryProfile.faults.length === 0, recoverySummary.includes('插件安全模式'))
    const builtinAvailable = allOf(builtinSelection.status === 'builtin', builtIn.played.length === 1, builtIn.errors.length === 0)

    // Real queue recovery logic: legacyQueue + QueueJournal migration + restoreLegacyPlayer.
    const key = 'resonance-player-v1'
    const queueTransport = createRollbackQueueTransport(directory, legacySnapshot)
    const legacyQueueSnapshot = JSON.parse(await readFile(join(directory, 'queue/legacy-snapshot.json'), 'utf8'))
    const queueModel = product.legacyQueue(legacyQueueSnapshot.state)
    const queueJournal = new product.QueueJournal(queueTransport, new product.QueueIndex())
    const migrated = await queueJournal.read(key, legacyQueueSnapshot)
    await queueJournal.settled()
    const restoredBackup = await product.restoreLegacyPlayer(key, true, queueTransport)
    const recoveredTrackIds = product.readyTracks(queueModel).map(track => track.id)
    const recoveredCurrentTrack = queueModel.entries.find(row => row.queueEntryId === queueModel.current)?.track?.id ?? null
    const migratedTrackIds = migratedTrackIdsOf(migrated)
    const restoredFromLocalStorage = JSON.parse(localStorageData.get(key))
    const queueRecoverable = allOf(
      queueModel.queueId === legacySnapshot.state.queueId,
      recoveredTrackIds.join('|') === baseline.queueTrackIds.join('|'),
      recoveredCurrentTrack === baseline.queueCurrent,
      migratedTrackIds.join('|') === baseline.queueTrackIds.join('|'),
      restoredBackup,
      restoredFromLocalStorage?.state?.queue?.[0]?.id === trackOne.id
    )
    const pluginArchiveHash = await readHash('detached/plugin.a/private-config.bin')
    const activePluginARemoved = (await readHash('plugins/plugin.a/private-config.bin')) === null
    const pluginBHash = await readHash('plugins/plugin.b/private-config.bin')
    const userSettingsHash = await readHash('user/settings.json')
    const playlistHash = await readHash('library/playlists.json')
    const builtinDefaultsHash = await readHash('builtin/defaults.json')
    const queueSnapshotHash = await readHash('queue/legacy-snapshot.json')
    const after = {
      queueTrackIds: recoveredTrackIds,
      queueCurrent: recoveredCurrentTrack,
      queueSnapshotHash,
      playlistHash,
      pluginBHash,
      userSettingsHash,
      builtinDefaultsHash,
      pluginAArchived: allOf(activePluginARemoved, pluginArchiveHash !== null),
      pluginAArchiveHash: pluginArchiveHash,
      builtinAvailable,
      recoveryAvailable
    }
    const violations = rollbackDamageViolations(baseline, after)
    const queueSnapshotLost = anyOf(after.queueTrackIds.join('|') !== baseline.queueTrackIds.join('|'), after.queueCurrent !== baseline.queueCurrent, queueSnapshotHash !== baseline.queueSnapshotHash)
    const confirmedUserDataLoss = [
      queueSnapshotLost,
      !queueRecoverable,
      after.playlistHash !== baseline.playlistHash,
      after.userSettingsHash !== baseline.userSettingsHash,
      after.pluginBHash !== baseline.pluginBHash,
      after.builtinDefaultsHash !== baseline.builtinDefaultsHash,
      allOf(!after.pluginAArchived, after.pluginAArchiveHash !== baseline.pluginAHash)
    ].filter(Boolean).length
    const queueTamperViolations = rollbackDamageViolations(baseline, {...after, queueTrackIds: after.queueTrackIds.slice(0, -1)})
    const pluginBTamperViolations = rollbackDamageViolations(baseline, {...after, pluginBHash: sha256(Buffer.from('corrupted-plugin-b-config'))})

    recorder.assert(
      'uninstall plugin A through usePluginStore archives only its private config and removes its live providers',
      allOf(uninstalled, afterUninstall?.installed.length === 1, afterUninstall.installed[0].id === 'plugin.b', providerARejectedAfterUninstall.rejected, activePluginARemoved, pluginArchiveHash === baseline.pluginAHash),
      {
        installedAfter: afterUninstall?.installed?.map(row => row.id),
        providerARejectedAfterUninstall,
        activePluginARemoved,
        pluginArchiveHash
      }
    )
    recorder.assert('plugin B private config and providers remain intact', allOf(pluginBHash === baseline.pluginBHash, contentRegistry.forPlugin('plugin.b') === sourceB, !sourceB.signal.aborted, sessionB.read('selectedSource', handleB) === 'plugin.b'), {pluginBHash, expected: baseline.pluginBHash})
    recorder.assert('confirmedUserDataLoss === 0', allOf(confirmedUserDataLoss === 0, violations.length === 0), {confirmedUserDataLoss, violations, after, baseline})
    recorder.assert('local queue snapshot is recoverable through real legacyQueue and QueueJournal logic', allOf(queueRecoverable, after.queueSnapshotHash === baseline.queueSnapshotHash, after.playlistHash === baseline.playlistHash), {queueRecoverable, migratedTrackIds, recoveredTrackIds})
    recorder.assert('user configuration and built-in defaults remain byte-level intact', allOf(after.userSettingsHash === baseline.userSettingsHash, after.builtinDefaultsHash === baseline.builtinDefaultsHash))
    recorder.assert('built-in selection and recovery entry remain available after unloading plugin A', allOf(builtinAvailable, recoveryAvailable), {builtinSelection: builtinSelection.status, recoveryMode, builtinPlayed: builtIn.played.length, recoveryFaults: recoveryProfile.faults.length})
    recorder.assert('negative: destroying protected queue snapshot is detected', queueTamperViolations.includes('protected_local_queue_changed'), {queueTamperViolations})
    recorder.assert('negative: deleting or overwriting plugin B config is detected', pluginBTamperViolations.includes('plugin_b_private_config_changed'), {pluginBTamperViolations})
    const nodePassed = recorder.assertions.filter(assertion => assertion.label !== RUST_HOST_ASSERTION_LABEL).every(assertion => assertion.passed === true)
    return finishCheck(recorder, {
      nodePassed,
      confirmedUserDataLoss,
      pluginBIntact: after.pluginBHash === baseline.pluginBHash,
      queueRecoverable,
      builtinDefaultsRecoverable: allOf(after.builtinDefaultsHash === baseline.builtinDefaultsHash, builtinAvailable),
      userConfigIntact: after.userSettingsHash === baseline.userSettingsHash,
      pluginAConfigArchived: after.pluginAArchived,
      pluginAActiveRemoved: activePluginARemoved,
      pluginBProviderIntact: allOf(contentRegistry.forPlugin('plugin.b') === sourceB, !sourceB.signal.aborted),
      pluginAProviderInvalidated: allOf(sourceA.signal.aborted === true, providerARejectedAfterDisable.rejected, providerARejectedAfterUninstall.rejected),
      builtinAvailable,
      recoveryAvailable,
      rustHostTests: rustTests,
      rustHostVerification,
      rustHostVerificationReason,
      nativeHostVerified: rustHostVerification === 'passed',
      tamperDetection: {
        queueTamperDetected: queueTamperViolations.includes('protected_local_queue_changed'),
        pluginBTamperDetected: pluginBTamperViolations.includes('plugin_b_private_config_changed'),
        violations
      }
    })
  } catch (error) {
    recorder.assert('rollback drill completed', false, {error: error instanceof Error ? error.message : String(error)})
    return finishCheck(recorder, {
      nodePassed: false,
      confirmedUserDataLoss: null,
      pluginBIntact: false,
      queueRecoverable: false,
      builtinDefaultsRecoverable: false,
      rustHostTests: rustTests,
      rustHostVerification,
      rustHostVerificationReason,
      nativeHostVerified: rustHostVerification === 'passed'
    })
  } finally {
    await cleanupRollbackDrill(cleanups, directory, previousGlobals)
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

let sampleInstanceCounter = 0

function moduleDataUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
}

function rewriteBareImports(source, replacements) {
  let rewritten = source
  for (const [specifier, url] of Object.entries(replacements)) {
    rewritten = rewritten.replaceAll(`'${specifier}'`, JSON.stringify(url)).replaceAll(`"${specifier}"`, JSON.stringify(url))
  }
  return rewritten
}

async function importPackagedModule(source, replacements) {
  return import(moduleDataUrl(rewriteBareImports(source, replacements)))
}

function collectStandardNodes(tree) {
  const nodes = []
  const visit = id => {
    const model = tree.model(id)
    const row = tree.row(id)
    if (model) nodes.push({id, component: model.component, props: model.props, actions: row?.actions ?? {}})
    for (const child of row?.children ?? []) visit(child)
  }
  for (const root of tree.roots) visit(root)
  return nodes
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function errorDetails(error) {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return {code: error.code, message: typeof error.message === 'string' && error.message ? error.message : '插件操作失败'}
  }
  if (error instanceof Error) return {code: 'internal', message: error.message}
  return {code: 'internal', message: String(error)}
}

function normalizeThrownError(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && typeof error.message === 'string') return error
  const details = errorDetails(error)
  return Object.assign(new Error(details.message), {code: details.code})
}

function formatHostError(entry) {
  return `${entry?.method ?? 'host'}: ${entry?.code ?? 'internal'}: ${entry?.message ?? '未知错误'}`
}

async function createSampleRuntime(rootDir, host, packed, hostState, options = {}) {
  const {manifest, digest} = packed
  const sdkUrl = pathToFileURL(join(rootDir, 'packages/plugin-sdk/sdk.mjs')).href
  const uiUrl = pathToFileURL(join(rootDir, 'packages/plugin-ui/index.mjs')).href
  const entryModule = await importPackagedModule(packed.mainSource, {'@bilimusic/plugin-sdk': sdkUrl})
  const uiModule = await importPackagedModule(packed.uiSource, {'@bilimusic/plugin-ui': uiUrl})
  const uiFactory = uiModule.default
  if (typeof entryModule.activate !== 'function') throw new Error('Packaged sample entry does not export activate(sdk)')
  if (typeof uiFactory !== 'function') throw new Error('Packaged sample standard UI does not export default view factory')
  const uiPackage = await import(uiUrl)
  uiPackage.element('Stack', {})

  const instance = `m5-r18-sample-${++sampleInstanceCounter}`
  const grants = manifest.permissions.map(({name, scope}) => ({name, ...(scope ? {scope} : {})}))
  const session = new host.PluginSession(instance, manifest, grants)
  const installed = [{manifest, digest, grants}]
  const playListCalls = []
  const playListFailures = []
  const hostErrors = []
  const extensionCalls = []
  const broadcastEvents = []
  const registrationErrors = []
  const registrationTasks = []
  const activeSubscriptions = new Set()
  const standardWorkers = new Map()
  const played = []
  const previousInvoke = hostState.invoke
  let sdkRuntime
  let appHandlers
  let requestSequence = 0
  let currentContext = {}
  let initialSource
  let closed = false
  let closing = false
  let sdkDisposed = false
  let unsubscribePlayback = () => {}

  function recordHostError(method, error, call, stage = 'handler') {
    if (closing) return
    const details = errorDetails(error)
    hostErrors.push({
      method,
      stage,
      request: call?.request ?? null,
      plugin: call?.plugin ?? manifest.id,
      code: details.code,
      message: details.message,
      context: call?.context && typeof call.context === 'object' ? {...call.context} : {}
    })
  }

  async function invokePlugin(method, payload) {
    if (!sdkRuntime) throw new PluginError('cancelled', '插件尚未启动')
    if (session.signal.aborted) throw new PluginError('cancelled', '插件已停止')
    const previous = currentContext
    currentContext = payload && typeof payload === 'object' && payload.context && typeof payload.context === 'object' ? payload.context : {}
    try {
      return decodeSdkValue(await sdkRuntime.dispatch(method, payload))
    } finally {
      currentContext = previous
    }
  }

  const contentRegistry = host.createContentRegistry(
    async (plugin, _kind, payload) => {
      if (plugin !== manifest.id) throw new PluginError('not_found', '未知插件')
      extensionCalls.push({
        plugin,
        method: payload?.method ?? null,
        contract: payload?.contract ?? null,
        id: payload?.id ?? null,
        directory: payload?.input?.directory ?? null,
        sourceEntryId: payload?.input?.sourceEntryId ?? null
      })
      return invokePlugin('extension', payload)
    },
    () => hostState.accountEpoch()
  )

  const ports = {
    send() {},
    broadcast(event) {
      broadcastEvents.push(event)
    },
    run: async (plugin, kind, payload) => {
      if (plugin !== manifest.id) throw new PluginError('not_found', '未知插件')
      return invokePlugin(kind, payload)
    },
    contentProviders: contentRegistry,
    installed: () => installed,
    isInstalled: id => id === manifest.id,
    sessionInstance: () => instance
  }

  async function routeHostCall(call) {
    const handler = appHandlers[call.method]
    if (!handler) {
      const error = new PluginError('unsupported', '当前环境未提供此插件接口')
      recordHostError(call.method, error, call)
      throw normalizeThrownError(error)
    }
    try {
      session.check()
      if (!call.method.startsWith('$')) {
        validateRequest(call.method, call.args)
        for (const permission of permissionsForCall(call.method, call.args)) session.grant(permission)
      }
      const result = await handler(session, call)
      session.check()
      return result ?? null
    } catch (error) {
      recordHostError(call.method, error, call)
      throw normalizeThrownError(error)
    }
  }

  async function hostRequest(method, args, options) {
    const postComplete = []
    const call = {
      request: `m5-sample-${++requestSequence}`,
      plugin: manifest.id,
      version: manifest.version,
      instance,
      method,
      args,
      context: currentContext && typeof currentContext === 'object' ? currentContext : {},
      manifest,
      grants,
      signal: options?.signal ?? session.signal,
      afterComplete(task) {
        if (typeof task === 'function') postComplete.push(task)
      }
    }
    let result
    try {
      result = await routeHostCall(call)
    } catch (error) {
      if (method === 'player.playList') {
        const details = errorDetails(error)
        playListFailures.push({args, code: details.code, message: details.message})
      }
      throw error
    }
    if (method === 'player.playList') playListCalls.push({args, result, context: {...call.context}})
    if (postComplete.length) {
      const tasks = postComplete.splice(0)
      setTimeout(() => {
        for (const task of tasks) {
          try {
            task()
          } catch (error) {
            recordHostError(method, error, call, 'afterComplete')
          }
        }
      }, 0)
    }
    return result
  }

  function notifyHost(method, args) {
    const task = hostRequest(method, args, {})
    registrationTasks.push(task)
    task.catch(error => registrationErrors.push(error))
    return task
  }

  const transport = {
    async request(method, encodedArgs, options) {
      const decoded = decodeSdkValue(encodedArgs)
      return hostRequest(method, Array.isArray(decoded) ? decoded : [], options)
    },
    register(kind, id, descriptor) {
      notifyHost('$register', [kind, id, descriptor ?? null])
      return () => {
        notifyHost('$unregister', [kind, id])
      }
    },
    subscribe(event) {
      notifyHost('$subscribe', [event])
      return () => {
        notifyHost('$unsubscribe', [event])
      }
    }
  }

  sdkRuntime = createSdk(transport)

  async function handleStandardView(args) {
    const {instance: targetInstance, page, message} = args
    if (targetInstance !== instance) throw new PluginError('stale_context', '插件实例已失效')
    const kind = message?.kind
    if (kind === 'open') {
      if (standardWorkers.has(page) || standardWorkers.size >= 4) throw new PluginError('busy', '标准页面已打开或超限')
      const handler = await uiFactory(page, message.value)
      if (typeof handler !== 'function') throw new PluginError('invalid_argument', '标准页面工厂未返回处理函数')
      standardWorkers.set(page, handler)
      return handler(message)
    }
    if (kind === 'close') {
      const handler = standardWorkers.get(page)
      if (!handler) throw new PluginError('stale_context', '标准页实例已失效')
      standardWorkers.delete(page)
      await handler(message)
      return null
    }
    const handler = standardWorkers.get(page)
    if (!handler) throw new PluginError('stale_context', '标准页实例已失效')
    return handler(message)
  }

  const viewDeclaration = manifest.contributes?.views?.find(item => item.renderer === 'standard')
  const gestureEvents = new Set(['press', 'select', 'menu', 'selectVideo', 'retry', 'refresh', 'submit', 'change'])
  async function handleStandardViewDispatch(args, message) {
    const action = typeof message.action === 'string' ? message.action : ''
    if (!/^[A-Za-z]\w*$/.test(action)) throw new PluginError('stale_context', '动作无效')
    const userInitiated = options.suppressViewGesture ? false : gestureEvents.has(message.event)
    return invokePlugin('view', {
      id: viewDeclaration?.registration ?? viewDeclaration?.id,
      action,
      payload: message.payload ?? null,
      window: args.page,
      context: {trigger: 'view', userInitiated, actionAt: Date.now(), view: args.page, sourceEntryId: message.entry}
    })
  }
  function bridgeHostCommand(command) {
    if (command === 'content_visibility') return {session: 'm5-acceptance', rules: []}
    if (command === 'extension_task_scope') return {partition: 'device', session: 'm5-acceptance'}
    if (command === 'listening_scope') return 'm5-acceptance'
    if (command === 'account_session') return 'm5-acceptance-account'
    return null
  }
  hostState.invoke = async (command, args) => {
    if (command !== 'extension_standard_view') return bridgeHostCommand(command)
    if (args.message?.kind === 'dispatch') return handleStandardViewDispatch(args, args.message)
    return handleStandardView(args)
  }

  const runtimeHandlers = {
    ...host.musicHandlers,
    ...host.createApplicationHandlers(ports),
    ...host.entryHandlers(contentRegistry, plugin => (plugin === manifest.id && !session.signal.aborted ? session : undefined))
  }
  runtimeHandlers['host.getInfo'] = async pluginSession => {
    pluginSession.check()
    const supportsQueue = Boolean(runtimeHandlers['player.playList'] && runtimeHandlers['player.getQueueEntries'])
    return {
      platform: 'macos',
      appVersion: '0.6.2',
      hostApiVersion: HOST_API_VERSION,
      locale: 'zh-CN',
      protocols: {
        ...HOST_CONTRACTS,
        'standard-ui': PROTOCOL_VERSIONS['standard-ui'],
        'standard-navigation': PROTOCOL_VERSIONS['standard-navigation'],
        ...(supportsQueue ? {'player.queue-entries': PROTOCOL_VERSIONS['player.queue-entries']} : {})
      },
      components: Object.keys(STANDARD_COMPONENTS),
      features: [...Object.keys(runtimeHandlers).filter(key => !key.startsWith('$')), ...STANDARD_UI_FEATURES],
      capabilities: {},
      limits: {fileChunkBytes: 512 * 1024, audioDurationMs: 15000}
    }
  }
  runtimeHandlers.$register = (pluginSession, call) => {
    const [kind, raw] = call.args
    if (kind === 'extension') return runtimeHandlers.$registerExtension(pluginSession, call)
    if (kind === 'command' && manifest.contributes?.commands?.some(item => item.id === raw)) return null
    if (kind === 'view' && manifest.contributes?.views?.some(item => item.id === raw)) return null
    throw new PluginError('permission_denied', '请先在插件清单中声明入口')
  }
  const baseUnregister = runtimeHandlers.$unregister
  runtimeHandlers.$unregister = (pluginSession, call) => {
    if (call.args[0] !== 'extension') return null
    return baseUnregister ? baseUnregister(pluginSession, call) : null
  }
  runtimeHandlers.$subscribe = (pluginSession, call) => {
    if (typeof call.args[0] === 'string') activeSubscriptions.add(`${instance}:${call.args[0]}`)
    return null
  }
  runtimeHandlers.$unsubscribe = (pluginSession, call) => {
    if (typeof call.args[0] === 'string') activeSubscriptions.delete(`${instance}:${call.args[0]}`)
    return null
  }
  appHandlers = runtimeHandlers

  unsubscribePlayback = host.usePlayerStore.subscribe((state, previous) => {
    const current = state.current
    if (!current) return
    if (state.status === 'playing' && (previous.status !== 'playing' || previous.current?.id !== current.id)) {
      played.push({
        id: current.id,
        title: current.title,
        bvid: current.source?.bvid ?? null,
        cid: current.source?.cid ?? null,
        page: current.source?.page ?? null
      })
    }
  })

  async function close() {
    if (closed) return
    closed = true
    closing = true
    unsubscribePlayback()
    unsubscribePlayback = () => {}
    for (const [page, handler] of [...standardWorkers]) {
      standardWorkers.delete(page)
      try {
        await handler({kind: 'close'})
      } catch {
        // Continue releasing remaining standard pages.
      }
    }
    session.stop()
    try {
      host.disposeHostedState(session, ports)
    } catch {
      // Continue releasing the hosted session state.
    }
    try {
      contentRegistry.clear()
    } catch {
      // Continue clearing the content registry.
    }
    if (sdkRuntime) {
      try {
        sdkRuntime.dispose()
        sdkDisposed = true
      } catch {
        // Continue restoring the bridge.
      }
    }
    await Promise.allSettled(registrationTasks)
    hostState.invoke = previousInvoke
  }

  function cleanupState() {
    return {
      closed,
      sessionAborted: session.signal.aborted,
      standardPages: host.useStandardPages.getState().pages.filter(page => page.session === session).length,
      standardWorkers: standardWorkers.size,
      activeSubscriptions: activeSubscriptions.size,
      invokeRestored: hostState.invoke === previousInvoke,
      sdkDisposed,
      contentSourceAborted: initialSource ? initialSource.signal.aborted : true
    }
  }

  try {
    try {
      await entryModule.activate(sdkRuntime.sdk)
    } catch (error) {
      throw new Error(`Sample activate(sdk) failed: ${error instanceof Error ? error.message : String(error)}`, {cause: error})
    }
    await Promise.allSettled(registrationTasks)
    if (registrationErrors.length) {
      const error = registrationErrors[0]
      throw new Error(`Sample provider registration failed: ${error instanceof Error ? error.message : String(error)}`, {cause: error})
    }
    contentRegistry.reconcile(installed)
    initialSource = contentRegistry.forPlugin(manifest.id)
  } catch (error) {
    await close()
    const wrapped = error instanceof Error ? error : new Error(String(error))
    wrapped.m5Cleanup = cleanupState()
    throw wrapped
  }

  const dynamicProviders = host.dynamicProviderRecords(host.providerScope(ports))
  const providerContracts = dynamicProviders.map(provider => provider.contract).sort(compareText)

  return {
    manifest,
    archive: packed.archive,
    digest,
    instance,
    session,
    grants,
    contentRegistry,
    ports,
    playListCalls,
    playListFailures,
    hostErrors,
    extensionCalls,
    broadcastEvents,
    providerContracts,
    played,
    audioPlayLog: hostState.audioPlayLog ?? [],
    directoryName: 'r18-sample-chart',
    invokePlugin,
    async openDirectory() {
      const owner = contentRegistry.forPlugin(manifest.id)
      return owner.open({directory: 'r18-sample-chart'})
    },
    get engine() {
      return host.entryPlayer
    },
    get store() {
      return host.usePlayerStore
    },
    get providerSource() {
      return initialSource
    },
    close,
    cleanupState
  }
}

async function runManualReplacementStep(runtime, resolveCount, recorder) {
  const engine = runtime.engine
  const manualTrack = {
    id: 'bilibili:BV1MANUAL001:900001',
    title: '手动替换视频版本',
    artist: '样本歌手乙',
    durationSeconds: 188,
    liked: false,
    source: {provider: 'bilibili', bvid: 'BV1MANUAL001', cid: 900001, page: 1}
  }
  const initialQueue = engine.queue
  const manualRowBefore = initialQueue.entries.find(row => row.sourceEntryId === 'sample-2') ?? initialQueue.entries[1]
  const indexBefore = initialQueue.entries.findIndex(row => row.queueEntryId === manualRowBefore.queueEntryId)
  const before = {
    queueId: initialQueue.queueId,
    queueEntryId: manualRowBefore.queueEntryId,
    sourceEntryId: manualRowBefore.sourceEntryId,
    index: indexBefore,
    manual: Boolean(manualRowBefore.manual),
    trackId: manualRowBefore.track?.id ?? null,
    resolveCalls: resolveCount(),
    playedCount: runtime.played.length,
    lastPlayedId: runtime.played.at(-1)?.id ?? null
  }
  engine.rebind(before.queueId, manualRowBefore.queueEntryId, manualTrack, true)
  const reboundRow = engine.queue.entries.find(row => row.queueEntryId === manualRowBefore.queueEntryId)
  await engine.select(manualRowBefore.queueEntryId)
  await waitFor(() => runtime.played.length > before.playedCount && runtime.played.at(-1)?.id === manualTrack.id, 'manual replacement playback on the button-created queue')
  const afterQueue = engine.queue
  const afterRow = afterQueue.entries.find(row => row.queueEntryId === manualRowBefore.queueEntryId)
  const after = {
    queueId: afterQueue.queueId,
    queueEntryId: afterRow?.queueEntryId ?? null,
    sourceEntryId: afterRow?.sourceEntryId ?? null,
    index: afterQueue.entries.findIndex(row => row.queueEntryId === afterRow?.queueEntryId),
    manual: afterRow?.manual === true,
    trackId: afterRow?.track?.id ?? null,
    resolveCalls: resolveCount(),
    playedCount: runtime.played.length,
    lastPlayedId: runtime.played.at(-1)?.id ?? null
  }
  const sameQueueIdentity = before.queueId === after.queueId && before.queueEntryId === after.queueEntryId && after.queueId === engine.queue.queueId
  recorder.assert('manual replacement keeps the button-created queue and entry identity', sameQueueIdentity, {before, after, rebindManual: reboundRow?.manual === true})
  const manualPrecedence = after.manual === true && after.trackId === manualTrack.id && after.lastPlayedId === manualTrack.id && after.resolveCalls === before.resolveCalls
  recorder.assert('manual video binding takes precedence over automatic resolution', manualPrecedence, {
    playedId: after.lastPlayedId,
    resolveCallsBeforeManualSelect: before.resolveCalls,
    resolveCalls: after.resolveCalls,
    manualRow: afterRow && {manual: afterRow.manual, trackId: afterRow.track?.id}
  })
  return {
    manualRow: {queueEntryId: after.queueEntryId, sourceEntryId: after.sourceEntryId},
    manualTrack,
    before,
    after,
    resolveDelta: after.resolveCalls - before.resolveCalls
  }
}

async function runQueueAdvanceStep(runtime, resolveCount, manual, expected, recorder) {
  const engine = runtime.engine
  const thirdTrackId = `bilibili:${expected.thirdBvid}:${expected.thirdCid}`
  const beforeQueue = engine.queue
  const beforeIndex = beforeQueue.entries.findIndex(row => row.queueEntryId === beforeQueue.current)
  const before = {
    queueId: beforeQueue.queueId,
    queueEntryId: beforeQueue.current,
    sourceEntryId: beforeQueue.entries[beforeIndex]?.sourceEntryId ?? null,
    index: beforeIndex,
    resolveCalls: resolveCount(),
    playedCount: runtime.played.length,
    lastPlayedId: runtime.played.at(-1)?.id ?? null
  }
  await engine.advance(1, true)
  await waitFor(() => runtime.played.length > before.playedCount && runtime.played.at(-1)?.id === thirdTrackId, 'queue next via engine.advance')
  const nextQueue = engine.queue
  const nextIndex = nextQueue.entries.findIndex(row => row.queueEntryId === nextQueue.current)
  const nextRow = nextQueue.entries[nextIndex]
  const nextPlayedId = runtime.played.at(-1)?.id ?? null
  const resolveAfterNext = resolveCount()
  await engine.advance(-1, true)
  await waitFor(() => runtime.played.at(-1)?.id === manual.manualTrack.id && runtime.engine.queue.current === manual.manualRow.queueEntryId, 'queue previous via engine.advance')
  const returnedQueue = engine.queue
  const returnedIndex = returnedQueue.entries.findIndex(row => row.queueEntryId === returnedQueue.current)
  const returnedRow = returnedQueue.entries[returnedIndex]
  const resolveAfterReturn = resolveCount()
  const next = {
    queueId: nextQueue.queueId,
    queueEntryId: nextRow?.queueEntryId ?? null,
    sourceEntryId: nextRow?.sourceEntryId ?? null,
    index: nextIndex,
    playedId: nextPlayedId,
    resolveCalls: resolveAfterNext,
    resolveDelta: resolveAfterNext - before.resolveCalls
  }
  const previous = {
    queueId: returnedQueue.queueId,
    queueEntryId: returnedRow?.queueEntryId ?? null,
    sourceEntryId: returnedRow?.sourceEntryId ?? null,
    index: returnedIndex,
    manual: returnedRow?.manual === true,
    trackId: returnedRow?.track?.id ?? null,
    playedId: runtime.played.at(-1)?.id ?? null,
    resolveCalls: resolveAfterReturn,
    resolveDelta: resolveAfterReturn - resolveAfterNext
  }
  const singleStepNext = nextQueue.queueId === before.queueId && nextQueue.queueId === manual.after.queueId && nextIndex === 2 && nextRow?.sourceEntryId === 'sample-3' && nextPlayedId === thirdTrackId && resolveAfterNext - before.resolveCalls === 1
  const returnPreservesManual =
    returnedQueue.queueId === before.queueId &&
    returnedQueue.queueId === manual.after.queueId &&
    returnedIndex === 1 &&
    returnedRow?.queueEntryId === manual.manualRow.queueEntryId &&
    returnedRow?.sourceEntryId === manual.manualRow.sourceEntryId &&
    returnedRow?.manual === true &&
    returnedRow?.track?.id === manual.manualTrack.id &&
    runtime.played.at(-1)?.id === manual.manualTrack.id &&
    resolveAfterReturn === resolveAfterNext
  const methodNote = '队列前后切换（engine.advance）；真实锁屏/系统媒体键联动仍待真机验证'
  recorder.assert('queue next via engine.advance advances exactly one track', singleStepNext, {method: 'engine.advance', methodNote, before, next})
  recorder.assert('queue previous via engine.advance preserves manual video binding', returnPreservesManual, {
    method: 'engine.advance',
    methodNote,
    before,
    next,
    previous
  })
  return {method: 'engine.advance', methodNote, queueId: before.queueId, before, next, previous, singleStepNext, returnPreservesManual}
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

async function runDisabledExtensionsStep(host, playerModules, runtimeModule, hostState, runtime, lyricRegistry, getEpoch, recorder, cleanups) {
  const contentRegistry = runtime.contentRegistry
  const sampleManifest = runtime.manifest
  const sampleGrants = runtime.grants
  contentRegistry.reconcile([{manifest: sampleManifest, digest: runtime.digest, grants: sampleGrants}])
  const beforeDisable = probeSourceAvailability(contentRegistry, sampleManifest.id)
  contentRegistry.reconcile([])
  const afterDisable = probeSourceAvailability(contentRegistry, sampleManifest.id)
  runtime.session.stop()
  host.disposeHostedState(runtime.session, runtime.ports)
  const remainingStandardPages = host.useStandardPages.getState().pages.filter(page => page.session === runtime.session).length
  lyricRegistry.sync([])
  const builtinChoice = host.selectCapabilityProvider([], {preference: {kind: 'builtin'}, allowBuiltIn: true})
  const builtIn = await runBuiltInPlaybackStep(playerModules, cleanups)
  const runtimeCheck = await evaluateRuntimeWithoutPlugins(runtimeModule, hostState)
  recorder.assert('sample extension disabled and removed cleanly', beforeDisable.available && afterDisable.rejected && builtinChoice.status === 'builtin' && runtime.session.signal.aborted && remainingStandardPages === 0, {
    sourceAvailableBeforeDisable: beforeDisable.available,
    sourceRejectedAfterDisable: afterDisable.rejected,
    builtinChoice: builtinChoice.status,
    sessionAborted: runtime.session.signal.aborted,
    remainingStandardPages
  })
  recorder.assert('built-in playback remains available after disabling extensions', builtIn.played.length === 1 && builtIn.played[0].id === builtIn.builtInTrack.id && builtIn.errors.length === 0, {
    played: builtIn.played.map(track => track.id),
    errors: builtIn.errors.map(error => String(error?.message ?? error))
  })
  recorder.assert('recovery entry remains available after disabling extensions', runtimeCheck.recoveringOk && runtimeCheck.safeModeOk && runtimeCheck.recoveryModules.length === 0, {recoveryModules: runtimeCheck.recoveryModules, safeModeEnabled: runtimeCheck.safeModeEnabled})
  return {
    sourceRejectedAfterDisable: afterDisable.rejected,
    builtInPlaybackAvailable: builtIn.played.length === 1,
    recoveryEntryAvailable: runtimeCheck.recoveringOk,
    standardPagesClosed: remainingStandardPages === 0
  }
}

async function waitForStandardAction(predicate, page, runtime, label, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    if (runtime.hostErrors.length) throw new Error(`standard page action failed: ${formatHostError(runtime.hostErrors.at(-1))}`)
    if (page.status.getState().error) throw new Error(`standard page action failed: ${runtime.hostErrors.length ? formatHostError(runtime.hostErrors.at(-1)) : 'page status error'}`)
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function summarizeQueue(queue) {
  if (!queue) return null
  return {
    queueId: queue.queueId,
    revision: queue.revision,
    current: queue.current,
    entries: queue.entries.map((row, index) => ({
      index,
      queueEntryId: row.queueEntryId,
      sourceEntryId: row.sourceEntryId,
      sourceId: row.sourceId ?? null,
      title: row.content?.title ?? row.track?.title ?? null,
      status: row.status,
      manual: Boolean(row.manual),
      trackId: row.track?.id ?? null,
      trackBvid: row.track?.source?.bvid ?? null
    }))
  }
}

async function openSampleStandardPage(host, runtime, expected, recorder) {
  const pagesBeforeOpen = host.useStandardPages.getState().pages.length
  const openedPageId = await runtime.invokePlugin('command', {id: 'open', args: null, context: {trigger: 'menu', userInitiated: true, actionAt: Date.now()}})
  const page = await waitFor(() => {
    const candidate = host.useStandardPages.getState().pages.find(item => item.session === runtime.session && item.id === openedPageId)
    if (!candidate) return undefined
    const state = candidate.status.getState()
    if (state.error) throw new Error('standard page rendering failed')
    if (candidate.runtime.tree.roots.length > 0 && state.loading === false) return candidate
    return undefined
  }, 'sample standard page render')
  const nodes = collectStandardNodes(page.runtime.tree)
  const heading = nodes.find(node => node.component === 'Text' && node.props.value === expected.heading)
  const summary = nodes.find(node => node.component === 'Text' && node.props.value === expected.readySummary)
  const trackList = nodes.find(node => node.component === 'TrackList' && node.props.snapshot === 'r18-sample-chart' && node.props.ranked === true)
  const refreshButton = nodes.find(node => node.component === 'Button' && node.props.label === '刷新榜单')
  const playButton = nodes.find(node => node.component === 'Button' && node.props.label === '播放第一首')
  recorder.assert(
    'sdk.commands.bind open executes host views.open and renders packaged ui.js standard page',
    host.useStandardPages.getState().pages.length === pagesBeforeOpen + 1 && typeof openedPageId === 'string' && Boolean(heading) && Boolean(summary) && Boolean(trackList) && Boolean(refreshButton) && Boolean(playButton),
    {openedPageId, nodeCount: nodes.length, components: nodes.map(node => node.component)}
  )
  await page.event(refreshButton.id, 'press')
  await waitFor(() => !page.status.getState().error && collectStandardNodes(page.runtime.tree).some(node => node.component === 'Text' && node.props.value === expected.refreshedSummary), 'standard page refresh update')
  recorder.assert('standard page refresh event invokes sdk.views.handle and updates rendered state', !page.status.getState().error && collectStandardNodes(page.runtime.tree).some(node => node.component === 'Text' && node.props.value === expected.refreshedSummary), {
    pageError: page.status.getState().error,
    summary: expected.refreshedSummary
  })
  return page
}

async function clickStandardPagePlay(page, runtime, expected, recorder) {
  const playNode = collectStandardNodes(page.runtime.tree).find(node => node.component === 'Button' && node.props.label === '播放第一首')
  await page.event(playNode.id, 'press')
  try {
    await waitForStandardAction(
      () => {
        const updated = collectStandardNodes(page.runtime.tree).some(node => node.component === 'Text' && node.props.value === expected.playPrompt)
        return updated && runtime.playListCalls.length >= 1
      },
      page,
      runtime,
      'standard page play update'
    )
  } catch (error) {
    recorder.assert('standard page play event invokes real entryHandlers player.playList and returns the actual EntryPlayer queue', false, {
      error: errorMessage(error),
      hostErrors: runtime.hostErrors.map(entry => ({...entry})),
      pageError: page.status.getState().error
    })
    throw error
  }
}

async function captureAndAssertButtonQueue(runtime, page, expected, initialSnapshot, videoRequests, firstTrackId, resolveCalls, resolveRequests, recorder) {
  await waitFor(() => {
    const queue = runtime.engine.queue
    const current = queue?.entries.find(row => row.queueEntryId === queue.current)
    return runtime.playListCalls.length === 1 && runtime.played.length >= 1 && queue?.entries.length === 3 && current?.status === 'ready'
  }, 'button-created queue playback')
  const rawPosition = runtime.playListCalls[0].result
  const position = validateProtocolPayload('QueuePosition', rawPosition)
  const queue = runtime.engine.queue
  const currentRow = queue.entries.find(row => row.queueEntryId === queue.current)
  const queueEntries = queue.entries.map((row, index) => ({
    index,
    queueEntryId: row.queueEntryId,
    sourceEntryId: row.sourceEntryId,
    title: row.content?.title ?? row.track?.title ?? null,
    status: row.status,
    manual: Boolean(row.manual),
    trackId: row.track?.id ?? null,
    trackBvid: row.track?.source?.bvid ?? null
  }))
  const firstPlayed = runtime.played[0] ?? null
  const resolveBeforeQueue = resolveRequests()
  const queueFromButton = {
    position: rawPosition,
    queueId: queue.queueId,
    queueEntryId: currentRow?.queueEntryId ?? null,
    sourceEntryId: currentRow?.sourceEntryId ?? null,
    queueEntryIds: queue.entries.map(row => row.queueEntryId),
    sourceEntryIds: queue.entries.map(row => row.sourceEntryId),
    titles: queue.entries.map((row, index) => row.content?.title ?? row.track?.title ?? `#${index + 1}`),
    entries: queueEntries,
    queueIdMatchesStore: runtime.store.getState().occurrences?.queueId === queue.queueId,
    playedTracks: runtime.played.map(track => ({...track})),
    resolveRequests: resolveBeforeQueue.map(call => ({...call})),
    videoDetailRequests: [...videoRequests]
  }
  const queueIdentityMatches = position.queueId === queue.queueId && position.current === queue.current && runtime.store.getState().occurrences?.queueId === queue.queueId && runtime.engine.queue.queueId === position.queueId
  recorder.assert('standard page play event invokes real entryHandlers player.playList and returns the actual EntryPlayer queue', queueIdentityMatches && runtime.playListCalls.length === 1, {
    position: rawPosition,
    queueId: queue.queueId,
    engineQueue: summarizeQueue(queue),
    storeQueueId: runtime.store.getState().occurrences?.queueId ?? null,
    playListCalls: runtime.playListCalls.length,
    playListFailures: runtime.playListFailures,
    hostErrors: runtime.hostErrors.map(entry => ({...entry})),
    pageError: page.status.getState().error
  })
  const queueOrderMatches =
    queue.entries.map(row => row.sourceEntryId).join(',') === initialSnapshot.ids.join(',') &&
    new Set(queue.entries.map(row => row.queueEntryId)).size === queue.entries.length &&
    currentRow?.sourceEntryId === 'sample-1' &&
    currentRow?.queueEntryId === position.current &&
    queue.entries[0]?.content?.title === expected.firstTitle
  recorder.assert('button-created queue keeps snapshot order, first item and sourceEntryId/queueEntryId', queueOrderMatches, {
    queueEntryIds: queue.entries.map(row => row.queueEntryId),
    sourceEntryIds: queue.entries.map(row => row.sourceEntryId),
    titles: queueEntries.map(row => row.title),
    position: rawPosition,
    expected
  })
  const initialResolveOk =
    resolveCalls() === 1 &&
    resolveBeforeQueue.length === 1 &&
    resolveBeforeQueue[0].sourceEntryId === 'sample-1' &&
    videoRequests.includes(expected.firstBvid) &&
    currentRow?.track?.id === firstTrackId &&
    currentRow?.track?.source?.bvid === expected.firstBvid &&
    firstPlayed?.id === firstTrackId &&
    firstPlayed?.bvid === expected.firstBvid
  recorder.assert('first track resolves through registered resolve provider with the expected candidate video', initialResolveOk, {
    resolveCalls: resolveCalls(),
    resolveRequests: resolveRequests(),
    videoDetailRequests: videoRequests,
    currentTrack: currentRow?.track ? {id: currentRow.track.id, bvid: currentRow.track.source?.bvid} : null,
    firstPlayed,
    expected
  })
  const audioLog = runtime.audioPlayLog.map(entry => ({...entry}))
  const playbackOk = runtime.store.getState().current?.id === firstTrackId && runtime.store.getState().status === 'playing' && audioLog.some(entry => entry.src.includes(encodeURIComponent(firstTrackId)))
  recorder.assert('real usePlayerStore and replaced audio output play the queued track', playbackOk, {
    storeCurrent: runtime.store.getState().current?.id ?? null,
    storeStatus: runtime.store.getState().status,
    audioPlayLog: audioLog,
    firstTrackId
  })
  return queueFromButton
}

const ACCEPTANCE_SUBSTITUTION_BOUNDARY = Object.freeze([
  '真实路径：样本打包/解包、SDK/UI 模块加载、生产 workspace/context/contentProviders/standardPages、生产 entryHandlers、生产 usePlayerStore/entryPlayer/EntryPlayer/queueJournal 与内容列表播放适配',
  '音频设备输出：替换 globalThis.Audio，仅记录实际播放调用并触发 media 事件',
  '网络与媒体回复：替换 desktopApi.getVideoParts、getTrackPlaybackPlan/configureLoudnessMode、playlistImport/mediaSources 等外部读取',
  '系统桥接：替换 Tauri invoke/event/dialog、标准页 UI worker 桥接、accountEpoch；内容可见性通过 content_visibility 回复空规则',
  '时间：使用真实 Date/setTimeout，仅以等待条件推进异步完成，不伪造时钟'
])

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function prepareSampleExpectations(options) {
  const videoDetails = options.videoDetails ?? {}
  const expected = {
    heading: '独立替换样本',
    readySummary: '静态榜单已就绪',
    refreshedSummary: '已刷新 3 首曲目',
    firstTitle: '独立样本 第一首',
    thirdTitle: '独立样本 第三首',
    firstBvid: 'BV1r18samp01',
    thirdBvid: 'BV1r18samp03',
    playPrompt: '已交给播放器：sample-1',
    ...(options.sampleExpectations ?? {})
  }
  const cidFor = bvid => videoDetails[bvid]?.cid ?? 1
  expected.thirdCid = cidFor(expected.thirdBvid)
  return {videoDetails, expected, firstTrackId: `bilibili:${expected.firstBvid}:${cidFor(expected.firstBvid)}`}
}

function installVideoDetailResponder(hostState, videoDetails, videoRequests) {
  hostState.getVideoParts = bvid => {
    videoRequests.push(bvid)
    const spec = videoDetails[bvid] ?? {}
    const cid = spec.cid ?? 1
    const page = spec.page ?? 1
    return {
      bvid,
      aid: spec.aid ?? 1,
      title: spec.title ?? `样本视频 ${bvid}`,
      coverUrl: '',
      uploaderId: spec.uploaderId ?? 1,
      uploaderName: spec.uploaderName ?? '样本UP',
      parts: [{cid, page, title: spec.partTitle ?? '正片', durationSeconds: spec.durationSeconds ?? 120, coverUrl: ''}],
      publishedAt: 0,
      playCount: 0
    }
  }
}

async function runEndToEndCleanups(cleanups) {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch {
      // Continue releasing the rest of the end-to-end resources.
    }
  }
}

function recordCleanupResult(cleanupReport, recorder, extra) {
  if (!cleanupReport) return extra
  const clean =
    cleanupReport.closed === true && cleanupReport.sessionAborted === true && cleanupReport.standardPages === 0 && cleanupReport.standardWorkers === 0 && cleanupReport.activeSubscriptions === 0 && cleanupReport.invokeRestored === true && cleanupReport.sdkDisposed === true && cleanupReport.contentSourceAborted === true
  recorder.assert('end-to-end session, standard page, subscriptions and globals are released without leaks', clean, cleanupReport)
  return {...extra, cleanup: cleanupReport}
}

function collectEndToEndRuntimeDiagnostics(extra, runtime, videoRequests) {
  if (!runtime) return extra
  return {
    ...extra,
    hostErrors: runtime.hostErrors.map(entry => ({...entry})),
    playListFailures: [...runtime.playListFailures],
    playListCalls: runtime.playListCalls.length,
    acceptedPlayListCalls: runtime.playListCalls.length,
    playedTracks: runtime.played.map(track => ({...track})),
    audioPlayLog: runtime.audioPlayLog.map(entry => ({...entry})),
    extensionRequests: runtime.extensionCalls.map(call => ({...call})),
    videoDetailRequests: [...videoRequests]
  }
}

async function evaluateEndToEnd(rootDir, host, playerModules, runtimeModule, hostState, options = {}) {
  const recorder = createRecorder()
  let epoch = 0
  hostState.accountEpoch = () => epoch
  const cleanups = []
  const videoRequests = []
  const {videoDetails, expected, firstTrackId} = prepareSampleExpectations(options)
  installVideoDetailResponder(hostState, videoDetails, videoRequests)
  hostState.uploaderAffinities = hostState.uploaderAffinities ?? new Map()
  const substitutionBoundary = [...ACCEPTANCE_SUBSTITUTION_BOUNDARY]
  let runtime
  let cleanupReport = null
  let extra = {}
  const resolveCalls = () => (runtime ? runtime.extensionCalls.filter(call => call.method === 'resolve').length : 0)
  const resolveRequests = () => (runtime ? runtime.extensionCalls.filter(call => call.method === 'resolve') : [])
  const serializedHostErrors = () => (runtime ? runtime.hostErrors.map(entry => ({...entry})) : [])
  try {
    const sampleDirectory = options.sampleDirectory ? resolve(options.sampleDirectory) : join(rootDir, SAMPLE_RELATIVE)
    const packed = await readPackagedSample(sampleDirectory)
    recorder.assert('sample archive packages manifest, logic entry and standard UI entry', packed.archiveFiles.includes('manifest.json') && packed.archiveFiles.includes(packed.manifest.entry) && packed.archiveFiles.includes(packed.uiEntry), {
      archiveFiles: packed.archiveFiles,
      archiveSha256: packed.digest
    })
    runtime = await createSampleRuntime(rootDir, host, packed, hostState, options)
    cleanups.push(() => runtime.close())
    recorder.assert(
      'packaged sample activate(sdk) runs and registers browse/resolve providers through hosted runtime',
      runtime.providerContracts.length === 2 && runtime.providerContracts.includes('bilimusic.content.browse') && runtime.providerContracts.includes('bilimusic.content.resolve') && !runtime.session.signal.aborted,
      {
        providerContracts: runtime.providerContracts,
        sessionAborted: runtime.session.signal.aborted
      }
    )

    const directory = await runtime.openDirectory()
    const initialSnapshot = await directory.ensure()
    recorder.assert(
      'registered browse provider returns chart data through real ContentDirectory',
      initialSnapshot.ids.length === 3 && initialSnapshot.ids.join(',') === 'sample-1,sample-2,sample-3' && initialSnapshot.items.get('sample-1')?.title === expected.firstTitle && initialSnapshot.items.get('sample-3')?.title === expected.thirdTitle,
      {
        ids: [...initialSnapshot.ids],
        titles: [...initialSnapshot.items.values()].map(item => item.title),
        expected
      }
    )

    const page = await openSampleStandardPage(host, runtime, expected, recorder)
    await clickStandardPagePlay(page, runtime, expected, recorder)
    const queueFromButton = await captureAndAssertButtonQueue(runtime, page, expected, initialSnapshot, videoRequests, firstTrackId, resolveCalls, resolveRequests, recorder)

    const manualStep = await runManualReplacementStep(runtime, resolveCalls, recorder)
    const lyricStep = await runLyricSwitchStep(host, () => epoch, recorder)
    const queueAdvance = await runQueueAdvanceStep(runtime, resolveCalls, manualStep, expected, recorder)
    const disabledStep = await runDisabledExtensionsStep(host, playerModules ?? host, runtimeModule, hostState, runtime, lyricStep.lyricRegistry, () => epoch, recorder, cleanups)
    extra = {
      sampleTracks: initialSnapshot.ids.length,
      archiveSha256: packed.digest,
      providerContracts: runtime.providerContracts,
      standardPageOpened: true,
      standardPageRefreshHandled: true,
      playListCalls: runtime.playListCalls.length,
      acceptedPlayListCalls: runtime.playListCalls.length,
      playListFailures: [...runtime.playListFailures],
      resolveCalls: resolveCalls(),
      manualReplacementRetained: queueAdvance.returnPreservesManual,
      lyricProviderSwitchedToAuthorB: lyricStep.selectedB.status === 'selected' && lyricStep.selectedB.provider.provider === 'author.b',
      lyricSilentFallback: lyricStep.staleChoice.status !== 'unavailable',
      singleStepAdvance: queueAdvance.singleStepNext,
      builtInPlaybackAvailable: disabledStep.builtInPlaybackAvailable,
      recoveryEntryAvailable: disabledStep.recoveryEntryAvailable,
      disabledAllSources: disabledStep.sourceRejectedAfterDisable,
      standardPagesClosed: disabledStep.standardPagesClosed,
      queueFromButton,
      manualReplacement: manualStep,
      queueAdvance,
      queueAdvanceVerification: {
        method: 'engine.advance',
        covers: '队列前后切换（engine.advance）',
        realLockScreenAndMediaKeys: 'pending-real-device',
        note: queueAdvance.methodNote
      },
      expected
    }
  } catch (error) {
    const message = errorMessage(error)
    recorder.assert('end-to-end M1..M5 flow completed', false, {error: message, hostErrors: serializedHostErrors()})
    if (error && typeof error === 'object' && 'm5Cleanup' in error) cleanupReport = error.m5Cleanup
    extra = {error: message}
  } finally {
    await runEndToEndCleanups(cleanups)
    if (runtime) cleanupReport = runtime.cleanupState()
  }
  extra = recordCleanupResult(cleanupReport, recorder, extra)
  extra = collectEndToEndRuntimeDiagnostics(extra, runtime, videoRequests)
  extra.substitutionBoundary = substitutionBoundary
  return finishCheck(recorder, extra)
}

function stringifyDiagnosticDetails(details) {
  if (details === undefined) return ''
  try {
    const text = JSON.stringify(details)
    return text.length > 6000 ? `${text.slice(0, 6000)}...(${text.length} chars)` : text
  } catch {
    return String(details)
  }
}

function canVisitCheckFailure(value, collector, depth) {
  if (!value || typeof value !== 'object') return false
  if (depth > 8) return false
  return !collector.seen.has(value)
}

function recordFailedAssertions(rootPath, assertions, collector) {
  for (const assertion of assertions) {
    if (!assertion || assertion.passed !== false || collector.seenAssertions.has(assertion)) continue
    collector.seenAssertions.add(assertion)
    collector.failedAssertions.push({path: rootPath, label: assertion.label, details: assertion.details})
  }
}

function recordFailedCheck(rootPath, value, collector) {
  if (value.passed !== false || collector.seenChecks.has(rootPath)) return
  collector.seenChecks.add(rootPath)
  collector.failedChecks.push({path: rootPath, status: value.status ?? 'failed'})
}

function collectCheckChildren(rootPath, value, collector, depth) {
  for (const [key, child] of Object.entries(value)) {
    if (key === 'assertions' || key === 'rustHostTests') continue
    if (child && typeof child === 'object') collectCheckFailures(`${rootPath}.${key}`, child, collector, depth + 1)
  }
}

function collectCheckFailures(rootPath, rootValue, collector, depth = 0) {
  if (!canVisitCheckFailure(rootValue, collector, depth)) return
  collector.seen.add(rootValue)
  if (Array.isArray(rootValue)) {
    rootValue.forEach((item, index) => collectCheckFailures(`${rootPath}[${index}]`, item, collector, depth + 1))
    return
  }
  if (Array.isArray(rootValue.assertions)) recordFailedAssertions(rootPath, rootValue.assertions, collector)
  recordFailedCheck(rootPath, rootValue, collector)
  collectCheckChildren(rootPath, rootValue, collector, depth)
}

function rollbackDrillOf(report) {
  if (report?.checks?.rollbackDrill) return report.checks.rollbackDrill
  if (report?.rollbackDrill) return report.rollbackDrill
  return report?.realHostChecks?.checks?.rollbackDrill ?? null
}

function collectAcceptanceFailures(report) {
  const collector = {seen: new WeakSet(), seenAssertions: new WeakSet(), seenChecks: new Set(), failedChecks: [], failedAssertions: []}
  const roots = [
    ['checks', report.checks],
    ['realHostChecks.checks', report.realHostChecks?.checks],
    ['ruleAndMicroBenchChecks.checks', report.ruleAndMicroBenchChecks?.checks]
  ]
  for (const [name, value] of roots) {
    if (!value || typeof value !== 'object') continue
    for (const [key, check] of Object.entries(value)) collectCheckFailures(`${name}.${key}`, check, collector)
  }
  return collector
}

function appendCheckDiagnostics(lines, collector) {
  if (collector.failedChecks.length) {
    lines.push(`Failed checks (${collector.failedChecks.length}):`)
    for (const failedCheck of collector.failedChecks) lines.push(`- ${failedCheck.path} (status=${failedCheck.status})`)
  }
  if (!collector.failedAssertions.length) return
  lines.push(`Failed assertions (${collector.failedAssertions.length}):`)
  for (const failedAssertion of collector.failedAssertions) {
    lines.push(`- [${failedAssertion.path}] ${failedAssertion.label}`)
    const details = stringifyDiagnosticDetails(failedAssertion.details)
    if (details) lines.push(`  details: ${details}`)
  }
}

function appendRustTestFailureLines(lines, rustTests, failedRustTests) {
  if (failedRustTests.length) {
    lines.push(`Failed Rust host tests (${failedRustTests.length}/${rustTests.length}):`)
    for (const test of failedRustTests) {
      lines.push(`- filter=${test?.filter ?? 'unknown'} status=${test?.status ?? 'null'} signal=${test?.signal ?? 'null'} error=${test?.error ?? 'null'} runningCount=${test?.runningCount ?? 0} passedCount=${test?.passedCount ?? 0} matchedTests=${test?.matchedTests ?? 0}`)
      lines.push(`  stderr: ${test?.stderrSummary ?? test?.stderrTail ?? '(empty)'}`)
      lines.push(`  stdout: ${test?.stdoutSummary ?? test?.stdoutTail ?? '(empty)'}`)
    }
  }
}

function appendRustHostDiagnostics(lines, rollbackDrill) {
  const rustHostVerification = rollbackDrill?.rustHostVerification ?? 'unknown'
  lines.push(`rollbackDrill.rustHostVerification: ${rustHostVerification}`)
  if (rollbackDrill?.rustHostVerificationReason) lines.push(`rollbackDrill.rustHostVerificationReason: ${rollbackDrill.rustHostVerificationReason}`)
  const rustTests = Array.isArray(rollbackDrill?.rustHostTests) ? rollbackDrill.rustHostTests : []
  const failedRustTests = rustTests.filter(test => !test || test.passed !== true)
  appendRustTestFailureLines(lines, rustTests, failedRustTests)
  if (!failedRustTests.length && rustHostVerification !== 'passed') lines.push('Failed Rust host tests: no per-test results were recorded')
  return failedRustTests.length
}

export function formatAcceptanceFailureDiagnostics(report) {
  const safeReport = report ?? {}
  const lines = [`M5 acceptance failure diagnostics: ok=${String(safeReport.ok)} nodeChecksPassed=${String(safeReport.nodeChecksPassed)} nativeHostVerified=${String(safeReport.nativeHostVerified)} fullAcceptance=${String(safeReport.fullAcceptance)}`]
  const collector = collectAcceptanceFailures(safeReport)
  const rollbackDrill = rollbackDrillOf(safeReport)
  appendCheckDiagnostics(lines, collector)
  const failedRustTests = appendRustHostDiagnostics(lines, rollbackDrill)
  const noRecordedFailures = collector.failedChecks.length === 0 && collector.failedAssertions.length === 0 && failedRustTests === 0 && rollbackDrill?.rustHostVerification === 'passed' && safeReport.ok === true
  if (noRecordedFailures) lines.push('No failed checks, assertions or Rust host tests were recorded.')
  return lines.join('\n')
}

export async function runR18SampleAcceptance(rootDir = ROOT, options = {}) {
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
  const acceptanceEnvironment = installAcceptanceEnvironment(hostState)
  try {
    const runtimeModule = options.runtimeModule ?? (await loadRuntimeModules(root))
    const host = options.host ?? (await loadHostModules(root, options))
    const playerModules = options.playerModules ?? host
    return await evaluateEndToEnd(root, host, playerModules, runtimeModule, hostState, options)
  } finally {
    acceptanceEnvironment.restore()
    delete globalThis.__m5Host
  }
}

export async function runM5Acceptance(rootDir = ROOT, options = {}) {
  const root = resolve(rootDir)
  const includeRustHostTests = options.includeRustHostTests !== false
  const epochState = {value: 0}
  const hostState = {
    accountEpoch: () => epochState.value,
    advanceAccountEpoch() {
      epochState.value++
    },
    invoke: async () => null
  }
  globalThis.__m5Host = hostState
  const acceptanceEnvironment = installAcceptanceEnvironment(hostState)
  try {
    const runtimeModule = await loadRuntimeModules(root)
    const host = await loadHostModules(root, options)
    const playerModules = host

    const architectureZeroExceptions = await evaluateArchitectureZeroExceptions(root)
    const compatibilityMatrix = await evaluateCompatibilityMatrix(root, runtimeModule, hostState)
    const lifecycleFiftyCycles = await evaluateLifecycleFiftyCycles(host)
    const zeroLateCommits = await evaluateZeroLateCommits(host, hostState)
    const idlePluginsStartupPerf = await evaluateIdlePluginsStartupPerf(host)
    const rollbackDrill = await evaluateRollbackDrill(root, host, runtimeModule, playerModules, {includeRustHostTests, rustTestRunner: options.rustTestRunner})
    const endToEndM1ToM5 = await evaluateEndToEnd(root, host, playerModules, runtimeModule, hostState, options)

    const automated = {
      architectureZeroExceptions,
      compatibilityMatrix,
      lifecycleFiftyCycles,
      zeroLateCommits,
      idlePluginsStartupPerf,
      rollbackDrill,
      endToEndM1ToM5
    }
    const idleRegistryMicroBench = {
      ...idlePluginsStartupPerf,
      kind: 'rule_and_microbench',
      metricScope: 'node-host-registry-and-session-index',
      measuresWholeDeviceFirstFrame: false,
      measuresPersistentNativeWorker: false,
      disclaimer: '仅衡量 Node 侧宿主注册表与会话索引微基准（idleRegistryMicroBench），不代表整机冷启动首帧或常驻原生进程 worker 达标。'
    }
    const realHostCheckList = {
      architectureZeroExceptions,
      cargoPlatformIsolation: compatibilityMatrix.cargoIsolation,
      compatibilityLock: compatibilityMatrix.compatibilityLock,
      signedCatalogAndInstaller: compatibilityMatrix.signedCatalogAndInstaller,
      newPackageArchive: compatibilityMatrix.scenarios?.newPackageNewHost,
      allExtensionsDisabled: compatibilityMatrix.scenarios?.allExtensionsDisabled,
      lifecycleFiftyCycles,
      zeroLateCommits,
      rollbackDrill,
      endToEndM1ToM5
    }
    const realHostPassed = Object.values(realHostCheckList).every(check => check?.passed === true)
    const realHostChecks = {
      status: realHostPassed ? 'passed' : 'failed',
      passed: realHostPassed,
      checks: realHostCheckList
    }
    const ruleAndMicroBenchCheckList = {
      compatibilityRules: compatibilityMatrix.rules,
      idleRegistryMicroBench
    }
    const ruleAndMicroBenchPassed = Object.values(ruleAndMicroBenchCheckList).every(check => check?.passed === true)
    const ruleAndMicroBenchChecks = {
      status: ruleAndMicroBenchPassed ? 'passed' : 'failed',
      passed: ruleAndMicroBenchPassed,
      checks: ruleAndMicroBenchCheckList,
      compatibilityRules: compatibilityMatrix.rules,
      idleRegistryMicroBench
    }
    const pendingExternalChecks = {
      status: 'pending',
      independentDeveloperDrill: {
        status: 'pending',
        guide: PENDING_GUIDE,
        sample: SAMPLE_RELATIVE
      },
      realDeviceVerification: {
        status: 'pending',
        targets: [...DEVICE_TARGETS]
      },
      coldStartFirstFrameAndPersistentWorker: {
        status: 'pending',
        note: 'idleRegistryMicroBench 仅为 Node 侧宿主注册表/会话索引微基准，整机冷启动首帧与常驻原生进程 worker 仍需真机实测。'
      },
      officialReleaseComparison: {
        status: 'pending',
        package: 'licpp.music-charts@0.2.4',
        expectedSha256: '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff',
        note: '需要外部官方真实签名原包在本地对照，本轮不以构造样本替代。'
      },
      upstreamIntegration: {
        status: 'pending',
        owner: 'Sunsy30',
        prs: ['#220', '#222'],
        note: '上游 PR 合入后联调与重新冻结锁文件。'
      }
    }
    pendingExternalChecks.items = [
      {id: 'independentDeveloperReplacementDrill', status: 'pending', guide: PENDING_GUIDE, sample: SAMPLE_RELATIVE},
      {id: 'multiPlatformRealDeviceAcceptance', status: 'pending', targets: [...DEVICE_TARGETS]},
      {id: 'coldStartFirstFrameAndPersistentWorker', status: 'pending'},
      {id: 'officialSignedReleaseComparison', status: 'pending', package: 'licpp.music-charts@0.2.4', expectedSha256: '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff'},
      {id: 'upstreamPrIntegration', status: 'pending', owner: 'Sunsy30', prs: ['#220', '#222']}
    ]
    const nodeChecksPassed = Object.values({architectureZeroExceptions, compatibilityMatrix, lifecycleFiftyCycles, zeroLateCommits, idlePluginsStartupPerf, endToEndM1ToM5}).every(check => check?.passed === true) && rollbackDrill.nodePassed === true && ruleAndMicroBenchChecks.passed === true
    const rustHostTests = Array.isArray(rollbackDrill.rustHostTests) ? rollbackDrill.rustHostTests : []
    const nativeHostVerified = includeRustHostTests && rollbackDrill.rustHostVerification === 'passed' && rustHostTests.length === 3 && rustHostTests.every(test => test?.ran === true && test?.passed === true && test?.matchedTests >= 1 && test?.passedCount >= 1)
    const fullAcceptance = nodeChecksPassed && nativeHostVerified
    const ok = fullAcceptance === true
    return {
      schemaVersion: 1,
      task: 'R18',
      ok,
      nodeChecksPassed,
      nativeHostVerified,
      fullAcceptance,
      includeRustHostTests,
      rootDir: root,
      checks: automated,
      ...automated,
      realHostChecks,
      ruleAndMicroBenchChecks,
      pendingExternalChecks,
      idleRegistryMicroBench,
      independentDeveloperDrill: pendingExternalChecks.independentDeveloperDrill,
      realDeviceVerification: pendingExternalChecks.realDeviceVerification
    }
  } finally {
    acceptanceEnvironment.restore()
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
    console.log(`realHostChecks: ${report.realHostChecks.status}`)
    console.log(`ruleAndMicroBenchChecks: ${report.ruleAndMicroBenchChecks.status}`)
    console.log(`pendingExternalChecks: ${report.pendingExternalChecks.status}`)
    console.log(`independentDeveloperDrill: ${report.independentDeveloperDrill.status}`)
    console.log(`realDeviceVerification: ${report.realDeviceVerification.status}`)
    console.log(`nodeChecksPassed: ${report.nodeChecksPassed}`)
    console.log(`nativeHostVerified: ${report.nativeHostVerified}`)
    console.log(`fullAcceptance: ${report.fullAcceptance}`)
    console.log(`ok: ${report.ok}`)
  }
  if (!report.ok) {
    console.error(formatAcceptanceFailureDiagnostics(report))
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli()
}
