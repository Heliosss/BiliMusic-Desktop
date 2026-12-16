import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildPluginArchive, readPluginArchive, validateManifestObject} from '@bilimusic/plugin-tools/core'
import {formatAcceptanceFailureDiagnostics, runM5Acceptance, runR18SampleAcceptance} from '../scripts/plugins/m5-acceptance.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const sampleDirectory = join(root, 'packages/plugin-tools/examples/r18-independent-sample')
const cli = join(root, 'packages/plugin-tools/dist/cli.mjs')
const checkNames = ['architectureZeroExceptions', 'compatibilityMatrix', 'lifecycleFiftyCycles', 'zeroLateCommits', 'idlePluginsStartupPerf', 'rollbackDrill', 'endToEndM1ToM5']
const globalKeys = ['__m5Host', 'window', 'document', 'localStorage', 'sessionStorage', 'Audio', 'HTMLElement', 'requestAnimationFrame', 'customElements']

function snapshotGlobals() {
  return new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
}

function assertGlobalsRestored(before) {
  for (const [key, descriptor] of before) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, key), descriptor, `global ${key} must be restored`)
  }
}

function assertCleanup(cleanup, label = 'cleanup') {
  assert.ok(cleanup, `${label} details missing`)
  assert.equal(cleanup.closed, true, `${label}.closed`)
  assert.equal(cleanup.sessionAborted, true, `${label}.sessionAborted`)
  assert.equal(cleanup.standardPages, 0, `${label}.standardPages`)
  assert.equal(cleanup.standardWorkers, 0, `${label}.standardWorkers`)
  assert.equal(cleanup.activeSubscriptions, 0, `${label}.activeSubscriptions`)
  assert.equal(cleanup.invokeRestored, true, `${label}.invokeRestored`)
  assert.equal(cleanup.sdkDisposed, true, `${label}.sdkDisposed`)
  assert.equal(cleanup.contentSourceAborted, true, `${label}.contentSourceAborted`)
}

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

