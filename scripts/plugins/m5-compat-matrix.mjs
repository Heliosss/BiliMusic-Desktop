import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const UPSTREAM_OWNER = 'Sunsy30'
const UPSTREAM_PRS = ['#220', '#222']
const CONTRACT_FILES = ['packages/plugin-sdk/permissions.json', 'packages/plugin-sdk/limits.json', 'scripts/plugins/catalog.mjs', 'scripts/plugins/schema.mjs', 'tests/fixtures/ui-plugin/protocols.json', 'tests/fixtures/refactor-samples.json']
const PACKAGE_FILES = {
  '@bilimusic/plugin-sdk': 'packages/plugin-sdk/package.json',
  '@bilimusic/plugin-ui': 'packages/plugin-ui/package.json',
  '@bilimusic/plugin-tools': 'packages/plugin-tools/package.json'
}
const EXPECTED_EXPORTS = {
  '@bilimusic/plugin-sdk': ['.', './view', './contract', './theme', './permissions', './limits'],
  '@bilimusic/plugin-ui': ['.', './preact'],
  '@bilimusic/plugin-tools': ['.', './core']
}
const PLATFORM_DEPENDENCY_RULES = [
  {crates: ['cocoa', 'core-foundation', 'core-foundation-sys', 'mac-notification-sys'], platforms: ['macos']},
  {pattern: /^objc2(?:-|$)/, platforms: ['macos', 'ios']},
  {crates: ['winreg', 'webview2-com', 'webview2-com-sys'], platforms: ['windows']},
  {pattern: /^windows(?:-|$)/, platforms: ['windows']},
  {crates: ['android-activity', 'jni', 'ndk', 'tauri-plugin-android-player'], platforms: ['android']},
  {crates: ['tauri-plugin-ios-player'], platforms: ['ios']},
  {crates: ['gtk', 'gtk-sys', 'webkit2gtk', 'webkit2gtk-sys'], platforms: ['linux']}
]
const COMPATIBILITY_SCENARIOS = [
  {
    id: 'old-package-new-host',
    title: '旧包 × 新宿主',
    requirement: 'bmplugin/1 旧包继续按平台、minAppVersion 与必需能力判断；必需能力缺失时回退兼容旧版本或拒绝安装，可选能力缺失不阻断基础功能。',
    expectation: '旧包在新宿主可安装运行，缺失必需能力被拒绝，缺失可选能力降级运行。'
  },
  {
    id: 'old-host-compatible-catalog',
    title: '旧宿主 × 兼容目录',
    requirement: 'catalog-v4 保留 declaration/1 兼容投影与已知权限子集；旧客户端遇到未识别必需权限时拒绝安装且不崩溃。',
    expectation: '旧宿主仍能读取兼容发布与旧目录声明，未知权限被严格拒绝。'
  },
  {
    id: 'new-package-new-host',
    title: '新包 × 新宿主',
    requirement: 'SDK、插件 UI、工具链与宿主基础版本及 HOST_API_VERSION 对齐，导出表、协议契约和签名目录摘要一致。',
    expectation: '新包通过契约校验、安装计划与跨平台能力装配。'
  },
  {
    id: 'all-extensions-disabled',
    title: '全禁用扩展',
    requirement: '停用或卸载全部扩展插件后，播放、曲库、同步与基础页面不依赖插件模块，且无残留句柄、监听器或平台依赖。',
    expectation: '基础功能正常运行，平台专有适配不越界加载。'
  }
]

function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function readText(rootDir, relativePath) {
  return readFileSync(join(rootDir, relativePath), 'utf8')
}

function readJson(rootDir, relativePath) {
  return JSON.parse(readText(rootDir, relativePath))
}

function sortRecord(record) {
  return Object.fromEntries(Object.entries(record ?? {}).sort(([left], [right]) => compareText(left, right)))
}

function collectPackage(rootDir, name) {
  const manifest = readJson(rootDir, PACKAGE_FILES[name])
  return {
    name: manifest.name,
    version: manifest.version,
    exports: sortRecord(manifest.exports),
    dependencies: sortRecord(manifest.dependencies),
    peerDependencies: sortRecord(manifest.peerDependencies)
  }
}

