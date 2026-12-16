import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash, generateKeyPairSync} from 'node:crypto'
import {appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname, join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {collectCompatMatrix, compareCompatLock, createCompatLock, evaluateCfgExpression, evaluateCfgWithFacts, loadRustcCfgFacts, SUPPORTED_TARGETS, validateCompatMatrix, verifyCatalogAndInstallerMatrix} from '../scripts/plugins/m5-compat-matrix.mjs'
import {buildCatalog} from '../scripts/plugins/catalog.mjs'
import {HOST_API_VERSION, PLUGIN_PLATFORMS, PluginError, validateManifest} from '../packages/plugin-sdk/contract.mjs'
import {buildPluginArchive} from '../packages/plugin-tools/dist/archive.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const scriptPath = join(root, 'scripts/plugins/m5-compat-matrix.mjs')
const REPO_FILES = [
  'package.json',
  'src-tauri/Cargo.toml',
  'packages/plugin-sdk/package.json',
  'packages/plugin-ui/package.json',
  'packages/plugin-tools/package.json',
  'packages/plugin-sdk/contract.mjs',
  'packages/plugin-sdk/permissions.json',
  'packages/plugin-sdk/limits.json',
  'scripts/plugins/catalog.mjs',
  'scripts/plugins/schema.mjs',
  'tests/fixtures/ui-plugin/protocols.json',
  'tests/fixtures/refactor-samples.json',
  'crates/plugin-platform-codec/Cargo.toml',
  'packages/plugin-platform/platform.js',
  'packages/plugin-platform/fixtures/codec-conformance.json',
  'packages/plugin-platform/globals.d.mts',
  'packages/plugin-platform/logic.d.mts',
  'packages/plugin-platform/standard.d.mts',
  'packages/plugin-platform/package.json'
]
const baselineSha = 'a'.repeat(40)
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

  assert.equal(matrix.upstream.pluginPlatformCodec.status, 'present')
  assert.equal(matrix.upstream.pluginPlatformCodec.pr, '#220')
  assert.equal(matrix.upstream.pluginPlatformCodec.owner, 'Sunsy30')
  assert.equal(matrix.upstream.pluginPlatform.status, 'present')
  assert.equal(matrix.upstream.pluginPlatform.pr, '#220')
  assert.equal(matrix.upstream.runtimeFix.status, 'present')
  assert.equal(matrix.upstream.runtimeFix.pr, '#222')
  assert.equal(matrix.upstream.runtimeFix.owner, 'Sunsy30')

  const contractFiles = Object.keys(matrix.contracts.digests)
  assert.equal(contractFiles.length, 12)
  assert.ok(contractFiles.includes('packages/plugin-platform/platform.js'))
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
  const {globalDependencies, targetBlocks, violations, isolated, effectiveDependenciesByTarget} = matrix.platformDependencies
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

  assert.deepEqual(Object.keys(effectiveDependenciesByTarget).toSorted(), ['android', 'harmony', 'ios', 'linux', 'macos', 'windows'])
  assert.ok(effectiveDependenciesByTarget.windows.includes('winreg'))
  assert.ok(!effectiveDependenciesByTarget.linux.includes('winreg'))
  assert.ok(effectiveDependenciesByTarget.macos.includes('objc2'))
  assert.ok(!effectiveDependenciesByTarget.windows.includes('objc2'))
  assert.ok(effectiveDependenciesByTarget.android.includes('tauri-plugin-android-player'))
  assert.ok(effectiveDependenciesByTarget.linux.includes('gtk'))
  assert.ok(!effectiveDependenciesByTarget.harmony.includes('gtk'))

  assert.equal(evaluateCfgExpression('all(target_os = "linux", not(target_env = "ohos"))', 'linux'), true)
  assert.equal(evaluateCfgExpression('all(target_os = "linux", not(target_env = "ohos"))', 'harmony'), false)
  assert.equal(evaluateCfgExpression('all(target_os = "linux", not(target_env = "ohos"))', 'android'), false)
  assert.equal(evaluateCfgExpression('any(target_os = "linux", target_env = "ohos")', 'harmony'), true)
  assert.equal(evaluateCfgExpression('not(any(target_os = "android", target_os = "ios"))', 'macos'), true)
  assert.equal(evaluateCfgExpression('not(any(target_os = "android", target_os = "ios"))', 'android'), false)
  assert.equal(evaluateCfgExpression('not(target_os = "android")', 'ios'), true)
  assert.equal(evaluateCfgExpression('unix', 'macos'), true)
  assert.equal(evaluateCfgExpression('windows', 'windows'), true)
  assert.equal(evaluateCfgExpression('desktop', 'linux'), true)
  assert.equal(evaluateCfgExpression('desktop', 'android'), false)
  assert.equal(evaluateCfgExpression('mobile', 'ios'), true)
  assert.equal(evaluateCfgExpression('target_family = "unix"', 'ios'), true)
  assert.throws(() => evaluateCfgExpression('any(target_os = "linux"', 'linux'))
})

function prepareTempCargoTargets(directory) {
  const placeholderFiles = ['src-tauri/src/lib.rs', 'src-tauri/src/main.rs', 'src-tauri/build.rs', 'native/android-player/src/lib.rs', 'native/android-player/build.rs', 'native/ios-player/src/lib.rs']
  for (const file of placeholderFiles) {
    const target = join(directory, file)
    mkdirSync(dirname(target), {recursive: true})
    writeFileSync(target, '')
  }
  for (const crate of ['android-player', 'ios-player']) {
    cpSync(join(root, 'native', crate, 'Cargo.toml'), join(directory, 'native', crate, 'Cargo.toml'))
  }
}