test('M5 acceptance Node layer passes all seven automated checks and never claims full acceptance when Rust host tests are skipped', async () => {
  const report = await runM5Acceptance(root, {includeRustHostTests: false})
  const diagnostics = formatAcceptanceFailureDiagnostics(report)
  assert.deepEqual(Object.keys(report.checks), checkNames, diagnostics)
  for (const name of checkNames) {
    const check = report[name]
    const failures = (check?.assertions ?? []).filter(assertion => !assertion.passed)
    assert.equal(check?.passed, true, `${name} failed assertions: ${JSON.stringify(failures)}\n${diagnostics}`)
    assert.equal(report.checks[name].passed, true, `${name}\n${diagnostics}`)
  }
  assert.equal(report.nodeChecksPassed, true, diagnostics)
  assert.equal(report.nativeHostVerified, false, diagnostics)
  assert.equal(report.fullAcceptance, false, diagnostics)
  assert.equal(report.ok, false, diagnostics)
  assert.equal(report.includeRustHostTests, false, diagnostics)
  assert.equal(report.rollbackDrill.rustHostVerification, 'not_executed', diagnostics)
  assert.match(report.rollbackDrill.rustHostVerificationReason ?? '', /includeRustHostTests=false|Node-only/)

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
  assert.equal(report.endToEndM1ToM5.acceptedPlayListCalls, 1)
  assert.deepEqual(report.endToEndM1ToM5.providerContracts, ['bilimusic.content.browse', 'bilimusic.content.resolve'])
  assert.equal(report.endToEndM1ToM5.queueFromButton.sourceEntryIds.join(','), 'sample-1,sample-2,sample-3')
  assert.equal(report.endToEndM1ToM5.queueFromButton.entries[0].status, 'ready')
  assert.equal(report.endToEndM1ToM5.queueFromButton.entries[0].trackBvid, 'BV1r18samp01')
  assert.equal(report.endToEndM1ToM5.manualReplacement.before.queueId, report.endToEndM1ToM5.queueFromButton.queueId)
  assert.equal(report.endToEndM1ToM5.manualReplacement.after.queueId, report.endToEndM1ToM5.queueFromButton.queueId)
  assert.equal(report.endToEndM1ToM5.manualReplacement.after.queueEntryId, report.endToEndM1ToM5.manualReplacement.before.queueEntryId)
  assert.equal(report.endToEndM1ToM5.manualReplacement.after.sourceEntryId, 'sample-2')
  assert.equal(report.endToEndM1ToM5.manualReplacement.resolveDelta, 0)
  assert.equal(report.endToEndM1ToM5.queueAdvance.method, 'engine.advance')
  assert.equal(report.endToEndM1ToM5.queueAdvance.queueId, report.endToEndM1ToM5.queueFromButton.queueId)
  assert.equal(report.endToEndM1ToM5.queueAdvanceVerification.covers, '队列前后切换（engine.advance）')
  assert.equal(report.endToEndM1ToM5.queueAdvanceVerification.realLockScreenAndMediaKeys, 'pending-real-device')
  assert.equal(report.endToEndM1ToM5.manualReplacementRetained, true)
  assert.equal(report.endToEndM1ToM5.singleStepAdvance, true)
  assert.ok(report.endToEndM1ToM5.substitutionBoundary.length >= 4)
  assertCleanup(report.endToEndM1ToM5.cleanup, 'endToEndM1ToM5.cleanup')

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
  assert.equal(report.rollbackDrill.nativeHostVerified, false)
  assert.deepEqual(report.rollbackDrill.rustHostTests, [])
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
  const expectedDevices = {status: 'pending', targets: ['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'Car/LargeScreen', 'HarmonyOS']}
  assert.deepEqual(report.realDeviceVerification, expectedDevices)
  assert.deepEqual(report.pendingExternalChecks.realDeviceVerification, expectedDevices)
  const deviceCheck = report.pendingExternalChecks.items.find(item => item.id === 'multiPlatformRealDeviceAcceptance')
  assert.deepEqual(deviceCheck, {id: 'multiPlatformRealDeviceAcceptance', ...expectedDevices})
})

test('M5 acceptance Cargo failures report exit code 101 and zero matched tests with diagnostics', async () => {
  const filters = ['legacy_storage_import_restarts_and_uninstall_can_retain_or_remove_private_data', 'signed_desktop_activation_grants_update_and_rollback_are_local', 'signed_theme_install_enable_and_reset_preserve_other_plugins_and_restart_state']
  const threePassingAssertions = []
  const exit101Runner = args => {
    assert.ok(args.includes('--lib'), 'Cargo runner must request the desktop lib tests')
    assert.ok(args.includes('--locked'), 'Cargo runner must keep lockfile validation')
    threePassingAssertions.push(args.filter(arg => filters.includes(arg)))
    return {
      status: 101,
      signal: null,
      stdout: 'running 1 test\ntest infrastructure::plugins::tests::legacy_storage_import_restarts_and_uninstall_can_retain_or_remove_private_data ... FAILED\n',
      stderr: "thread 'main' panicked at src-tauri/src/infrastructure/plugins/mod.rs:42: review cargo exit 101\n"
    }
  }
  const exit101Report = await runM5Acceptance(root, {rustTestRunner: exit101Runner})
  assert.equal(threePassingAssertions.length, 3)
  assert.equal(exit101Report.ok, false)
  assert.equal(exit101Report.nodeChecksPassed, true)
  assert.equal(exit101Report.nativeHostVerified, false)
  assert.equal(exit101Report.fullAcceptance, false)
  assert.equal(exit101Report.rollbackDrill.passed, false)
  assert.equal(exit101Report.rollbackDrill.rustHostVerification, 'failed')
  assert.equal(exit101Report.rollbackDrill.rustHostTests.length, 3)
  assert.ok(exit101Report.rollbackDrill.rustHostTests.every(test => test.status === 101 && test.signal === null && test.passed === false && test.stderrSummary.includes('review cargo exit 101')))
  const exit101Diagnostics = formatAcceptanceFailureDiagnostics(exit101Report)
  assert.match(exit101Diagnostics, /rollbackDrill/)
  for (const filter of filters) assert.ok(exit101Diagnostics.includes(filter), `diagnostics must include failing filter ${filter}`)
  assert.match(exit101Diagnostics, /status=101/)
  assert.match(exit101Diagnostics, /review cargo exit 101/)

  const zeroMatchedRunner = () => ({
    status: 0,
    signal: null,
    stdout: 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n',
    stderr: ''
  })
  const zeroMatchedReport = await runM5Acceptance(root, {rustTestRunner: zeroMatchedRunner})
  assert.equal(zeroMatchedReport.ok, false)
  assert.equal(zeroMatchedReport.nodeChecksPassed, true)
  assert.equal(zeroMatchedReport.nativeHostVerified, false)
  assert.equal(zeroMatchedReport.fullAcceptance, false)
  assert.equal(zeroMatchedReport.rollbackDrill.passed, false)
  assert.equal(zeroMatchedReport.rollbackDrill.rustHostVerification, 'failed')
  assert.ok(zeroMatchedReport.rollbackDrill.rustHostTests.every(test => test.status === 0 && test.passed === false && test.runningCount === 0 && test.passedCount === 0 && test.matchedTests === 0))
  const zeroMatchedDiagnostics = formatAcceptanceFailureDiagnostics(zeroMatchedReport)
  assert.match(zeroMatchedDiagnostics, /rollbackDrill/)
  for (const filter of filters) assert.ok(zeroMatchedDiagnostics.includes(filter), `diagnostics must include zero-match filter ${filter}`)
  assert.match(zeroMatchedDiagnostics, /matchedTests=0/)
  assert.match(zeroMatchedDiagnostics, /running 0 tests/)

  const timeoutRunner = () => ({
    status: null,
    signal: 'SIGTERM',
    error: Object.assign(new Error('spawnSync cargo ETIMEDOUT'), {code: 'ETIMEDOUT'}),
    stdout: 'running 1 test\n',
    stderr: ''
  })
  const timeoutReport = await runM5Acceptance(root, {rustTestRunner: timeoutRunner})
  assert.equal(timeoutReport.ok, false)
  assert.equal(timeoutReport.nodeChecksPassed, true)
  assert.equal(timeoutReport.nativeHostVerified, false)
  assert.equal(timeoutReport.fullAcceptance, false)
  assert.equal(timeoutReport.rollbackDrill.passed, false)
  assert.equal(timeoutReport.rollbackDrill.rustHostVerification, 'failed')
  assert.ok(timeoutReport.rollbackDrill.rustHostTests.every(test => test.status === null && test.signal === 'SIGTERM' && test.error === 'spawnSync cargo ETIMEDOUT' && test.passed === false))
  const timeoutDiagnostics = formatAcceptanceFailureDiagnostics(timeoutReport)
  assert.match(timeoutDiagnostics, /signal=SIGTERM/)
  assert.match(timeoutDiagnostics, /error=spawnSync cargo ETIMEDOUT/)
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

    const globals = snapshotGlobals()
    const result = await runR18SampleAcceptance(root, {sampleDirectory: copied})
    assertGlobalsRestored(globals)
    assert.equal(result.passed, false)
    assert.match(result.error, /review deliberate init failure/)
    assert.ok(result.assertions.some(assertion => !assertion.passed && JSON.stringify(assertion).includes('review deliberate init failure')))
    assertCleanup(result.cleanup, 'activate failure cleanup')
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
    const globals = snapshotGlobals()
    const result = await runR18SampleAcceptance(root, {sampleDirectory: copied})
    assertGlobalsRestored(globals)
    assert.equal(result.passed, false)
    assert.match(result.error, /standard page rendering failed|review deliberate ui failure/)
    assertCleanup(result.cleanup, 'ui failure cleanup')
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
})

test('R18 modified independent sample title and candidate video enter the real button-created queue', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'bilimusic-r18-modified-sample-'))
  try {
    const copied = join(temporary, 'sample')
    await cp(sampleDirectory, copied, {recursive: true})
    const mainPath = join(copied, 'code/main.js')
    const mainSource = await readFile(mainPath, 'utf8')
    const withTitle = mainSource.replace("title: '独立样本 第一首'", "title: '独立修改样本 新标题'")
    const withVideo = withTitle.replace("'sample-1': 'BV1r18samp01'", "'sample-1': 'BV1r18mod001'")
    assert.notEqual(withTitle, mainSource)
    assert.notEqual(withVideo, withTitle)
    assert.doesNotMatch(withVideo, /BV1r18samp01/, 'modified sample must not keep the original sample-1 candidate')
    await writeFile(mainPath, withVideo, 'utf8')

    const globals = snapshotGlobals()
    const result = await runR18SampleAcceptance(root, {
      sampleDirectory: copied,
      sampleExpectations: {firstTitle: '独立修改样本 新标题', firstBvid: 'BV1r18mod001'},
      videoDetails: {BV1r18mod001: {title: '修改后的候选视频', cid: 7, durationSeconds: 180}}
    })
    assertGlobalsRestored(globals)
    assert.equal(result.passed, true, JSON.stringify(result.assertions.filter(assertion => !assertion.passed)))
    assert.equal(result.queueFromButton.sourceEntryIds.join(','), 'sample-1,sample-2,sample-3')
    assert.equal(result.queueFromButton.titles[0], '独立修改样本 新标题')
    assert.equal(result.queueFromButton.entries[0].title, '独立修改样本 新标题')
    assert.equal(result.queueFromButton.entries[0].trackBvid, 'BV1r18mod001')
    assert.equal(result.queueFromButton.entries[0].trackId, 'bilibili:BV1r18mod001:7')
    assert.equal(result.queueFromButton.position.queueId, result.queueFromButton.queueId)
    assert.equal(result.queueFromButton.queueEntryId, result.queueFromButton.position.current)
    assert.equal(result.queueFromButton.resolveRequests.length, 1)
    assert.equal(result.queueFromButton.resolveRequests[0].sourceEntryId, 'sample-1')
    assert.deepEqual(result.queueFromButton.videoDetailRequests, ['BV1r18mod001'])
    assert.equal(result.playedTracks[0].id, 'bilibili:BV1r18mod001:7')
    assert.equal(result.playedTracks[0].title, '修改后的候选视频')
    assert.equal(result.playedTracks[0].bvid, 'BV1r18mod001')
    assert.ok(result.audioPlayLog[0].src.includes(encodeURIComponent('bilibili:BV1r18mod001:7')))
    assertCleanup(result.cleanup, 'modified sample cleanup')
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
})