function readHostApiVersion(rootDir) {
  const source = readText(rootDir, 'packages/plugin-sdk/contract.mjs')
  const match = /export const HOST_API_VERSION = (\d+);/.exec(source)
  if (!match) throw new Error('HOST_API_VERSION is missing from packages/plugin-sdk/contract.mjs')
  return Number(match[1])
}

function readBaselineSha(rootDir, provided) {
  if (provided) {
    if (!/^[0-9a-f]{40}$/.test(provided)) throw new Error('Baseline SHA must be a full 40-character commit hash')
    return provided
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: rootDir, encoding: 'utf8'}).trim()
}

function targetCfg(section) {
  if (!section.startsWith('target.') || !section.endsWith('.dependencies')) return null
  const inner = section.slice('target.'.length, -'.dependencies'.length)
  const quote = inner[0]
  if (quote !== "'" && quote !== '"') return null
  if (!inner.startsWith(`${quote}cfg(`) || !inner.endsWith(`)${quote}`)) return null
  return inner.slice(5, -2)
}

function addCargoDependency(state, section, name) {
  if (section === 'dependencies') {
    state.global.add(name)
    return
  }
  const cfg = targetCfg(section)
  if (cfg === null) return
  if (!state.blocks.has(cfg)) state.blocks.set(cfg, new Set())
  state.blocks.get(cfg).add(name)
}

function parseCargoManifest(source) {
  const state = {section: '', packageVersion: '', global: new Set(), blocks: new Map()}
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      state.section = header[1]
      continue
    }
    if (state.section === 'package') {
      const version = /^version\s*=\s*"([^"]+)"/.exec(line)
      if (version) state.packageVersion = version[1]
      continue
    }
    const dependency = /^([A-Za-z0-9_-]+)\s*=/.exec(line)
    if (!dependency) continue
    addCargoDependency(state, state.section, dependency[1])
  }
  return {
    packageVersion: state.packageVersion,
    globalDependencies: [...state.global].sort(compareText),
    targetBlocks: [...state.blocks.entries()].map(([cfg, dependencies]) => ({cfg, dependencies: [...dependencies].sort(compareText)})).sort((left, right) => compareText(left.cfg, right.cfg))
  }
}

function matchingRule(crate) {
  return PLATFORM_DEPENDENCY_RULES.find(rule => (rule.crates ? rule.crates.includes(crate) : rule.pattern.test(crate)))
}

function cfgCoversPlatform(cfg, platform) {
  const normalized = cfg
    .split('=')
    .map(part => part.trim())
    .join('=')
  return normalized.includes(`target_os="${platform}"`) || normalized.includes(`target_os='${platform}'`)
}

function checkPlatformDependencyPlacement(globalDependencies, targetBlocks) {
  const violations = []
  for (const crate of globalDependencies) {
    const rule = matchingRule(crate)
    if (rule) violations.push(`global [dependencies] leaks ${crate}; expected target scope ${rule.platforms.join('/')}`)
  }
  for (const block of targetBlocks) {
    for (const crate of block.dependencies) {
      const rule = matchingRule(crate)
      if (!rule) continue
      if (!rule.platforms.some(platform => cfgCoversPlatform(block.cfg, platform))) {
        violations.push(`${crate} in cfg(${block.cfg}) must be scoped to ${rule.platforms.join('/')}`)
      }
    }
  }
  return violations
}

function collectPlatformDependencies(rootDir, packageVersion) {
  const parsed = parseCargoManifest(readText(rootDir, 'src-tauri/Cargo.toml'))
  const violations = checkPlatformDependencyPlacement(parsed.globalDependencies, parsed.targetBlocks)
  return {
    cargoPackageVersion: parsed.packageVersion,
    matchesPackageJson: parsed.packageVersion === packageVersion,
    globalDependencies: parsed.globalDependencies,
    targetBlocks: parsed.targetBlocks,
    violations,
    isolated: violations.length === 0
  }
}

function collectDigests(rootDir) {
  return Object.fromEntries(
    CONTRACT_FILES.map(file => {
      const bytes = readFileSync(join(rootDir, file))
      return [file, {sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length}]
    })
  )
}

function pendingMarker(pr) {
  return pr === '#220' ? 'pending_pr_220' : 'pending_pr_222'
}

