import {build} from 'esbuild'
import {statSync} from 'node:fs'
import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, isAbsolute, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
import {PLUGIN_PLATFORMS} from '../packages/plugin-sdk/contract.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUTPUT = 'artifacts/architecture-baseline.json'

export const ENTRY_POINTS = Object.freeze({
  normal: 'src/main.tsx',
  largeScreen: 'src/large-screen/main.tsx'
})

function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
const toPosix = value => value.replaceAll('\\', '/')

function repositoryPath(rootDir, value) {
  const raw = String(value)
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('..')) {
    return toPosix(relative(rootDir, resolve(rootDir, raw)))
  }
  return toPosix(raw).replace(/^\.\//, '')
}

export function buildRuntimeGraph(entryPoints, rootDir = process.cwd()) {
  return build({
    absWorkingDir: resolve(rootDir),
    entryPoints: [...entryPoints],
    outdir: 'artifacts/architecture-checks',
    bundle: true,
    write: false,
    metafile: true,
    loader: {'.css': 'empty', '.png': 'dataurl'},
    logLevel: 'silent'
  })
}

function collectGraphFiles(metafile, rootDir) {
  const files = new Set()
  for (const rawFile of Object.keys(metafile.inputs)) {
    const file = repositoryPath(rootDir, rawFile)
    if (file.startsWith('src/') && /\.(?:ts|tsx)$/.test(file)) files.add(file)
  }
  return files
}

function collectGraphEdges(metafile, rootDir, files) {
  const edges = new Map()
  for (const [rawFile, input] of Object.entries(metafile.inputs)) {
    const from = repositoryPath(rootDir, rawFile)
    if (!files.has(from)) continue
    for (const dependency of input.imports) {
      if (dependency.external) continue
      const to = repositoryPath(rootDir, dependency.path)
      if (!to.startsWith('src/') || !files.has(to)) continue
      const key = `${from}\u0000${to}\u0000${dependency.kind}`
      if (!edges.has(key)) edges.set(key, {from, to, kind: dependency.kind})
    }
  }
  return edges
}

function buildGraph(metafile, rootDir) {
  const files = collectGraphFiles(metafile, rootDir)
  const edges = collectGraphEdges(metafile, rootDir, files)
  const sortedFiles = [...files].sort(compareText)
  const sortedEdges = [...edges.values()].sort((left, right) => compareText(left.from, right.from) || compareText(left.to, right.to) || compareText(left.kind, right.kind))
  return {files: sortedFiles, edges: sortedEdges}
}

function edgesBySource(files, edges) {
  const adjacency = new Map(files.map(file => [file, []]))
  for (const edge of edges) {
    const list = adjacency.get(edge.from)
    if (list) list.push(edge)
  }
  return adjacency
}

function reachable(entry, adjacency, include) {
  const seen = new Set([entry])
  const queue = [entry]
  while (queue.length) {
    const current = queue.shift()
    for (const edge of adjacency.get(current) ?? []) {
      if (!include(edge) || seen.has(edge.to)) continue
      seen.add(edge.to)
      queue.push(edge.to)
    }
  }
  return seen
}

function summarizeGraph({files, edges}) {
  const directoryLinks = new Set()
  for (const edge of edges) {
    const fromDirectory = dirname(edge.from)
    const toDirectory = dirname(edge.to)
    if (fromDirectory !== toDirectory) directoryLinks.add(`${fromDirectory}\u0000${toDirectory}`)
  }
  let crossDirectoryBidirectionalPairs = 0
  for (const link of directoryLinks) {
    const [fromDirectory, toDirectory] = link.split('\u0000')
    if (compareText(fromDirectory, toDirectory) < 0 && directoryLinks.has(`${toDirectory}\u0000${fromDirectory}`)) {
      crossDirectoryBidirectionalPairs++
    }
  }
  return {
    fileCount: files.length,
    edgeCount: edges.length,
    settingsToLargeScreenEdges: edges.filter(edge => edge.from.startsWith('src/features/settings/') && edge.to.startsWith('src/large-screen/')).length,
    crossDirectoryBidirectionalPairs
  }
}

async function sourceFiles(rootDir) {
  const files = []
  async function walk(directory) {
    const entries = await readdir(directory, {withFileTypes: true})
    for (const entry of entries) {
      const absolute = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute)
      } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
        files.push(repositoryPath(rootDir, absolute))
      }
    }
  }
  await walk(join(rootDir, 'src'))
  return files.sort(compareText)
}