function setCargoManifest(directory, transform) {
  const cargoPath = join(directory, 'src-tauri/Cargo.toml')
  writeFileSync(cargoPath, transform(readFileSync(cargoPath, 'utf8')))
  return cargoPath
}

function makeTempRepo(t) {
  const directory = mkdtempSync(join(tmpdir(), 'r17-compat-repo-'))
  t.after(() => rmSync(directory, {recursive: true, force: true}))
  for (const file of REPO_FILES) {
    const target = join(directory, file)
    mkdirSync(dirname(target), {recursive: true})
    cpSync(join(root, file), target)
  }
  prepareTempCargoTargets(directory)
  const matrix = collectCompatMatrix(directory, {baselineSha})
  const lock = createCompatLock(matrix)
  const lockPath = join(directory, 'compat-lock.json')
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
  return {directory, matrix, lock, lockPath}
}

function runCompatCli(args, cwd = root) {
  return spawnSync(process.execPath, [scriptPath, ...args], {cwd, encoding: 'utf8'})
}

test('Cargo cfg expressions are fully evaluated and reject non-target dependency leaks', t => {
  const cases = []

  // 1. Windows dependency widened to include Linux via any(...).
  const anyCase = makeTempRepo(t)
  const anyCargo = readFileSync(join(anyCase.directory, 'src-tauri/Cargo.toml'), 'utf8')
  writeFileSync(join(anyCase.directory, 'src-tauri/Cargo.toml'), anyCargo.replace(`[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(any(target_os = "windows", target_os = "linux"))'.dependencies]`))
  const anyMatrix = collectCompatMatrix(anyCase.directory, {baselineSha})
  const anyValidation = validateCompatMatrix(anyMatrix)
  assert.equal(anyValidation.ok, false)
  assert.ok(anyValidation.problems.some(problem => problem.includes('winreg') && problem.includes('cfg(any(target_os = "windows", target_os = "linux"))') && problem.includes('linux')))
  assert.equal(anyMatrix.platformDependencies.isolated, false)
  assert.ok(anyMatrix.platformDependencies.effectiveDependenciesByTarget.linux.includes('winreg'))
  assert.equal(anyMatrix.platformDependencies.rejectedByRule.winreg.includes('linux'), true)
  const anyCli = runCompatCli(['--check', '--root', anyCase.directory, '--lock', anyCase.lockPath, '--baseline', baselineSha])
  assert.notEqual(anyCli.status, 0)
  assert.match(anyCli.stderr, /winreg/)
  assert.match(anyCli.stderr, /linux/)
  cases.push(anyValidation)

  // 2. not(target_os = "macos") must not carry winreg to Linux/Android/iOS/Harmony.
  const notCase = makeTempRepo(t)
  const notCargo = readFileSync(join(notCase.directory, 'src-tauri/Cargo.toml'), 'utf8')
  writeFileSync(join(notCase.directory, 'src-tauri/Cargo.toml'), notCargo.replace(`[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(not(target_os = "macos"))'.dependencies]`))
  const notMatrix = collectCompatMatrix(notCase.directory, {baselineSha})
  const notValidation = validateCompatMatrix(notMatrix)
  assert.equal(notValidation.ok, false)
  const notProblem = notValidation.problems.find(problem => problem.includes('winreg'))
  assert.ok(notProblem)
  assert.match(notProblem, /not\(target_os = "macos"\)/)
  for (const platform of ['linux', 'android', 'ios', 'harmony']) assert.ok(notProblem.includes(platform))
  const notCli = runCompatCli(['--check', '--root', notCase.directory, '--lock', notCase.lockPath, '--baseline', baselineSha])
  assert.notEqual(notCli.status, 0)
  assert.match(notCli.stderr, /winreg/)
  assert.match(notCli.stderr, /harmony/)
  cases.push(notValidation)

  // 3. gtk leaks into harmony without the explicit not(target_env = "ohos") guard.
  const harmonyCase = makeTempRepo(t)
  const harmonyCargo = readFileSync(join(harmonyCase.directory, 'src-tauri/Cargo.toml'), 'utf8')
  writeFileSync(join(harmonyCase.directory, 'src-tauri/Cargo.toml'), harmonyCargo.replace(`[target.'cfg(all(target_os = "linux", not(target_env = "ohos")))'.dependencies]`, `[target.'cfg(target_os = "linux")'.dependencies]`))
  const harmonyMatrix = collectCompatMatrix(harmonyCase.directory, {baselineSha})
  const harmonyValidation = validateCompatMatrix(harmonyMatrix)
  assert.equal(harmonyValidation.ok, false)
  const harmonyProblem = harmonyValidation.problems.find(problem => problem.includes('gtk'))
  assert.ok(harmonyProblem)
  assert.match(harmonyProblem, /harmony/)
  assert.ok(harmonyMatrix.platformDependencies.effectiveDependenciesByTarget.harmony.includes('gtk'))
  assert.equal(harmonyMatrix.platformDependencies.effectiveDependenciesByTarget.linux.includes('gtk'), true)
  const harmonyCli = runCompatCli(['--check', '--root', harmonyCase.directory, '--lock', harmonyCase.lockPath, '--baseline', baselineSha])
  assert.notEqual(harmonyCli.status, 0)
  assert.match(harmonyCli.stderr, /gtk/)
  assert.match(harmonyCli.stderr, /harmony/)
  cases.push(harmonyValidation)

  // 4. any(target_os = "linux", target_env = "ohos") also leaks gtk into harmony.
  const anyOhosCase = makeTempRepo(t)
  const anyOhosCargo = readFileSync(join(anyOhosCase.directory, 'src-tauri/Cargo.toml'), 'utf8')
  writeFileSync(join(anyOhosCase.directory, 'src-tauri/Cargo.toml'), anyOhosCargo.replace(`[target.'cfg(all(target_os = "linux", not(target_env = "ohos")))'.dependencies]`, `[target.'cfg(any(target_os = "linux", target_env = "ohos"))'.dependencies]`))
  const anyOhosMatrix = collectCompatMatrix(anyOhosCase.directory, {baselineSha})
  const anyOhosValidation = validateCompatMatrix(anyOhosMatrix)
  assert.equal(anyOhosValidation.ok, false)
  assert.ok(anyOhosValidation.problems.some(problem => problem.includes('gtk') && problem.includes('harmony')))
  cases.push(anyOhosValidation)

  // 5. An unparseable cfg expression is rejected immediately.
  const brokenCase = makeTempRepo(t)
  const brokenCargo = readFileSync(join(brokenCase.directory, 'src-tauri/Cargo.toml'), 'utf8')
  writeFileSync(join(brokenCase.directory, 'src-tauri/Cargo.toml'), brokenCargo.replace(`[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(any(target_os = "windows")'.dependencies]`))
  const brokenMatrix = collectCompatMatrix(brokenCase.directory, {baselineSha})
  const brokenValidation = validateCompatMatrix(brokenMatrix)
  assert.equal(brokenValidation.ok, false)
  assert.ok(brokenValidation.problems.some(problem => problem.includes('winreg') && problem.includes('cannot be parsed')))
  cases.push(brokenValidation)

  assert.equal(cases.length, 5)
})

