import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
import {runM5Acceptance} from '../scripts/plugins/m5-acceptance.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const sampleDirectory = join(root, 'packages/plugin-tools/examples/r18-independent-sample')
const cli = join(root, 'packages/plugin-tools/dist/cli.mjs')
const checkNames = ['architectureZeroExceptions', 'compatibilityMatrix', 'lifecycleFiftyCycles', 'zeroLateCommits', 'idlePluginsStartupPerf', 'rollbackDrill', 'endToEndM1ToM5']

test('R18 independent sample validates, builds and round-trips through core and CLI', async () => {
  const manifest = JSON.parse(await readFile(join(sampleDirectory, 'manifest.json'), 'utf8'))
  const mainBytes = await readFile(join(sampleDirectory, 'code/main.js'))
  const uiBytes = await readFile(join(sampleDirectory, 'code/ui.js'))
  const validated = validateManifestObject(structuredClone(manifest))
  assert.deepEqual(validated, manifest)

  const files = new Map([
    ['manifest.json', Buffer.from(JSON.stringify(manifest))],
    ['code/main.js', mainBytes],
    ['code/ui.js', uiBytes]
  ])
  const bytes = buildPluginArchive(files)
  const archive = readPluginArchive(bytes)
  assert.equal(archive.manifest.id, manifest.id)
  assert.equal(archive.manifest.version, manifest.version)
  assert.equal(archive.files.size, files.size)
  for (const [name, expected] of files) {
    assert.deepEqual(Buffer.from(archive.files.get(name) ?? []), Buffer.from(expected), name)
  }

  const temporary = await mkdtemp(join(tmpdir(), 'bilimusic-r18-sample-'))
  try {
    const validateOutput = execFileSync(process.execPath, [cli, 'validate', sampleDirectory], {cwd: root, encoding: 'utf8'})
    assert.equal(validateOutput.trim(), `${manifest.id} ${manifest.version} valid`)

    const outputDirectory = join(temporary, 'build')
    await mkdir(outputDirectory, {recursive: true})
    const firstPath = join(outputDirectory, 'r18-independent-sample-1.bmplugin')
    const secondPath = join(outputDirectory, 'r18-independent-sample-2.bmplugin')
    const firstResult = JSON.parse(execFileSync(process.execPath, [cli, 'build', sampleDirectory, '--output', firstPath], {cwd: root, encoding: 'utf8'}))
    const secondResult = JSON.parse(execFileSync(process.execPath, [cli, 'build', sampleDirectory, '--output', secondPath], {cwd: root, encoding: 'utf8'}))
    assert.equal(firstResult.path, firstPath)
    assert.equal(secondResult.path, secondPath)
    assert.equal(firstResult.sha256, secondResult.sha256)
    const firstBytes = await readFile(firstPath)
    const secondBytes = await readFile(secondPath)
    assert.deepEqual(firstBytes, secondBytes)
    assert.equal(firstResult.sha256, createHash('sha256').update(firstBytes).digest('hex'))
    const builtArchive = readPluginArchive(firstBytes)
    assert.equal(builtArchive.manifest.id, manifest.id)
    assert.equal(builtArchive.manifest.version, manifest.version)
    assert.ok(builtArchive.files.has('code/main.js'))
    assert.ok(builtArchive.files.has('code/ui.js'))
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
})

test('M5 acceptance script passes all seven automated checks and keeps external checks pending', async () => {
  const report = await runM5Acceptance(root)
  assert.equal(report.ok, true)
  assert.deepEqual(Object.keys(report.checks), checkNames)
  for (const name of checkNames) {
    const check = report[name]
    const failures = (check?.assertions ?? []).filter(assertion => !assertion.passed)
    assert.equal(check?.passed, true, `${name} failed assertions: ${JSON.stringify(failures)}`)
    assert.equal(report.checks[name].passed, true, name)
  }

  assert.equal(report.zeroLateCommits.lateCommits, 0)
  assert.equal(report.rollbackDrill.confirmedUserDataLoss, 0)
  assert.equal(report.rollbackDrill.pluginBIntact, true)
  assert.equal(report.rollbackDrill.queueRecoverable, true)
  assert.equal(report.rollbackDrill.builtinDefaultsRecoverable, true)
  assert.equal(report.idlePluginsStartupPerf.extraPersistentWorkers, 0)
  assert.ok(report.idlePluginsStartupPerf.maxP95DeltaMs <= 50)
  assert.deepEqual(
    report.idlePluginsStartupPerf.configurations.map(configuration => configuration.plugins),
    [0, 6, 20]
  )
  for (const configuration of report.idlePluginsStartupPerf.configurations) {
    assert.equal(Object.values(configuration.groups).length, 2)
    for (const group of Object.values(configuration.groups)) {
      assert.equal(group.samples, 60)
      assert.equal(group.extraPersistentWorkers, 0)
      assert.equal(typeof group.p50Ms, 'number')
      assert.equal(typeof group.p95Ms, 'number')
      assert.equal(typeof group.p95DeltaMs, 'number')
    }
  }

  assert.deepEqual(report.independentDeveloperDrill, {
    status: 'pending',
    guide: 'docs/M5_ACCEPTANCE.md',
    sample: 'packages/plugin-tools/examples/r18-independent-sample'
  })
  assert.equal(report.realDeviceVerification.status, 'pending')
  assert.deepEqual(report.realDeviceVerification.targets, ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Car/LargeScreen'])
})