test('R18 broken production player.playList entry fails acceptance and reports the injected cause', async () => {
  const sourcePath = join(root, 'src/features/plugins/entryHandlers.ts')
  const originalSource = await readFile(sourcePath, 'utf8')
  const injectBrokenPlaylist = {
    name: 'r18-test-broken-player-play-list',
    setup(build) {
      build.onLoad({filter: /src[\\/]features[\\/]plugins[\\/]entryHandlers\.ts$/}, async args => {
        assert.equal(args.path, sourcePath)
        const source = await readFile(args.path, 'utf8')
        const needle = "    'player.playList': (session, call) => {\n"
        assert.ok(source.includes(needle), 'entryHandlers player.playList anchor must exist')
        const contents = source.replace(needle, `${needle}      throw new Error('review broken playlist')\n`)
        return {contents, loader: 'ts'}
      })
    }
  }
  const globals = snapshotGlobals()
  const result = await runR18SampleAcceptance(root, {buildPlugins: [injectBrokenPlaylist]})
  assertGlobalsRestored(globals)
  assert.equal(await readFile(sourcePath, 'utf8'), originalSource, 'fault injection must stay in memory')
  assert.equal(result.passed, false)
  assert.match(result.error, /review broken playlist/)
  assert.ok(result.assertions.some(assertion => !assertion.passed && assertion.label === 'standard page play event invokes real entryHandlers player.playList and returns the actual EntryPlayer queue' && JSON.stringify(assertion).includes('review broken playlist')))
  assert.ok(result.hostErrors.some(entry => entry.method === 'player.playList' && entry.stage === 'handler' && entry.message === 'review broken playlist'))
  assert.equal(result.playListCalls, 0)
  assert.equal(result.acceptedPlayListCalls, 0)
  assert.equal(result.playedTracks?.length ?? 0, 0)
  assertCleanup(result.cleanup, 'broken playlist cleanup')
})