function upstreamComponent(rootDir, path, pr, integration) {
  return {
    path,
    status: existsSync(join(rootDir, path)) ? 'present' : 'pending_upstream_pr',
    marker: pendingMarker(pr),
    pr,
    owner: UPSTREAM_OWNER,
    integration
  }
}

function collectPackages(rootDir) {
  return Object.fromEntries(Object.keys(PACKAGE_FILES).map(name => [name, collectPackage(rootDir, name)]))
}

function collectAlignment(packages) {
  const sdkVersion = packages['@bilimusic/plugin-sdk'].version
  const toolsSdkVersion = packages['@bilimusic/plugin-tools'].dependencies['@bilimusic/plugin-sdk']
  return {
    pluginSdkVersion: sdkVersion,
    pluginToolsSdkVersion: toolsSdkVersion ?? null,
    aligned: toolsSdkVersion === sdkVersion
  }
}

export function collectCompatMatrix(rootDir = ROOT, options = {}) {
  const root = resolve(rootDir)
  const hostManifest = readJson(root, 'package.json')
  const packages = collectPackages(root)
  const platformDependencies = collectPlatformDependencies(root, hostManifest.version)
  return {
    schemaVersion: 1,
    task: 'R17',
    issue: '#209',
    upstreamOwner: UPSTREAM_OWNER,
    upstreamPullRequests: UPSTREAM_PRS,
    host: {
      packageName: hostManifest.name,
      packageVersion: hostManifest.version,
      cargoPackageVersion: platformDependencies.cargoPackageVersion,
      versionsAligned: platformDependencies.matchesPackageJson,
      baselineSha: readBaselineSha(root, options.baselineSha),
      hostApiVersion: readHostApiVersion(root)
    },
    upstream: {
      pluginPlatformCodec: upstreamComponent(root, 'crates/plugin-platform-codec', '#220', 'Rust 共享编解码 crate；合入后由宿主、安装器与 CLI 共同引用'),
      pluginPlatform: upstreamComponent(root, 'packages/plugin-platform', '#220', '环境类型包；合入后由 plugin-sdk 与 plugin-tools 声明同版本依赖'),
      runtimeFix: {
        issue: '#207',
        status: 'pending_upstream_pr',
        marker: pendingMarker('#222'),
        pr: '#222',
        owner: UPSTREAM_OWNER,
        integration: 'P0 blob/timeout 修复；合入后在 R17 矩阵中转为 present 并核对契约摘要'
      }
    },
    packages,
    alignment: collectAlignment(packages),
    contracts: {
      digests: collectDigests(root)
    },
    platformDependencies,
    scenarios: COMPATIBILITY_SCENARIOS.map(scenario => ({...scenario}))
  }
}

function validateHost(matrix, problems) {
  const host = matrix.host
  if (!host || typeof host.packageVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(host.packageVersion)) {
    problems.push('host.packageVersion must match the repository package.json version')
  }
  if (!host || host.cargoPackageVersion !== host.packageVersion || host.versionsAligned !== true) {
    problems.push('host package.json and src-tauri/Cargo.toml versions must be aligned')
  }
  if (!host || !/^[0-9a-f]{40}$/.test(host.baselineSha)) problems.push('host.baselineSha must be a full commit SHA')
  if (!host || !Number.isInteger(host.hostApiVersion) || host.hostApiVersion < 1) problems.push('host.hostApiVersion must be a positive integer')
}

function validateUpstream(matrix, problems) {
  const upstream = matrix.upstream ?? {}
  const requirements = [
    ['pluginPlatformCodec', '#220'],
    ['pluginPlatform', '#220'],
    ['runtimeFix', '#222']
  ]
  for (const [key, pr] of requirements) {
    const entry = upstream[key]
    if (!entry) {
      problems.push(`upstream.${key} is required`)
      continue
    }
    if (!['present', 'pending_upstream_pr'].includes(entry.status)) problems.push(`upstream.${key}.status is unsupported`)
    if (entry.pr !== pr) problems.push(`upstream.${key}.pr must reference ${pr}`)
    if (entry.marker !== pendingMarker(pr)) problems.push(`upstream.${key}.marker must be ${pendingMarker(pr)}`)
    if (entry.owner !== UPSTREAM_OWNER) problems.push(`upstream.${key}.owner must be ${UPSTREAM_OWNER}`)
  }
}

