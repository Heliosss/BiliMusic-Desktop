import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
import {runM5Acceptance, runR18SampleAcceptance} from '../scripts/plugins/m5-acceptance.mjs'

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

  assert.equal(report.realHostChecks.status, 'passed')
  assert.equal(report.realHostChecks.passed, true)
  for (const name of ['architectureZeroExceptions', 'cargoPlatformIsolation', 'compatibilityLock', 'signedCatalogAndInstaller', 'newPackageArchive', 'allExtensionsDisabled', 'lifecycleFiftyCycles', 'zeroLateCommits', 'rollbackDrill', 'endToEndM1ToM5']) {
    assert.equal(report.realHostChecks.checks[name]?.passed, true, `realHostChecks.${name}`)
  }
  assert.equal(report.ruleAndMicroBenchChecks.status, 'passed')
  assert.equal(report.ruleAndMicroBenchChecks.passed, true)
  assert.equal(report.ruleAndMicroBenchChecks.checks.compatibilityRules.passed, true)
  const microBench = report.ruleAndMicroBenchChecks.checks.idleRegistryMicroBench
  assert.equal(microBench.passed, true)
  assert.equal(microBench.measuresWholeDeviceFirstFrame, false)
  assert.equal(microBench.measuresPersistentNativeWorker, false)
  assert.match(microBench.disclaimer, /不代表整机冷启动首帧|不代表整机首帧/)
  assert.equal(report.idleRegistryMicroBench.metricScope, 'node-host-registry-and-session-index')

  assert.equal(report.compatibilityMatrix.compatibilityLock.passed, true)
  assert.equal(report.compatibilityMatrix.compatibilityLock.comparison.ok, true)
  assert.equal(report.compatibilityMatrix.signedCatalogAndInstaller.passed, true)
  assert.equal(report.compatibilityMatrix.signedCatalogAndInstaller.packageStatus, 'verified')
  assert.equal(report.compatibilityMatrix.signedCatalogAndInstaller.tamperStatus, 'verified')
  assert.equal(report.compatibilityMatrix.signedCatalogAndInstaller.officialReleaseStatus, 'pending')
  assert.equal(report.compatibilityMatrix.cargoIsolation.passed, true)
  assert.equal(report.endToEndM1ToM5.standardPageOpened, true)
  assert.equal(report.endToEndM1ToM5.standardPageRefreshHandled, true)
  assert.equal(report.endToEndM1ToM5.playListCalls, 1)
  assert.deepEqual(report.endToEndM1ToM5.providerContracts, ['bilimusic.content.browse', 'bilimusic.content.resolve'])

  assert.equal(report.lifecycleFiftyCycles.passed, true)
  assert.equal(report.lifecycleFiftyCycles.metrics.observedState.workspace.visibleBefore, 1)
  assert.equal(report.lifecycleFiftyCycles.metrics.observedState.workspace.visibleAfter, 0)
  assert.equal(report.lifecycleFiftyCycles.metrics.observedState.directory.afterClose.refreshSignalAborted, true)

  assert.equal(report.zeroLateCommits.lateCommits, 0)
  assert.equal(report.rollbackDrill.confirmedUserDataLoss, 0)
  assert.equal(report.rollbackDrill.pluginBIntact, true)
  assert.equal(report.rollbackDrill.queueRecoverable, true)
  assert.equal(report.rollbackDrill.builtinDefaultsRecoverable, true)
  assert.equal(report.rollbackDrill.builtinAvailable, true)
  assert.equal(report.rollbackDrill.recoveryAvailable, true)
  assert.equal(report.rollbackDrill.tamperDetection.queueTamperDetected, true)
  assert.equal(report.rollbackDrill.tamperDetection.pluginBTamperDetected, true)
  assert.deepEqual(
    report.rollbackDrill.rustHostTests.map(test => test.passed),
    [true, true, true]
  )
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

  assert.equal(report.pendingExternalChecks.status, 'pending')
  assert.equal(report.pendingExternalChecks.independentDeveloperDrill.status, 'pending')
  assert.equal(report.pendingExternalChecks.realDeviceVerification.status, 'pending')
  assert.equal(report.pendingExternalChecks.coldStartFirstFrameAndPersistentWorker.status, 'pending')
  assert.equal(report.pendingExternalChecks.officialReleaseComparison.status, 'pending')
  assert.equal(report.pendingExternalChecks.officialReleaseComparison.package, 'licpp.music-charts@0.2.4')
  assert.equal(report.pendingExternalChecks.upstreamIntegration.status, 'pending')
  assert.deepEqual(report.pendingExternalChecks.upstreamIntegration.prs, ['#220', '#222'])
  assert.deepEqual(report.independentDeveloperDrill, {
    status: 'pending',
    guide: 'docs/M5_ACCEPTANCE.md',
    sample: 'packages/plugin-tools/examples/r18-independent-sample'
  })
  assert.equal(report.realDeviceVerification.status, 'pending')
  assert.deepEqual(report.realDeviceVerification.targets, ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Car/LargeScreen'])
})

test('R18 deliberate activate(sdk) failure still packages but fails real runtime acceptance', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'bilimusic-r18-activate-fault-'))
  try {
    const copied = join(temporary, 'sample')
    await cp(sampleDirectory, copied, {recursive: true})
    const mainPath = join(copied, 'code/main.js')
    const mainSource = await readFile(mainPath, 'utf8')
    const injected = mainSource.replace('export function activate(sdk) {', "export function activate(sdk) {\n  throw new Error('review deliberate init failure')")
    assert.notEqual(injected, mainSource)
    await writeFile(mainPath, injected, 'utf8')

    const manifest = JSON.parse(await readFile(join(copied, 'manifest.json'), 'utf8'))
    const files = new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', await readFile(mainPath)],
      ['code/ui.js', await readFile(join(copied, 'code/ui.js'))]
    ])
    const archive = readPluginArchive(buildPluginArchive(files))
    assert.equal(archive.manifest.id, manifest.id)
    assert.match(Buffer.from(archive.files.get('code/main.js')).toString('utf8'), /review deliberate init failure/)

    const result = await runR18SampleAcceptance(root, {sampleDirectory: copied})
    assert.equal(result.passed, false)
    assert.match(result.error, /review deliberate init failure/)
    assert.ok(result.assertions.some(assertion => !assertion.passed && JSON.stringify(assertion).includes('review deliberate init failure')))
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
})

test('R18 faulty standard page factory fails real runtime acceptance', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'bilimusic-r18-ui-fault-'))
  try {
    const copied = join(temporary, 'sample')
    await cp(sampleDirectory, copied, {recursive: true})
    const uiPath = join(copied, 'code/ui.js')
    const uiSource = await readFile(uiPath, 'utf8')
    const injected = uiSource.replace('export default defineView((root, initial) => {', "export default defineView((root, initial) => {\n  throw new Error('review deliberate ui failure')")
    assert.notEqual(injected, uiSource)
    await writeFile(uiPath, injected, 'utf8')
    const result = await runR18SampleAcceptance(root, {sampleDirectory: copied})
    assert.equal(result.passed, false)
    assert.match(result.error, /standard page rendering failed|review deliberate ui failure/)
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
})