function zustandCreateNames(source) {
  const names = new Set()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== 'zustand' || !statement.importClause?.namedBindings) continue
    if (!ts.isNamedImports(statement.importClause.namedBindings)) continue
    for (const element of statement.importClause.namedBindings.elements) {
      const imported = element.propertyName ? element.propertyName.text : element.name.text
      if (imported === 'create') names.add(element.name.text)
    }
  }
  return names
}

function isCreateCall(node, names) {
  if (!ts.isCallExpression(node)) return false
  const expression = node.expression
  if (ts.isIdentifier(expression) && names.has(expression.text)) return true
  return ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && names.has(expression.expression.text)
}

function discoverZustandStores(rootDir, sources) {
  const owners = new Map()
  for (const {path, source} of sources) {
    const createNames = zustandCreateNames(source)
    if (!createNames.size) continue
    const ownerDir = dirname(path)
    function register(name) {
      if (ts.isIdentifier(name)) owners.set(name.text, ownerDir)
    }
    function visit(node) {
      if (ts.isVariableDeclaration(node) && node.initializer && isCreateCall(node.initializer, createNames)) {
        register(node.name)
      }
      if (ts.isPropertyDeclaration(node) && node.initializer && isCreateCall(node.initializer, createNames)) {
        register(node.name)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return owners
}

async function scanStateWriters(rootDir, sources) {
  const owners = discoverZustandStores(rootDir, sources)
  const writers = []
  for (const {path, source} of sources) {
    const fileDirectory = dirname(path)
    function record(store, node) {
      const ownerDir = owners.get(store)
      const external = !(fileDirectory === ownerDir || fileDirectory.startsWith(`${ownerDir}/`))
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      writers.push({store, file: path, line, ownerDir, external})
    }
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const access = node.expression
        if (access.name.text === 'setState') {
          const receiver = access.expression
          if (ts.isIdentifier(receiver) && owners.has(receiver.text)) {
            record(receiver.text, node)
          } else if (ts.isPropertyAccessExpression(receiver) && owners.has(receiver.name.text)) {
            record(receiver.name.text, node)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return writers.sort((left, right) => compareText(left.store, right.store) || compareText(left.file, right.file) || left.line - right.line)
}

async function parseSources(rootDir) {
  const files = await sourceFiles(rootDir)
  return Promise.all(
    files.map(async path => {
      const text = await readFile(join(rootDir, path), 'utf8')
      const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      return {path, text, source: ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)}
    })
  )
}

function pluginPlatformForRelease(id) {
  if (id === 'mac' || id === 'mac-intel') return 'macos'
  if (id === 'windows' || id === 'windows-arm64') return 'windows'
  if (id.startsWith('linux-')) return 'linux'
  if (id === 'ios') return 'ios'
  if (id === 'android') return 'android'
  if (id.startsWith('android-large')) return 'car'
  if (id === 'ohos') return 'harmony'
  return null
}

async function scanPlatforms(rootDir) {
  const releases = JSON.parse(await readFile(join(rootDir, 'website/releases.json'), 'utf8'))
  const releasePlatforms = releases.platforms
    .map(platform => ({
      id: platform.id,
      name: platform.name,
      status: platform.status,
      pluginPlatform: pluginPlatformForRelease(platform.id),
      frontendEntry: platform.id.startsWith('android-large') ? 'largeScreen' : 'normal'
    }))
    .sort((left, right) => compareText(left.id, right.id))
  const pluginPlatforms = [...PLUGIN_PLATFORMS]
    .map(id => ({
      id,
      frontendEntry: id === 'car' ? 'largeScreen' : 'normal',
      releaseIds: releasePlatforms
        .filter(platform => platform.pluginPlatform === id)
        .map(platform => platform.id)
        .sort(compareText)
    }))
    .sort((left, right) => compareText(left.id, right.id))
  function entrySet(entry) {
    return {
      releaseIds: releasePlatforms
        .filter(platform => platform.frontendEntry === entry)
        .map(platform => platform.id)
        .sort(compareText),
      pluginPlatforms: pluginPlatforms
        .filter(platform => platform.frontendEntry === entry)
        .map(platform => platform.id)
        .sort(compareText)
    }
  }
  return {
    releasePlatforms,
    pluginPlatforms,
    frontendEntries: {
      normal: entrySet('normal'),
      largeScreen: entrySet('largeScreen')
    }
  }
}

function compatibilityEntries() {
  const entries = [
    {
      id: 'desktop-api-forwarding',
      path: 'src/services/desktopApi.ts',
      area: 'services',
      kind: 'compatibility-facade',
      reason: '保留旧命令转发与类型转导出，调用方分批迁移到领域模块后删除重复实现。',
      targetMilestone: 'M5'
    },
    {
      id: 'settings-large-dialog-local-data',
      path: 'src/features/settings/LocalDataSettings.tsx -> src/large-screen/LargeDialog.tsx',
      area: 'settings',
      kind: 'temporary-dependency',
      reason: '设置页临时复用大屏对话框，待共享对话框组件化后移除反向依赖。',
      targetMilestone: 'M1'
    },
    {
      id: 'settings-large-dialog-plugin-details',
      path: 'src/features/settings/PluginDetails.tsx -> src/large-screen/LargeDialog.tsx',
      area: 'settings',
      kind: 'temporary-dependency',
      reason: '设置页临时复用大屏对话框，待共享对话框组件化后移除反向依赖。',
      targetMilestone: 'M1'
    },
    {
      id: 'settings-large-dialog-diagnostics',
      path: 'src/features/settings/DiagnosticsSettings.tsx -> src/large-screen/LargeDialog.tsx',
      area: 'settings',
      kind: 'temporary-dependency',
      reason: '设置页临时复用大屏对话框，待共享对话框组件化后移除反向依赖。',
      targetMilestone: 'M1'
    },
    {
      id: 'settings-large-dialog-feedback',
      path: 'src/features/settings/FeedbackSettings.tsx -> src/large-screen/LargeDialog.tsx',
      area: 'settings',
      kind: 'temporary-dependency',
      reason: '设置页临时复用大屏对话框，待共享对话框组件化后移除反向依赖。',
      targetMilestone: 'M1'
    },
    {
      id: 'settings-large-dialog-update',
      path: 'src/features/settings/UpdateSettings.tsx -> src/large-screen/LargeDialog.tsx',
      area: 'settings',
      kind: 'temporary-dependency',
      reason: '设置页临时复用大屏对话框，待共享对话框组件化后移除反向依赖。',
      targetMilestone: 'M1'
    },
    {
      id: 'local-queue-legacy-migration',
      path: 'src/features/player/queueJournal.ts',
      area: 'player',
      kind: 'legacy-migration',
      reason: '首次迁移 resonance-player-v1 到本机 SQLite 队列表，保留 local_queue_legacy 原始快照供回退演练。',
      targetMilestone: 'M2'
    },
    {
      id: 'player-legacy-storage-merge',
      path: 'src/features/player/playerStore.ts',
      area: 'player',
      kind: 'legacy-storage',
      reason: '旧队列字段 queueOrder、hiddenQueueTracks 与本地曲目仍由持久化合并逻辑兼容读取。',
      targetMilestone: 'M2'
    },
    {
      id: 'local-queue-storage-legacy',
      path: 'src-tauri/src/infrastructure/playback_queue.rs',
      area: 'storage',
      kind: 'legacy-storage',
      reason: '本机队列表保留旧快照读取与备份命令，旧版回退恢复流程仍依赖该兼容入口。',
      targetMilestone: 'M2'
    },
    {
      id: 'sync-v2-historical-upgrade',
      path: 'src-tauri/src/sync/upgrade_merge.rs',
      area: 'sync',
      kind: 'legacy-compat',
      reason: 'V1 首次导入、旧本地资料合并与历史库回退重放保持现有 V2 格式和合并规则。',
      targetMilestone: 'M4'
    },
    {
      id: 'sync-v2-legacy-cloud-transport',
      path: 'src-tauri/src/sync/cloud_transport.rs',
      area: 'sync',
      kind: 'legacy-compat',
      reason: '未使用的旧云传输格式集中隔离，保留旧配置识别且不静默清除配置。',
      targetMilestone: 'M4'
    },
    {
      id: 'plugin-declaration-v1',
      path: 'scripts/plugins/catalog.mjs',
      area: 'plugins',
      kind: 'legacy-format',
      reason: '旧目录声明 declaration/1 与执行包投影并行，兼容旧客户端目录解析。',
      targetMilestone: 'M5'
    },
    {
      id: 'plugin-bmplugin-v1',
      path: 'src/services/pluginRegistry.ts',
      area: 'plugins',
      kind: 'legacy-format',
      reason: 'bmplugin/1 清单与 minAppVersion 0.6.0 旧包继续参与兼容性与安装校验。',
      targetMilestone: 'M5'
    }
  ]
  return entries.sort((left, right) => compareText(left.id, right.id))
}

export async function generateArchitectureBaseline(rootDir = process.cwd()) {
  const absoluteRoot = resolve(rootDir)
  const [normalBuild, largeScreenBuild, sources, platforms] = await Promise.all([buildRuntimeGraph([ENTRY_POINTS.normal], absoluteRoot), buildRuntimeGraph([ENTRY_POINTS.largeScreen], absoluteRoot), parseSources(absoluteRoot), scanPlatforms(absoluteRoot)])
  const graphs = {
    normal: buildGraph(normalBuild.metafile, absoluteRoot),
    largeScreen: buildGraph(largeScreenBuild.metafile, absoluteRoot)
  }
  const assembly = {}
  for (const [name, entry] of Object.entries(ENTRY_POINTS)) {
    const graph = graphs[name]
    const adjacency = edgesBySource(graph.files, graph.edges)
    const startup = reachable(entry, adjacency, edge => edge.kind !== 'dynamic-import')
    const all = reachable(entry, adjacency, () => true)
    const onDemand = graph.files.filter(file => all.has(file) && !startup.has(file))
    assembly[name] = {
      startupRequired: [...startup].sort(compareText),
      onDemand,
      dynamicImports: [...new Map(graph.edges.filter(edge => edge.kind === 'dynamic-import').map(edge => [`${edge.from}\u0000${edge.to}`, {from: edge.from, to: edge.to}])).values()].sort((left, right) => compareText(left.from, right.from) || compareText(left.to, right.to))
    }
  }
  const stateWriters = await scanStateWriters(absoluteRoot, sources)
  return {
    schemaVersion: 1,
    entryPoints: {...ENTRY_POINTS},
    graphs: {
      normal: {...graphs.normal, summary: summarizeGraph(graphs.normal)},
      largeScreen: {...graphs.largeScreen, summary: summarizeGraph(graphs.largeScreen)}
    },
    assembly,
    stateWriters,
    platforms,
    compatibilityEntries: compatibilityEntries()
  }
}

function validateGraphFiles(name, files) {
  if (!Array.isArray(files) || !files.length) throw new Error(`${name} graph files are incomplete`)
  const fileSet = new Set(files)
  if (fileSet.size !== files.length) throw new Error(`${name} graph files are not unique`)
  for (let index = 0; index < files.length; index++) {
    const file = files[index]
    if (typeof file !== 'string' || !/^src\/[A-Za-z0-9_./-]+$/.test(file) || file.includes('\\')) throw new Error(`${name} graph has an invalid path: ${file}`)
    if (index > 0 && compareText(files[index - 1], file) >= 0) throw new Error(`${name} graph files are not sorted unique`)
  }
  return fileSet
}

function validateGraphEdges(name, edges, fileSet) {
  if (!Array.isArray(edges) || !edges.length) throw new Error(`${name} graph edges are incomplete`)
  for (let index = 0; index < edges.length; index++) {
    const edge = edges[index]
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string' || typeof edge.kind !== 'string') throw new Error(`${name} graph has an invalid edge`)
    if (!fileSet.has(edge.from) || !fileSet.has(edge.to)) throw new Error(`${name} graph edge references a missing file: ${edge.from} -> ${edge.to}`)
    if (index > 0) {
      const previous = edges[index - 1]
      const order = compareText(previous.from, edge.from) || compareText(previous.to, edge.to) || compareText(previous.kind, edge.kind)
      if (order >= 0) throw new Error(`${name} graph edges are not sorted unique`)
    }
  }
}

function validateGraph(name, graph) {
  if (!graph) throw new Error(`${name} graph is incomplete`)
  const fileSet = validateGraphFiles(name, graph.files)
  validateGraphEdges(name, graph.edges, fileSet)
}

function validateAssembly(name, graph, assembly) {
  const shapes = assembly?.[name]
  if (!shapes || !Array.isArray(shapes.startupRequired) || !Array.isArray(shapes.onDemand)) throw new Error(`${name} assembly is incomplete`)
  if (new Set(shapes.startupRequired).size !== shapes.startupRequired.length || new Set(shapes.onDemand).size !== shapes.onDemand.length) throw new Error(`${name} assembly contains duplicate files`)
  const startup = new Set(shapes.startupRequired)
  for (const file of shapes.onDemand) if (startup.has(file)) throw new Error(`${name} startup and on-demand files overlap: ${file}`)
  const assemblyFiles = new Set([...shapes.startupRequired, ...shapes.onDemand])
  const graphFiles = new Set(graph.files)
  if (assemblyFiles.size !== graphFiles.size) throw new Error(`${name} assembly does not partition graph files`)
  for (const file of graphFiles) if (!assemblyFiles.has(file)) throw new Error(`${name} assembly is missing graph file: ${file}`)
  for (const file of assemblyFiles) if (!graphFiles.has(file)) throw new Error(`${name} assembly references unknown file: ${file}`)
}

function validatePlatforms(platforms) {
  if (!platforms || !Array.isArray(platforms.releasePlatforms) || !Array.isArray(platforms.pluginPlatforms) || !platforms.frontendEntries) throw new Error('Platform summary is incomplete')
  for (const platform of [...platforms.releasePlatforms, ...platforms.pluginPlatforms]) {
    if (platform.frontendEntry !== 'normal' && platform.frontendEntry !== 'largeScreen') throw new Error(`Platform has an invalid frontend entry: ${platform.id}`)
  }
  for (const name of ['normal', 'largeScreen']) {
    const entry = platforms.frontendEntries[name]
    if (!entry || !Array.isArray(entry.releaseIds) || !Array.isArray(entry.pluginPlatforms)) throw new Error(`Missing ${name} platform entry`)
    const releaseIds = platforms.releasePlatforms.filter(platform => platform.frontendEntry === name).map(platform => platform.id)
    const pluginPlatforms = platforms.pluginPlatforms.filter(platform => platform.frontendEntry === name).map(platform => platform.id)
    if (releaseIds.length !== entry.releaseIds.length || releaseIds.some(id => !entry.releaseIds.includes(id))) throw new Error(`${name} release platforms are not covered`)
    if (pluginPlatforms.length !== entry.pluginPlatforms.length || pluginPlatforms.some(id => !entry.pluginPlatforms.includes(id))) throw new Error(`${name} plugin platforms are not covered`)
  }
}

function validateCompatibilityEntries(entries, rootDir) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('Compatibility entries are missing')
  const absoluteRoot = resolve(rootDir)
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) throw new Error('Compatibility entry is missing a path')
    for (const filePath of entry.path.split(' -> ')) {
      if (!filePath || isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) throw new Error(`Compatibility entry ${entry.id ?? 'unknown'} has an invalid path: ${filePath}`)
      let info
      try {
        info = statSync(join(absoluteRoot, filePath))
      } catch {
        throw new Error(`Compatibility entry ${entry.id ?? 'unknown'} references a missing file: ${filePath}`)
      }
      if (!info.isFile()) throw new Error(`Compatibility entry ${entry.id ?? 'unknown'} references a non-file: ${filePath}`)
    }
  }
}

export function validateArchitectureBaseline(baseline, rootDir = process.cwd()) {
  if (!baseline || typeof baseline !== 'object') throw new Error('Architecture baseline is not an object')
  for (const name of ['normal', 'largeScreen']) {
    const graph = baseline.graphs?.[name]
    validateGraph(name, graph)
    validateAssembly(name, graph, baseline.assembly)
  }
  validatePlatforms(baseline.platforms)
  validateCompatibilityEntries(baseline.compatibilityEntries, rootDir)
}

function serialize(baseline) {
  return `${JSON.stringify(baseline, null, 2)}\n`
}

function parseCliArgs(args) {
  let mode = null
  let out = null
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if ((arg === '--write' || arg === '--check') && !mode) {
      mode = arg
      continue
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg === '--out' ? args[++index] : arg.slice('--out='.length)
      if (!value) throw new Error('--out requires a path')
      out = value
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  if (!mode) throw new Error('Expected --write or --check')
  if (mode === '--check' && out !== null) throw new Error('--out can only be used with --write')
  return {mode, out}
}

async function writeBaseline(out) {
  const baseline = await generateArchitectureBaseline(repositoryRoot)
  const target = out && isAbsolute(out) ? out : resolve(repositoryRoot, out ?? DEFAULT_OUTPUT)
  await mkdir(dirname(target), {recursive: true})
  await writeFile(target, serialize(baseline), 'utf8')
  console.log(`Wrote ${out ?? DEFAULT_OUTPUT}`)
}

async function checkBaseline() {
  const first = await generateArchitectureBaseline(repositoryRoot)
  const second = await generateArchitectureBaseline(repositoryRoot)
  if (serialize(first) !== serialize(second)) throw new Error('Architecture baseline is not deterministic across repeated runs')
  validateArchitectureBaseline(first, repositoryRoot)
  const normal = first.graphs.normal.files.length
  const largeScreen = first.graphs.largeScreen.files.length
  console.log(`Architecture baseline check passed: ${normal} normal files, ${largeScreen} large-screen files, ${first.stateWriters.length} state writers, ${first.compatibilityEntries.length} compatibility entries`)
}

async function runCli() {
  let options
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\nUsage: node scripts/architecture-baseline.mjs --write [--out <path>] | --check`)
    process.exitCode = 2
    return
  }
  try {
    if (options.mode === '--check') {
      await checkBaseline()
    } else {
      await writeBaseline(options.out)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) await runCli()
