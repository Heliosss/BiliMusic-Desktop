import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile, stat} from 'node:fs/promises'
import {generateArchitectureBaseline} from '../scripts/architecture-baseline.mjs'
import {loadRefactorSamples, replayAccountSwitchRoundtrip} from './helpers/refactor-samples.mjs'

const baselineFixture = 'tests/fixtures/architecture-baseline.json'
const compareText = (left, right) => {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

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

test('architecture baseline generation is deterministic for the same commit', async () => {
  const first = await generateArchitectureBaseline()
  const second = await generateArchitectureBaseline()
  assert.equal(JSON.stringify(first), JSON.stringify(second))
})

test('checked-in architecture baseline matches generated output', async () => {
  const baseline = await generateArchitectureBaseline()
  const expected = `${JSON.stringify(baseline, null, 2)}\n`
  const actual = await readFile(baselineFixture, 'utf8')
  assert.equal(actual, expected)
})

test('architecture baseline records stable graph, assembly and writer facts', async () => {
  const baseline = await generateArchitectureBaseline()
  for (const name of ['normal', 'largeScreen']) {
    const graph = baseline.graphs[name]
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
    assert.equal(graph.summary.settingsToLargeScreenEdges, 5)
    const assembly = baseline.assembly[name]
    const startup = new Set(assembly.startupRequired)
    const onDemand = new Set(assembly.onDemand)
    for (const file of startup) assert.ok(!onDemand.has(file), `${name} startup and on-demand are disjoint`)
    assert.deepEqual([...new Set([...startup, ...onDemand])].sort(compareText), [...graph.files].sort(compareText))
    assert.ok(isSorted(assembly.startupRequired, compareText))
    assert.ok(isSorted(assembly.onDemand, compareText))
  }
  const externalPlayerWriters = baseline.stateWriters.filter(writer => writer.store === 'usePlayerStore' && writer.external)
  assert.equal(externalPlayerWriters.length, 7)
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