test('cargo metadata parsing blocks split and renamed Windows dependencies while accepting target subtables', t => {
  const positiveRepo = makeTempRepo(t)
  setCargoManifest(positiveRepo.directory, source => {
    const withoutInline = source.replace('winreg = "0.55"\n', '')
    assert.notEqual(withoutInline, source)
    return `${withoutInline}\n[target.'cfg(target_os = "windows")'.dependencies.winreg]\nversion = "0.55"\n`
  })
  const positiveMatrix = collectCompatMatrix(positiveRepo.directory, {baselineSha})
  assert.deepEqual(validateCompatMatrix(positiveMatrix), {ok: true, problems: []})
  assert.equal(positiveMatrix.platformDependencies.isolated, true)
  assert.deepEqual(positiveMatrix.platformDependencies.violations, [])
  assert.ok(positiveMatrix.platformDependencies.effectiveDependenciesByTarget.windows.includes('winreg'))
  assert.ok(!positiveMatrix.platformDependencies.effectiveDependenciesByTarget.linux.includes('winreg'))
  const positiveCli = runCompatCli(['--check', '--root', positiveRepo.directory, '--lock', positiveRepo.lockPath, '--baseline', baselineSha])
  assert.equal(positiveCli.status, 0, positiveCli.stderr)

  const globalRepo = makeTempRepo(t)
  const originalGlobalLock = readFileSync(globalRepo.lockPath, 'utf8')
  setCargoManifest(globalRepo.directory, source => {
    const withoutInline = source.replace('winreg = "0.55"\n', '')
    assert.notEqual(withoutInline, source)
    return `${withoutInline}\n[dependencies.winreg]\nversion = "0.55"\n`
  })
  const globalMatrix = collectCompatMatrix(globalRepo.directory, {baselineSha})
  const globalValidation = validateCompatMatrix(globalMatrix)
  assert.equal(globalMatrix.platformDependencies.isolated, false)
  assert.ok(globalMatrix.platformDependencies.globalDependencies.includes('winreg'))
  assert.ok(globalMatrix.platformDependencies.effectiveDependenciesByTarget.linux.includes('winreg'))
  assert.ok(globalValidation.problems.some(problem => problem.includes('winreg') && problem.includes('global [dependencies]') && problem.includes('linux')))
  const globalCli = runCompatCli(['--check', '--root', globalRepo.directory, '--lock', globalRepo.lockPath, '--baseline', baselineSha])
  assert.notEqual(globalCli.status, 0)
  assert.match(globalCli.stderr, /winreg/)
  assert.match(globalCli.stderr, /global \[dependencies\]/)
  assert.match(globalCli.stderr, /leaks/)
  assert.equal(readFileSync(globalRepo.lockPath, 'utf8'), originalGlobalLock)

  const renamedRepo = makeTempRepo(t)
  const originalRenamedLock = readFileSync(renamedRepo.lockPath, 'utf8')
  setCargoManifest(renamedRepo.directory, source => `${source}\n[dependencies.win_alias]\npackage = "winreg"\nversion = "0.55"\n`)
  const renamedMatrix = collectCompatMatrix(renamedRepo.directory, {baselineSha})
  const renamedValidation = validateCompatMatrix(renamedMatrix)
  assert.equal(renamedMatrix.platformDependencies.isolated, false)
  assert.ok(renamedMatrix.platformDependencies.globalDependencies.includes('winreg'))
  assert.ok(!renamedMatrix.platformDependencies.globalDependencies.includes('win_alias'))
  assert.ok(renamedMatrix.platformDependencies.effectiveDependenciesByTarget.macos.includes('winreg'))
  assert.ok(renamedValidation.problems.some(problem => problem.includes('winreg') && problem.includes('global [dependencies]')))
  const renamedCli = runCompatCli(['--check', '--root', renamedRepo.directory, '--lock', renamedRepo.lockPath, '--baseline', baselineSha])
  assert.notEqual(renamedCli.status, 0)
  assert.match(renamedCli.stderr, /winreg/)
  assert.match(renamedCli.stderr, /global \[dependencies\]/)
  assert.equal(readFileSync(renamedRepo.lockPath, 'utf8'), originalRenamedLock)
})

