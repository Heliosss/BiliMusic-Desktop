import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {cp, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {generateArchitectureBaseline, validateArchitectureBaseline} from '../scripts/architecture-baseline.mjs'
import {loadRefactorSamples, replayAccountSwitchRoundtrip} from './helpers/refactor-samples.mjs'

const compareText = (left, right) => {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

async function loadProductionModule(entry) {
  const result = await build({entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs'})
  const module = {exports: {}}
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
}

const resumePolicy = await loadProductionModule('src/features/player/resumePolicy.ts')
const playbackQueue = await loadProductionModule('src/domain/playbackQueue.ts')

function isSorted(values, compare) {
  for (let index = 1; index < values.length; index++) {
    if (compare(values[index - 1], values[index]) > 0) return false
  }
  return true
}

function collectStrings(value, output = []) {
  if (typeof value === 'string') {
    output.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output)
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      output.push(key)
      collectStrings(item, output)
    }
  }
  return output
}

function writerSignatures(baseline) {
  return baseline.stateWriters.map(({store, file, ownerDir, external}) => ({store, file, ownerDir, external}))
}

function writerLines(baseline, file) {
  return baseline.stateWriters.filter(writer => writer.file === file).map(writer => writer.line)
}

const compatibilitySources = ['src-tauri/src/infrastructure/playback_queue.rs', 'src-tauri/src/sync/upgrade_merge.rs', 'src-tauri/src/sync/cloud_transport.rs', 'scripts/plugins/catalog.mjs']

async function createContrastRepository() {
  const artifactsRoot = join(process.cwd(), 'artifacts')
  await mkdir(artifactsRoot, {recursive: true})
  const root = await mkdtemp(join(artifactsRoot, 'architecture-contrast-'))
  const copy = async (source, target) => {
    await mkdir(dirname(join(root, target)), {recursive: true})
    await cp(join(process.cwd(), source), join(root, target), {recursive: true, filter: path => !path.split(/[\\/]/).includes('node_modules')})
  }
  await copy('package.json', 'package.json')
  await copy('src', 'src')
  await copy('packages/plugin-sdk', 'packages/plugin-sdk')
  await copy('packages/plugin-ui', 'packages/plugin-ui')
  await copy('website/releases.json', 'website/releases.json')
  for (const file of compatibilitySources) await copy(file, file)
  return root
}

test('architecture baseline generation is deterministic for the same commit', async () => {
  const first = await generateArchitectureBaseline()
  const second = await generateArchitectureBaseline()
  assert.equal(JSON.stringify(first), JSON.stringify(second))
})

test('architecture baseline records stable graph, assembly and writer facts', async () => {
  const baseline = await generateArchitectureBaseline()
  validateArchitectureBaseline(baseline)
  for (const name of ['normal', 'largeScreen']) {
    const graph = baseline.graphs[name]
    const assembly = baseline.assembly[name]
    assert.ok(graph.files.length > 0, `${name} graph has files`)
    assert.ok(graph.edges.length > 0, `${name} graph has edges`)
    assert.ok(isSorted(graph.files, compareText), `${name} files are sorted`)
    assert.equal(new Set(graph.files).size, graph.files.length, `${name} files are unique`)
    for (const file of graph.files) {
      assert.match(file, /^src\/[A-Za-z0-9_./-]+$/, `${name} file is a relative POSIX src path: ${file}`)
      assert.ok(!file.includes('\\'), `${name} file has no backslashes: ${file}`)
    }
    const edgeKeys = graph.edges.map(edge => `${edge.from}\u0000${edge.to}\u0000${edge.kind}`)
    assert.equal(new Set(edgeKeys).size, edgeKeys.length, `${name} edges are unique`)
    assert.ok(
      isSorted(graph.edges, (left, right) => compareText(left.from, right.from) || compareText(left.to, right.to) || compareText(left.kind, right.kind)),
      `${name} edges are sorted`
    )
    for (const edge of graph.edges) {
      assert.ok(graph.files.includes(edge.from), `${name} edge source in files: ${edge.from}`)
      assert.ok(graph.files.includes(edge.to), `${name} edge target in files: ${edge.to}`)
    }
    assert.equal(graph.summary.settingsToLargeScreenEdges, 0)
    const startup = new Set(assembly.startupRequired)
    const onDemand = new Set(assembly.onDemand)
    for (const file of startup) assert.ok(!onDemand.has(file), `${name} startup and on-demand are disjoint`)
    assert.deepEqual([...new Set([...startup, ...onDemand])].sort(compareText), [...graph.files].sort(compareText))
    assert.ok(isSorted(assembly.startupRequired, compareText))
    assert.ok(isSorted(assembly.onDemand, compareText))
  }
  const externalPlayerWriters = baseline.stateWriters.filter(writer => writer.store === 'usePlayerStore' && writer.external)
  assert.equal(externalPlayerWriters.length, 0)
})

test('architecture baseline compatibility entries reference existing files', async () => {
  const baseline = await generateArchitectureBaseline()
  assert.ok(baseline.compatibilityEntries.length > 0)
  for (const entry of baseline.compatibilityEntries) {
    for (const filePath of entry.path.split(' -> ')) {
      const info = await stat(filePath)
      assert.ok(info.isFile(), `compatibility entry ${entry.id} references a file: ${filePath}`)
    }
  }
  validateArchitectureBaseline(baseline)
})

test('architecture baseline CLI writes a complete reproducible report with line numbers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-baseline-write-'))
  try {
    const output = join(directory, 'nested', 'baseline.json')
    execFileSync(process.execPath, ['scripts/architecture-baseline.mjs', '--write', '--out', output], {cwd: process.cwd(), encoding: 'utf8'})
    const exported = await readFile(output, 'utf8')
    const expected = await generateArchitectureBaseline()
    assert.equal(exported, `${JSON.stringify(expected, null, 2)}\n`)
    const report = JSON.parse(exported)
    assert.deepEqual(report.entryPoints, expected.entryPoints)
    assert.ok(report.graphs.normal.files.length > 0 && report.graphs.normal.edges.length > 0)
    assert.ok(report.graphs.largeScreen.files.length > 0 && report.graphs.largeScreen.edges.length > 0)
    assert.ok(report.assembly.normal.startupRequired.length > 0 && report.assembly.largeScreen.startupRequired.length > 0)
    assert.ok(report.stateWriters.length > 0)
    assert.ok(report.stateWriters.every(writer => Number.isInteger(writer.line) && writer.line > 0))
    assert.ok(report.platforms.frontendEntries.normal && report.platforms.frontendEntries.largeScreen)
    assert.ok(report.compatibilityEntries.length > 0)
  } finally {
    await rm(directory, {recursive: true, force: true})
  }
})