test('R18 player.playList without a valid user gesture is rejected by real entryHandlers observably', async () => {
  const globals = snapshotGlobals()
  const result = await runR18SampleAcceptance(root, {suppressViewGesture: true})
  assertGlobalsRestored(globals)
  assert.equal(result.passed, false)
  assert.match(result.error, /permission_denied/)
  assert.match(result.error, /主动触发/)
  const rejected = result.hostErrors?.find(entry => entry.method === 'player.playList' && entry.stage === 'handler')
  assert.ok(rejected, 'raw host rejection must be observable')
  assert.equal(rejected.code, 'permission_denied')
  assert.equal(rejected.message, '需要在使用此插件时主动触发操作')
  assert.equal(rejected.context.userInitiated, false)
  assert.ok(result.assertions.some(assertion => !assertion.passed && assertion.label === 'standard page play event invokes real entryHandlers player.playList and returns the actual EntryPlayer queue' && JSON.stringify(assertion).includes('permission_denied')))
  assert.equal(result.playListCalls, 0)
  assert.equal(result.acceptedPlayListCalls, 0)
  assert.equal(result.queueFromButton, undefined)
  assert.equal(result.playedTracks?.length ?? 0, 0)
  assertCleanup(result.cleanup, 'gesture rejection cleanup')
})