test('invalid Cargo manifests fail explicitly instead of being treated as isolated', t => {
  const repo = makeTempRepo(t)
  const originalLock = readFileSync(repo.lockPath, 'utf8')
  setCargoManifest(repo.directory, source => `${source}\n[dependencies\n`)
  assert.throws(() => collectCompatMatrix(repo.directory, {baselineSha}), /cargo metadata --offline --no-deps failed/)
  const cli = runCompatCli(['--check', '--root', repo.directory, '--lock', repo.lockPath, '--baseline', baselineSha])
  assert.notEqual(cli.status, 0)
  assert.match(cli.stderr, /cargo metadata --offline --no-deps failed/)
  assert.equal(readFileSync(repo.lockPath, 'utf8'), originalLock)
})

function rewriteTargetHeader(directory, fromHeader, toHeader) {
  const cargoPath = join(directory, 'src-tauri/Cargo.toml')
  const source = readFileSync(cargoPath, 'utf8')
  assert.ok(source.includes(fromHeader), `expected to find ${fromHeader}`)
  writeFileSync(cargoPath, source.replace(fromHeader, toHeader))
}

function blockFor(matrix, conditionFragment) {
  return matrix.platformDependencies.targetBlocks.find(block => block.cfg.includes(conditionFragment))
}

function blockEvaluation(matrix, block, triple) {
  return matrix.platformDependencies.tripleEvaluations[triple].blocks[block.kind === 'triple' ? `target ${block.cfg}` : `cfg(${block.cfg})`]
}

test('tri-state cfg evaluation reads real rustc facts and never treats unknown predicates as false', () => {
  const linux = loadRustcCfgFacts('x86_64-unknown-linux-gnu')
  assert.equal(linux.available, true, linux.error)
  const facts = linux.facts
  assert.equal(evaluateCfgWithFacts('target_feature = "sse2"', facts), 'true')
  assert.equal(evaluateCfgWithFacts('target_feature = "neon"', facts), 'false')
  assert.equal(evaluateCfgWithFacts('target_has_atomic = "64"', facts), 'true')
  assert.equal(evaluateCfgWithFacts('all(target_os = "linux", not(target_env = "ohos"))', facts), 'true')
  assert.equal(evaluateCfgWithFacts('desktop', facts), 'unknown')
  assert.equal(evaluateCfgWithFacts('mobile', facts), 'unknown')
  assert.equal(evaluateCfgWithFacts('not(custom_unknown_flag)', facts), 'unknown')
  assert.equal(evaluateCfgWithFacts('all(target_os = "windows", custom_unknown_flag)', facts), 'false')
  assert.equal(evaluateCfgWithFacts('any(target_os = "linux", custom_unknown_flag)', facts), 'true')
  assert.equal(evaluateCfgWithFacts('all(custom_unknown_flag, unknown_key = "foo")', facts), 'unknown')
})