test('harmless comments and legal imports keep architecture baseline validation stable', async () => {
  const root = await createContrastRepository()
  try {
    const original = await generateArchitectureBaseline(root)
    validateArchitectureBaseline(original, root)
    const originalSignatures = writerSignatures(original)
    const writerPath = original.stateWriters[0]?.file
    assert.ok(writerPath)
    const originalLines = writerLines(original, writerPath)
    assert.ok(originalLines.length > 0)

    const writerFile = join(root, writerPath)
    const writerSource = await readFile(writerFile, 'utf8')
    await writeFile(writerFile, `// harmless contrast comment\n${writerSource}`, 'utf8')
    const commented = await generateArchitectureBaseline(root)
    validateArchitectureBaseline(commented, root)
    assert.deepEqual(writerSignatures(commented), originalSignatures)
    assert.deepEqual(
      writerLines(commented, writerPath),
      originalLines.map(line => line + 1)
    )
    assert.equal(JSON.stringify(await generateArchitectureBaseline(root)), JSON.stringify(commented))

    const settingsPath = 'src/features/settings/UpdateSettings.tsx'
    const settingsFile = join(root, settingsPath)
    const settingsSource = await readFile(settingsFile, 'utf8')
    await writeFile(settingsFile, `import {requireRandomUuid} from '../../shared/randomUuid'\n${settingsSource}\nexport const contrastLegalUuid = requireRandomUuid\n`, 'utf8')
    const imported = await generateArchitectureBaseline(root)
    validateArchitectureBaseline(imported, root)
    assert.ok(imported.graphs.normal.edges.some(edge => edge.from === settingsPath && edge.to === 'src/shared/randomUuid.ts'))
    assert.deepEqual(writerSignatures(imported), originalSignatures)
    assert.equal(JSON.stringify(await generateArchitectureBaseline(root)), JSON.stringify(imported))
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('shared refactor resume samples replay through production resume policy', async () => {
  const samples = await loadRefactorSamples()
  const {preferences, checkpoints} = samples.legacyQueue.resumeReplay
  for (const checkpoint of checkpoints) {
    const policy = resumePolicy.automaticResumePolicy(preferences.resumeThresholdSeconds, checkpoint.durationSeconds, checkpoint.collection)
    const restored = resumePolicy.automaticResumePosition(checkpoint.positionSeconds, checkpoint.durationSeconds, policy)
    assert.equal(restored, checkpoint.expectedPositionSeconds, checkpoint.id)
    assert.equal(restored > 0, checkpoint.expectedRestore, checkpoint.id)
  }
})

test('shared refactor legacy queue snapshot replays through production legacyQueue', async () => {
  const samples = await loadRefactorSamples()
  const state = samples.legacyQueue.legacyLocalStorageSnapshot.state
  const model = playbackQueue.legacyQueue(state)
  assert.equal(model.queueId, state.queueId)
  assert.equal(model.entries.length, 2)
  assert.ok(model.current)
  assert.equal(model.current, model.entries[0].queueEntryId)
  assert.equal(model.entries[0].track.id, 'bilibili:BV1xx411c7mD:1001')
  assert.deepEqual(
    playbackQueue.readyTracks(model).map(track => track.id),
    ['bilibili:BV1xx411c7mD:1001', 'bilibili:BV1xx411c7mD:1002']
  )
})

test('shared refactor samples are sanitized and offline replay is deterministic', async () => {
  const samples = await loadRefactorSamples()
  for (const section of ['legacyQueue', 'legacyDatabase', 'legacyPluginPackages']) {
    assert.ok(samples[section].references.length > 0, `${section} references existing fixtures`)
  }
  const strings = collectStrings(samples)
  for (const value of strings) {
    assert.doesNotMatch(value, /\/Users\/|\/home\/|C:\\Users\\/i, `real user directory leaked: ${value}`)
    assert.doesNotMatch(value, /https?:\/\//i, `external URL leaked: ${value}`)
    assert.doesNotMatch(value, /SESSDATA|bili_jct|Bearer\s|cookie|token/i, `credential keyword leaked: ${value}`)
  }
  const roundtrip = samples.accountSwitchRoundtrip
  const first = replayAccountSwitchRoundtrip(roundtrip)
  const second = replayAccountSwitchRoundtrip(roundtrip)
  assert.deepEqual(first, second)
  assert.deepEqual(replayAccountSwitchRoundtrip(samples), first)
  assert.deepEqual(first.sequence, ['anonymous', 'synthetic-user-a', 'synthetic-user-b', 'synthetic-user-a', 'anonymous'])
  assert.deepEqual(
    first.stages.map(stage => stage.epoch),
    [0, 1, 2, 3, 4]
  )
  assert.deepEqual(
    first.stages.map(stage => stage.uid),
    [null, '100001', '100002', '100001', null]
  )
  assert.equal(first.pending, 0)
  assert.equal(first.staleWriteBackBlocks.total, 5)
  assert.equal(first.staleWriteBackBlocks.writes, 3)
  assert.equal(first.staleWriteBackBlocks.queries, 1)
  assert.equal(first.staleWriteBackBlocks.rollbacks, 1)
  for (const id of first.staleWriteBackBlocks.ids) {
    assert.ok(first.blocked.includes(id))
    assert.ok(!first.applied.includes(id))
  }
  assert.deepEqual(first.staleWriteBackBlocks.ids, ['write-a-queue', 'write-a-aba-stale', 'rollback-b-import', 'write-a-late', 'query-a-playlist'])
  const abaStage = first.stages.find(stage => stage.epoch === 3)
  assert.equal(abaStage.account, 'synthetic-user-a')
  assert.ok(abaStage.blocked.includes('write-a-aba-stale'))
  assert.ok(!abaStage.applied.includes('write-a-aba-stale'))
})