function validatePackages(matrix, problems) {
  const packages = matrix.packages ?? {}
  for (const name of Object.keys(PACKAGE_FILES)) {
    const entry = packages[name]
    if (!entry) {
      problems.push(`packages.${name} is required`)
      continue
    }
    if (entry.name !== name) problems.push(`packages.${name}.name is misaligned`)
    if (typeof entry.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(entry.version)) problems.push(`packages.${name}.version is invalid`)
    for (const exportName of EXPECTED_EXPORTS[name]) {
      if (!Object.hasOwn(entry.exports ?? {}, exportName)) problems.push(`packages.${name} is missing export ${exportName}`)
    }
  }
  const sdk = packages['@bilimusic/plugin-sdk']
  const tools = packages['@bilimusic/plugin-tools']
  if (sdk && tools && tools.dependencies?.['@bilimusic/plugin-sdk'] !== sdk.version) {
    problems.push('@bilimusic/plugin-tools must depend on the exact @bilimusic/plugin-sdk version')
  }
  if (!matrix.alignment || matrix.alignment.aligned !== true) problems.push('package alignment must be true')
}

function validateDigests(matrix, problems) {
  const digests = matrix.contracts?.digests
  if (!digests || typeof digests !== 'object') {
    problems.push('contracts.digests is required')
    return
  }
  for (const file of CONTRACT_FILES) {
    const digest = digests[file]?.sha256
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) problems.push(`contracts.digests[${file}] must be a 64-character SHA-256 digest`)
  }
}

function validatePlatformDependencies(matrix, problems) {
  const isolation = matrix.platformDependencies
  if (!isolation || !Array.isArray(isolation.globalDependencies) || !Array.isArray(isolation.targetBlocks)) {
    problems.push('platformDependencies must include parsed global dependencies and target blocks')
    return
  }
  const violations = checkPlatformDependencyPlacement(isolation.globalDependencies, isolation.targetBlocks)
  if (violations.length) problems.push(...violations)
  if (!isolation.isolated || isolation.violations?.length) problems.push('platform dependency isolation check must be clean')
}

function validateScenarios(matrix, problems) {
  const scenarios = Array.isArray(matrix.scenarios) ? matrix.scenarios : []
  const ids = scenarios.map(scenario => scenario.id)
  const expected = COMPATIBILITY_SCENARIOS.map(scenario => scenario.id)
  for (const id of expected) {
    if (!ids.includes(id)) problems.push(`compatibility scenario ${id} is required`)
  }
  if (new Set(ids).size !== ids.length) problems.push('compatibility scenario IDs must be unique')
  for (const scenario of scenarios) {
    if (!scenario.title || !scenario.requirement || !scenario.expectation) problems.push(`scenario ${scenario.id} is incomplete`)
  }
}

export function validateCompatMatrix(matrix) {
  const problems = []
  if (!matrix || typeof matrix !== 'object') return {ok: false, problems: ['matrix must be an object']}
  if (matrix.schemaVersion !== 1 || matrix.task !== 'R17') problems.push('matrix must target schemaVersion 1 and task R17')
  validateHost(matrix, problems)
  validateUpstream(matrix, problems)
  validatePackages(matrix, problems)
  validateDigests(matrix, problems)
  validatePlatformDependencies(matrix, problems)
  validateScenarios(matrix, problems)
  return {ok: problems.length === 0, problems}
}

function runCli() {
  const {values} = parseArgs({
    options: {
      check: {type: 'boolean'},
      json: {type: 'boolean'},
      baseline: {type: 'string'}
    }
  })
  const matrix = collectCompatMatrix(ROOT, values.baseline ? {baselineSha: values.baseline} : {})
  const validation = validateCompatMatrix(matrix)
  if (values.json) {
    console.log(JSON.stringify(values.check ? {...matrix, validation} : matrix, null, 2))
  }
  if (!validation.ok) {
    for (const problem of validation.problems) console.error(problem)
    process.exitCode = 1
    return
  }
  if (values.check && !values.json) {
    const digests = Object.keys(matrix.contracts.digests).length
    console.log(`M5 compatibility matrix OK: host ${matrix.host.packageVersion} API v${matrix.host.hostApiVersion}, ` + `${digests} contract digests, ${matrix.scenarios.length} scenarios, ` + `${matrix.platformDependencies.targetBlocks.length} target dependency blocks.`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli()