test('Linux x86_64 target triple rejects Windows dependencies widened through target_arch', t => {
  const repo = makeTempRepo(t)
  const originalLock = readFileSync(repo.lockPath, 'utf8')
  const condition = 'any(target_os = "windows", all(target_os = "linux", target_arch = "x86_64"))'
  rewriteTargetHeader(repo.directory, `[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(${condition})'.dependencies]`)
  const matrix = collectCompatMatrix(repo.directory, {baselineSha})
  const validation = validateCompatMatrix(matrix)
  assert.equal(validation.ok, false)
  assert.equal(matrix.platformDependencies.isolated, false)
  assert.equal(matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-unknown-linux-gnu'].includes('winreg'), true)
  assert.equal(matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-unknown-linux-gnu'].includes('webview2-com'), true)
  assert.equal(matrix.platformDependencies.effectiveDependenciesByTriple['armv7-linux-androideabi'].includes('winreg'), false)
  const block = blockFor(matrix, 'target_arch = "x86_64"')
  assert.ok(block)
  assert.equal(blockEvaluation(matrix, block, 'x86_64-unknown-linux-gnu').value, 'true')
  assert.equal(blockEvaluation(matrix, block, 'aarch64-linux-android').value, 'false')
  const problem = validation.problems.find(entry => entry.includes('winreg'))
  assert.ok(problem)
  assert.ok(problem.includes(`cfg(${condition})`))
  assert.ok(problem.includes('x86_64-unknown-linux-gnu'))
  assert.match(problem, /linux/)
  const cli = runCompatCli(['--check', '--root', repo.directory, '--lock', repo.lockPath, '--baseline', baselineSha])
  assert.notEqual(cli.status, 0)
  assert.match(cli.stderr, /winreg/)
  assert.match(cli.stderr, /webview2-com/)
  assert.match(cli.stderr, /x86_64-unknown-linux-gnu/)
  assert.match(cli.stderr, /linux/)
  assert.ok(cli.stderr.includes(`cfg(${condition})`))
  assert.equal(readFileSync(repo.lockPath, 'utf8'), originalLock)
})

test('Windows x86_64-only dependency block is isolated and does not leak to Linux or Windows ARM64', t => {
  const repo = makeTempRepo(t)
  const condition = 'all(target_os = "windows", target_arch = "x86_64")'
  rewriteTargetHeader(repo.directory, `[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(${condition})'.dependencies]`)
  const matrix = collectCompatMatrix(repo.directory, {baselineSha})
  assert.deepEqual(validateCompatMatrix(matrix), {ok: true, problems: []})
  assert.equal(matrix.platformDependencies.isolated, true)
  assert.deepEqual(matrix.platformDependencies.violations, [])
  assert.deepEqual(matrix.platformDependencies.uncovered, [])
  assert.ok(matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-pc-windows-msvc'].includes('winreg'))
  assert.ok(matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-pc-windows-msvc'].includes('webview2-com'))
  assert.ok(!matrix.platformDependencies.effectiveDependenciesByTriple['aarch64-pc-windows-msvc'].includes('winreg'))
  assert.ok(!matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-unknown-linux-gnu'].includes('winreg'))
  const block = blockFor(matrix, 'target_arch = "x86_64"')
  assert.equal(blockEvaluation(matrix, block, 'x86_64-pc-windows-msvc').value, 'true')
  assert.equal(blockEvaluation(matrix, block, 'aarch64-pc-windows-msvc').value, 'false')
  assert.equal(blockEvaluation(matrix, block, 'x86_64-unknown-linux-gnu').value, 'false')
  const cli = runCompatCli(['--check', '--root', repo.directory, '--lock', repo.lockPath, '--baseline', baselineSha])
  assert.equal(cli.status, 0, cli.stderr)
})

test('Windows ARM64 and x86_64 activate target_arch cfg and bare triple blocks differently', t => {
  const armCfgRepo = makeTempRepo(t)
  const armCondition = 'all(target_os = "windows", target_arch = "aarch64")'
  rewriteTargetHeader(armCfgRepo.directory, `[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(${armCondition})'.dependencies]`)
  const armCfgMatrix = collectCompatMatrix(armCfgRepo.directory, {baselineSha})
  assert.deepEqual(validateCompatMatrix(armCfgMatrix), {ok: true, problems: []})
  const armBlock = blockFor(armCfgMatrix, 'target_arch = "aarch64"')
  assert.equal(blockEvaluation(armCfgMatrix, armBlock, 'aarch64-pc-windows-msvc').value, 'true')
  assert.equal(blockEvaluation(armCfgMatrix, armBlock, 'x86_64-pc-windows-msvc').value, 'false')
  assert.ok(armCfgMatrix.platformDependencies.effectiveDependenciesByTriple['aarch64-pc-windows-msvc'].includes('winreg'))
  assert.ok(!armCfgMatrix.platformDependencies.effectiveDependenciesByTriple['x86_64-pc-windows-msvc'].includes('winreg'))

  const tripleCases = [
    {triple: 'x86_64-pc-windows-msvc', active: 'x86_64-pc-windows-msvc', inactive: 'aarch64-pc-windows-msvc'},
    {triple: 'aarch64-pc-windows-msvc', active: 'aarch64-pc-windows-msvc', inactive: 'x86_64-pc-windows-msvc'}
  ]
  for (const {triple, active, inactive} of tripleCases) {
    const repo = makeTempRepo(t)
    rewriteTargetHeader(repo.directory, `[target.'cfg(target_os = "windows")'.dependencies]`, `[target.${triple}.dependencies]`)
    const matrix = collectCompatMatrix(repo.directory, {baselineSha})
    assert.deepEqual(validateCompatMatrix(matrix), {ok: true, problems: []})
    const block = blockFor(matrix, triple)
    assert.equal(block.kind, 'triple')
    assert.equal(blockEvaluation(matrix, block, active).value, 'true')
    assert.equal(blockEvaluation(matrix, block, inactive).value, 'false')
    assert.ok(matrix.platformDependencies.effectiveDependenciesByTriple[active].includes('winreg'))
    assert.ok(!matrix.platformDependencies.effectiveDependenciesByTriple[inactive].includes('winreg'))
    assert.ok(!matrix.platformDependencies.effectiveDependenciesByTriple['x86_64-unknown-linux-gnu'].includes('winreg'))
  }
})

test('unknown cfg predicates and unavailable target facts are reported as uncovered failures', t => {
  for (const condition of ['custom_unknown_flag', 'unknown_key = "foo"']) {
    const repo = makeTempRepo(t)
    const originalLock = readFileSync(repo.lockPath, 'utf8')
    rewriteTargetHeader(repo.directory, `[target.'cfg(target_os = "windows")'.dependencies]`, `[target.'cfg(${condition})'.dependencies]`)
    const matrix = collectCompatMatrix(repo.directory, {baselineSha})
    const validation = validateCompatMatrix(matrix)
    assert.equal(validation.ok, false)
    assert.equal(matrix.platformDependencies.isolated, false)
    assert.ok(matrix.platformDependencies.uncovered.length > 0)
    const entry = matrix.platformDependencies.uncovered.find(item => item.target === 'x86_64-unknown-linux-gnu' && item.condition === `cfg(${condition})`)
    assert.ok(entry)
    assert.equal(entry.platform, 'linux')
    assert.ok(entry.dependencies.includes('winreg'))
    assert.match(entry.reason, /unknown/)
    assert.ok(validation.problems.some(problem => problem.includes('uncovered') && problem.includes('winreg') && problem.includes(condition)))
    const cli = runCompatCli(['--check', '--root', repo.directory, '--lock', repo.lockPath, '--baseline', baselineSha])
    assert.notEqual(cli.status, 0)
    assert.match(cli.stderr, /uncovered/)
    assert.ok(cli.stderr.includes(condition))
    assert.match(cli.stderr, /winreg/)
    assert.equal(readFileSync(repo.lockPath, 'utf8'), originalLock)
  }

  const facts = {}
  for (const {triple} of SUPPORTED_TARGETS) {
    const loaded = loadRustcCfgFacts(triple)
    assert.equal(loaded.available, true, `${triple}: ${loaded.error}`)
    facts[triple] = loaded.facts
  }
  const missingTriple = 'aarch64-pc-windows-msvc'
  const missingFacts = {...facts}
  delete missingFacts[missingTriple]
  const missingRepo = makeTempRepo(t)
  const missingMatrix = collectCompatMatrix(missingRepo.directory, {baselineSha, targetFacts: missingFacts})
  assert.equal(missingMatrix.platformDependencies.isolated, false)
  assert.equal(missingMatrix.platformDependencies.tripleEvaluations[missingTriple].available, false)
  assert.ok(missingMatrix.platformDependencies.uncovered.some(item => item.target === missingTriple && item.platform === 'windows' && item.dependencies.length > 0 && item.reason.includes('unavailable')))
  assert.equal(validateCompatMatrix(missingMatrix).ok, false)

  const unknownTriple = 'x86_64-unknown-linux-gnu'
  const brokenFacts = {...facts, [unknownTriple]: {available: false, error: 'error: unknown target triple'}}
  const brokenRepo = makeTempRepo(t)
  const brokenMatrix = collectCompatMatrix(brokenRepo.directory, {baselineSha, targetFacts: brokenFacts})
  assert.equal(brokenMatrix.platformDependencies.isolated, false)
  assert.ok(brokenMatrix.platformDependencies.uncovered.some(item => item.target === unknownTriple && item.reason.includes('unknown target triple') && item.dependencies.includes('winreg')))
  assert.equal(validateCompatMatrix(brokenMatrix).ok, false)

  const missingRustc = loadRustcCfgFacts('definitely-not-a-real-rust-target')
  assert.equal(missingRustc.available, false)
  assert.match(missingRustc.error, /failed/)
})

test('frozen compatibility lock detects any contract or version change with exact expected/actual fields', t => {
  const {directory, matrix, lock, lockPath} = makeTempRepo(t)
  assert.equal(lock.schemaVersion, 1)
  assert.equal(lock.task, 'R17')
  assert.equal(lock.host.packageVersion, matrix.host.packageVersion)
  assert.equal(lock.host.hostApiVersion, HOST_API_VERSION)
  assert.equal(lock.packages['@bilimusic/plugin-sdk'].version, matrix.packages['@bilimusic/plugin-sdk'].version)
  assert.equal(lock.packages['@bilimusic/plugin-ui'].version, matrix.packages['@bilimusic/plugin-ui'].version)
  assert.equal(lock.packages['@bilimusic/plugin-tools'].version, matrix.packages['@bilimusic/plugin-tools'].version)
  for (const [file, digest] of Object.entries(lock.contracts.digests)) {
    assert.match(digest.sha256, /^[0-9a-f]{64}$/, file)
    assert.ok(Number.isInteger(digest.bytes) && digest.bytes > 0, file)
  }

  const cleanComparison = compareCompatLock(matrix, lock)
  assert.equal(cleanComparison.ok, true)
  assert.deepEqual(cleanComparison.differences, [])
  assert.deepEqual(cleanComparison.problems, [])

  const freezeCli = runCompatCli(['--freeze', 'generated-lock.json', '--root', directory, '--baseline', baselineSha])
  assert.equal(freezeCli.status, 0, freezeCli.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'generated-lock.json'), 'utf8')), lock)
  const cleanCli = runCompatCli(['--check', '--root', directory, '--lock', lockPath, '--baseline', baselineSha])
  assert.equal(cleanCli.status, 0, cleanCli.stderr)

  const permissionsPath = join(directory, 'packages/plugin-sdk/permissions.json')
  const originalPermissions = readFileSync(permissionsPath)
  appendFileSync(permissionsPath, ' ')
  const changedMatrix = collectCompatMatrix(directory, {baselineSha})
  assert.equal(validateCompatMatrix(changedMatrix).ok, true)
  const changedComparison = compareCompatLock(changedMatrix, lock)
  assert.equal(changedComparison.ok, false)
  const digestDifference = changedComparison.differences.find(difference => difference.field === 'contracts.digests["packages/plugin-sdk/permissions.json"].sha256')
  assert.ok(digestDifference)
  assert.equal(digestDifference.expected, lock.contracts.digests['packages/plugin-sdk/permissions.json'].sha256)
  assert.equal(digestDifference.actual, changedMatrix.contracts.digests['packages/plugin-sdk/permissions.json'].sha256)
  assert.notEqual(digestDifference.expected, digestDifference.actual)
  const byteDifference = changedComparison.differences.find(difference => difference.field === 'contracts.digests["packages/plugin-sdk/permissions.json"].bytes')
  assert.ok(byteDifference)
  assert.equal(byteDifference.actual, byteDifference.expected + 1)
  assert.ok(changedComparison.problems.some(problem => problem.includes('expected') && problem.includes('actual') && problem.includes('contracts.digests')))
  const changedCli = runCompatCli(['--check', '--root', directory, '--lock', lockPath, '--baseline', baselineSha])
  assert.notEqual(changedCli.status, 0)
  assert.match(changedCli.stderr, /contracts\.digests\["packages\/plugin-sdk\/permissions\.json"\]/)
  assert.match(changedCli.stderr, /expected/)
  assert.match(changedCli.stderr, /actual/)
  writeFileSync(permissionsPath, originalPermissions)

  const pluginUiPath = join(directory, 'packages/plugin-ui/package.json')
  const pluginUi = JSON.parse(readFileSync(pluginUiPath, 'utf8'))
  const originalUi = readFileSync(pluginUiPath)
  pluginUi.version = '1.2.1'
  writeFileSync(pluginUiPath, `${JSON.stringify(pluginUi, null, 2)}\n`)
  const versionMatrix = collectCompatMatrix(directory, {baselineSha})
  assert.equal(validateCompatMatrix(versionMatrix).ok, true)
  const versionComparison = compareCompatLock(versionMatrix, lock)
  assert.equal(versionComparison.ok, false)
  const versionDifference = versionComparison.differences.find(difference => difference.field === 'packages["@bilimusic/plugin-ui"].version')
  assert.ok(versionDifference)
  assert.equal(versionDifference.expected, '1.2.0')
  assert.equal(versionDifference.actual, '1.2.1')
  const versionCli = runCompatCli(['--check', '--root', directory, '--lock', lockPath, '--baseline', baselineSha])
  assert.notEqual(versionCli.status, 0)
  assert.match(versionCli.stderr, /packages\["@bilimusic\/plugin-ui"\]\.version: expected "1\.2\.0", actual "1\.2\.1"/)
  writeFileSync(pluginUiPath, originalUi)
})

function writeFixtureArchive(target, manifest) {
  const bytes = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', Buffer.from('export default {}\n')]
    ])
  )
  writeFileSync(target, bytes)
  return bytes
}

function fixtureManifest(id, version, minAppVersion, permissions = []) {
  return {
    format: 'bmplugin/1',
    id,
    version,
    hostApiVersion: 2,
    minAppVersion,
    platforms: [...PLUGIN_PLATFORMS],
    entry: 'code/main.js',
    permissions
  }
}

function fixtureRelease(manifest, changelog) {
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

async function createSignedCatalogFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'r17-signed-catalog-'))
  t.after(() => rmSync(directory, {recursive: true, force: true}))
  const source = join(directory, 'source')
  mkdirSync(join(source, 'authors'), {recursive: true})
  mkdirSync(join(source, 'packages'), {recursive: true})
  writeFileSync(join(source, 'registry.json'), `${JSON.stringify({schemaVersion: 1, revoked: []}, null, 2)}\n`)
  writeFileSync(join(source, 'authors/fixture.json'), `${JSON.stringify({id: 'fixture', name: 'Fixture Author', description: 'Compatibility matrix integration fixture.'}, null, 2)}\n`)
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const privateKeyPath = join(directory, 'private.pem')
  const publicKeyPath = join(directory, 'public.pem')
  writeFileSync(privateKeyPath, privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600})
  writeFileSync(publicKeyPath, publicKey.export({type: 'spki', format: 'pem'}))

  const packages = {}
  const legacyManifest = fixtureManifest('fixture.legacy-probe', '1.0.0', '0.6.0')
  const modernOldManifest = fixtureManifest('fixture.modern-probe', '1.0.0', '0.5.2')
  const modernNewManifest = fixtureManifest('fixture.modern-probe', '2.0.0', '0.6.2', [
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
  for (const definition of definitions) {
    const packageDir = join(source, 'packages', definition.id)
    mkdirSync(packageDir, {recursive: true})
    const releases = definition.releases.map(item => fixtureRelease(item.manifest, item.changelog))
    writeFileSync(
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
      const bytes = writeFixtureArchive(join(packageDir, `${manifest.version}.bmplugin`), manifest)
      packages[`${manifest.id}@${manifest.version}`] = {path: join(packageDir, `${manifest.version}.bmplugin`), bytes}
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
  return {directory, source, catalogDir, privateKeyPath, publicKeyPath, packages}
}

test('signed catalog, real packages and installer selection cover old/new host compatibility', async t => {
  const fixture = await createSignedCatalogFixture(t)
  const newPackagePath = fixture.packages['fixture.modern-probe@2.0.0'].path
  const report = await verifyCatalogAndInstallerMatrix(root, {
    catalog: fixture.catalogDir,
    package: newPackagePath,
    publicKey: fixture.publicKeyPath,
    desktopOnly: true,
    platform: 'android'
  })
  assert.equal(report.ok, true, JSON.stringify(report.problems))
  assert.equal(report.catalog.status, 'verified')
  assert.equal(report.catalog.pluginCount, 2)
  assert.equal(report.package.status, 'verified')
  assert.equal(report.package.id, 'fixture.modern-probe')
  assert.equal(report.package.version, '2.0.0')
  assert.equal(report.package.catalogMatch, true)
  assert.equal(report.package.sha256, createHash('sha256').update(fixture.packages['fixture.modern-probe@2.0.0'].bytes).digest('hex'))
  assert.equal(report.tamper.status, 'verified')
  for (const scenario of report.scenarios) {
    assert.equal(scenario.status, 'verified', `${scenario.id}: ${JSON.stringify(scenario.problems)}`)
  }
  const oldHostScenario = report.scenarios.find(scenario => scenario.id === 'old-host-compatible-catalog')
  assert.ok(oldHostScenario.checks.some(check => check.id === 'fixture.modern-probe-old-host' && check.status === 'verified'))
  assert.ok(oldHostScenario.checks.some(check => check.id === 'fixture.legacy-probe-old-host-reject' && check.status === 'verified'))
  const newHostScenario = report.scenarios.find(scenario => scenario.id === 'new-package-new-host')
  assert.ok(newHostScenario.checks.some(check => check.id === 'fixture.modern-probe@2.0.0-required-files.read' && check.status === 'verified'))
  assert.ok(newHostScenario.checks.some(check => check.id === 'fixture.modern-probe@2.0.0-optional-views.open' && check.status === 'verified'))

  assert.equal(report.officialRelease.status, 'pending')
  assert.equal(report.officialRelease.id, 'licpp.music-charts')
  assert.equal(report.officialRelease.version, '0.2.4')
  assert.equal(report.officialRelease.expectedSha256, '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff')
  assert.match(report.officialRelease.hint, /--package/)

  const legacyReport = await verifyCatalogAndInstallerMatrix(root, {
    catalog: fixture.catalogDir,
    package: fixture.packages['fixture.legacy-probe@1.0.0'].path,
    publicKey: fixture.publicKeyPath,
    desktopOnly: true,
    platform: 'android'
  })
  assert.equal(legacyReport.ok, true, JSON.stringify(legacyReport.problems))
  assert.equal(legacyReport.package.id, 'fixture.legacy-probe')
  assert.equal(legacyReport.package.version, '1.0.0')
  const legacyScenario = legacyReport.scenarios.find(scenario => scenario.id === 'old-package-new-host')
  assert.ok(legacyScenario.checks.some(check => check.id === 'fixture.legacy-probe@1.0.0' && check.status === 'verified'))
  assert.ok(legacyScenario.checks.some(check => check.id === 'package-digest-match' && check.status === 'verified'))

  const externalRepo = makeTempRepo(t)
  const externalFreeze = runCompatCli(['--freeze', 'external-lock.json', '--root', externalRepo.directory, '--baseline', baselineSha, '--catalog', fixture.catalogDir, '--package', newPackagePath, '--public-key', fixture.publicKeyPath, '--desktop-only'])
  assert.equal(externalFreeze.status, 0, externalFreeze.stderr)
  const externalLock = JSON.parse(readFileSync(join(externalRepo.directory, 'external-lock.json'), 'utf8'))
  assert.equal(externalLock.external.package.sha256, report.package.sha256)
  assert.equal(externalLock.external.package.bytes, report.package.bytes)
  assert.equal(externalLock.external.package.id, 'fixture.modern-probe')
  assert.match(externalLock.external.catalog.files['catalog-v3.json'].sha256, /^[0-9a-f]{64}$/)
  const externalCheck = runCompatCli(['--check', '--root', externalRepo.directory, '--lock', join(externalRepo.directory, 'external-lock.json'), '--baseline', baselineSha, '--catalog', fixture.catalogDir, '--package', newPackagePath, '--public-key', fixture.publicKeyPath, '--desktop-only'])
  assert.equal(externalCheck.status, 0, externalCheck.stderr)
})

test('tampered package content or catalog signature is strictly rejected', async t => {
  const fixture = await createSignedCatalogFixture(t)
  const packagePath = fixture.packages['fixture.modern-probe@2.0.0'].path
  const original = readFileSync(packagePath)

  const rawTampered = Buffer.from(original)
  rawTampered[rawTampered.length - 1] ^= 0x01
  const tamperedPackagePath = join(fixture.directory, 'tampered.bmplugin')
  writeFileSync(tamperedPackagePath, rawTampered)
  const tamperedPackageReport = await verifyCatalogAndInstallerMatrix(root, {
    catalog: fixture.catalogDir,
    package: tamperedPackagePath,
    publicKey: fixture.publicKeyPath,
    desktopOnly: true,
    platform: 'android'
  })
  assert.equal(tamperedPackageReport.ok, false)
  assert.equal(tamperedPackageReport.package.status, 'failed')
  assert.ok(tamperedPackageReport.problems.some(problem => problem.includes('package verification failed')))

  const manifest = fixtureManifest('fixture.modern-probe', '2.0.0', '0.6.2', [
    {name: 'files.read', required: true},
    {name: 'views.open', required: false}
  ])
  const validArchive = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['code/main.js', Buffer.from('export default { }\n')]
    ])
  )
  const mutatedContentPath = join(fixture.directory, 'mutated-content.bmplugin')
  writeFileSync(mutatedContentPath, validArchive)
  const mutatedContentReport = await verifyCatalogAndInstallerMatrix(root, {
    catalog: fixture.catalogDir,
    package: mutatedContentPath,
    publicKey: fixture.publicKeyPath,
    desktopOnly: true,
    platform: 'android'
  })
  assert.equal(mutatedContentReport.ok, false)
  assert.ok(mutatedContentReport.problems.some(problem => problem.includes('digest mismatch')))

  const tamperedCatalogDir = join(fixture.directory, 'tampered-catalog')
  cpSync(fixture.catalogDir, tamperedCatalogDir, {recursive: true})
  const signedCatalogPath = join(tamperedCatalogDir, 'catalog-v3.json')
  const signedBytes = readFileSync(signedCatalogPath)
  signedBytes[signedBytes.length - 1] ^= 0x01
  writeFileSync(signedCatalogPath, signedBytes)
  const tamperedCatalogReport = await verifyCatalogAndInstallerMatrix(root, {
    catalog: tamperedCatalogDir,
    package: packagePath,
    publicKey: fixture.publicKeyPath,
    desktopOnly: true,
    platform: 'android'
  })
  assert.equal(tamperedCatalogReport.ok, false)
  assert.equal(tamperedCatalogReport.catalog.status, 'failed')
  assert.ok(tamperedCatalogReport.problems.some(problem => problem.includes('catalog verification failed')))
})

test('verifyCatalogAndInstallerMatrix reports pending official artifact without external package input', async () => {
  const report = await verifyCatalogAndInstallerMatrix(root, {})
  assert.equal(report.ok, true)
  assert.equal(report.catalog.status, 'pending')
  assert.equal(report.package.status, 'pending')
  assert.equal(report.officialRelease.status, 'pending')
  assert.equal(report.officialRelease.expectedSha256, '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff')
  assert.match(report.officialRelease.hint, /--package <path>/)
  assert.equal(
    report.scenarios.every(scenario => scenario.status === 'pending'),
    true
  )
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
