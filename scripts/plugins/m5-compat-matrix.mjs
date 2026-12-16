import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {cp, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {dirname, isAbsolute, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual, parseArgs} from 'node:util'
import {build as esbuildBuild} from 'esbuild'
import {compareVersions, verifyDistribution, verifyExecutableManifest} from './catalog.mjs'
import {PERMISSIONS, validateManifest} from '../../packages/plugin-sdk/contract.mjs'
import {readPluginArchive} from '../../packages/plugin-tools/dist/archive.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const UPSTREAM_OWNER = 'Sunsy30'
const UPSTREAM_PRS = ['#220', '#222']
const CONTRACT_FILES = ['packages/plugin-sdk/permissions.json', 'packages/plugin-sdk/limits.json', 'scripts/plugins/catalog.mjs', 'scripts/plugins/schema.mjs', 'tests/fixtures/ui-plugin/protocols.json', 'tests/fixtures/refactor-samples.json']
const DEFAULT_LOCK_PATH = 'docs/plugin-platform/m5-compat-lock.json'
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
const TARGET_PLATFORMS = ['macos', 'windows', 'linux', 'android', 'ios', 'harmony']
export const TARGET_PROFILES = Object.freeze({
  macos: Object.freeze({target_os: 'macos', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: true, mobile: false}),
  windows: Object.freeze({target_os: 'windows', target_env: 'msvc', target_family: 'windows', unix: false, windows: true, desktop: true, mobile: false}),
  linux: Object.freeze({target_os: 'linux', target_env: 'gnu', target_family: 'unix', unix: true, windows: false, desktop: true, mobile: false}),
  android: Object.freeze({target_os: 'android', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true}),
  ios: Object.freeze({target_os: 'ios', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true}),
  // Harmony desktop builds use the Linux target OS with the OHOS environment.
  harmony: Object.freeze({target_os: 'linux', target_env: 'ohos', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true})
})
const PLATFORM_DEPENDENCY_RULES = [
  {crates: ['cocoa', 'core-foundation', 'core-foundation-sys', 'mac-notification-sys'], platforms: ['macos']},
  {pattern: /^objc2(?:-|$)/, platforms: ['macos', 'ios']},
  {crates: ['winreg', 'webview2-com', 'webview2-com-sys'], platforms: ['windows']},
  {pattern: /^windows(?:-|$)/, platforms: ['windows']},
  {crates: ['android-activity', 'jni', 'ndk', 'tauri-plugin-android-player'], platforms: ['android']},
  {crates: ['tauri-plugin-ios-player'], platforms: ['ios']},
  {crates: ['gtk', 'gtk-sys', 'webkit2gtk', 'webkit2gtk-sys'], platforms: ['linux']}
]
const EXTERNAL_OFFICIAL_PACKAGE = Object.freeze({
  id: 'licpp.music-charts',
  version: '0.2.4',
  expectedSha256: '5823f7b2994804bc02909d10cb1bf93671177be981ca20ddc65590371f5d95ff'
})
const SIGNED_CATALOG_FILES = ['catalog.json', 'index.json', 'catalog-v2.json', 'index-v2.json', 'catalog-v3.json', 'index-v3.json', 'catalog-v4.json', 'index-v4.json']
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

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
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
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {cwd: rootDir, encoding: 'utf8'}).trim()
  } catch (error) {
    // Isolated copies made for compatibility regression tests have no git history.
    if (existsSync(join(rootDir, '.git'))) throw error
    return '0'.repeat(40)
  }
}

function parseTargetSection(section) {
  if (!section.startsWith('target.') || !section.endsWith('.dependencies')) return null
  let inner = section.slice('target.'.length, -'.dependencies'.length)
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) inner = inner.slice(1, -1)
  if (!inner) return null
  if (inner.startsWith('cfg(') && inner.endsWith(')')) return {kind: 'cfg', cfg: inner.slice(4, -1)}
  return {kind: 'triple', cfg: inner}
}

function addCargoDependency(state, section, name) {
  if (section === 'dependencies') {
    state.global.add(name)
    return
  }
  const target = parseTargetSection(section)
  if (!target) return
  const key = `${target.kind}:${target.cfg}`
  if (!state.blocks.has(key)) state.blocks.set(key, {...target, dependencies: new Set()})
  state.blocks.get(key).dependencies.add(name)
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
    targetBlocks: [...state.blocks.values()].map(block => ({kind: block.kind, cfg: block.cfg, dependencies: [...block.dependencies].sort(compareText)})).sort((left, right) => compareText(left.cfg, right.cfg) || compareText(left.kind, right.kind))
  }
}

function decodeCfgEscape(character) {
  if (character === 'n') return '\n'
  if (character === 't') return '\t'
  if (character === 'r') return '\r'
  return character
}

class CfgParser {
  constructor(source) {
    this.text = String(source)
    this.index = 0
  }

  fail(message) {
    throw new Error(`${message} at offset ${this.index}`)
  }

  skipWhitespace() {
    while (this.index < this.text.length && /\s/.test(this.text[this.index])) this.index++
  }

  parseIdentifier() {
    this.skipWhitespace()
    const match = /^[A-Za-z_]\w*/.exec(this.text.slice(this.index))
    if (!match) this.fail('expected identifier')
    this.index += match[0].length
    return match[0]
  }

  parseString() {
    this.skipWhitespace()
    if (this.text[this.index] !== '"') this.fail('expected string literal')
    this.index++
    let value = ''
    while (this.index < this.text.length && this.text[this.index] !== '"') {
      if (this.text[this.index] === '\\') {
        this.index++
        if (this.index >= this.text.length) this.fail('unterminated string literal')
        value += decodeCfgEscape(this.text[this.index])
        this.index++
        continue
      }
      value += this.text[this.index++]
    }
    if (this.text[this.index] !== '"') this.fail('unterminated string literal')
    this.index++
    return value
  }

  parseList(operator) {
    const items = []
    this.skipWhitespace()
    if (this.text[this.index] === ')') {
      this.index++
      return {type: operator, items}
    }
    let closed = false
    while (this.index < this.text.length) {
      items.push(this.expression())
      this.skipWhitespace()
      if (this.text[this.index] === ',') {
        this.index++
        this.skipWhitespace()
        if (this.text[this.index] === ')') {
          this.index++
          closed = true
          break
        }
        continue
      }
      if (this.text[this.index] === ')') {
        this.index++
        closed = true
        break
      }
      this.fail('expected , or )')
    }
    if (!closed) this.fail(`unterminated ${operator}(...) expression`)
    return {type: operator, items}
  }

  expression() {
    this.skipWhitespace()
    const name = this.parseIdentifier()
    this.skipWhitespace()
    if (this.text[this.index] === '=') {
      this.index++
      const value = this.parseString()
      return {type: 'kv', key: name, value}
    }
    if (this.text[this.index] === '(') {
      this.index++
      if (name === 'not') {
        const inner = this.expression()
        this.skipWhitespace()
        if (this.text[this.index] === ',') this.index++
        this.skipWhitespace()
        if (this.text[this.index] !== ')') this.fail('expected ) to close not(...)')
        this.index++
        return {type: 'not', items: [inner]}
      }
      if (name !== 'all' && name !== 'any') this.fail(`unsupported cfg operator ${name}`)
      return this.parseList(name)
    }
    return {type: 'ident', name}
  }

  parse() {
    const expression = this.expression()
    this.skipWhitespace()
    if (this.index !== this.text.length) this.fail('unexpected trailing cfg input')
    return expression
  }
}

function parseCfgExpression(source) {
  return new CfgParser(source).parse()
}

function evaluateCfgNode(node, profile) {
  switch (node.type) {
    case 'kv':
      return Object.hasOwn(profile, node.key) ? profile[node.key] === node.value : false
    case 'ident':
      return Boolean(profile[node.name])
    case 'not':
      return !evaluateCfgNode(node.items[0], profile)
    case 'all':
      return node.items.every(item => evaluateCfgNode(item, profile))
    case 'any':
      return node.items.some(item => evaluateCfgNode(item, profile))
    default:
      throw new Error(`Unsupported cfg node: ${node.type}`)
  }
}

export function evaluateCfgExpression(source, platform) {
  const profile = TARGET_PROFILES[platform]
  if (!profile) throw new Error(`Unknown target platform: ${platform}`)
  return evaluateCfgNode(parseCfgExpression(source), profile)
}

function tripleMatchesPlatform(triple, platform) {
  const normalized = String(triple).toLowerCase()
  if (normalized.includes('android')) return platform === 'android'
  if (normalized.includes('ohos') || normalized.includes('harmony')) return platform === 'harmony'
  if (normalized.includes('windows')) return platform === 'windows'
  if (normalized.includes('apple-ios') || /(?:^|-)ios(?:-|$)/.test(normalized)) return platform === 'ios'
  if (normalized.includes('darwin') || normalized.includes('macos')) return platform === 'macos'
  if (normalized.includes('linux')) return platform === 'linux'
  return false
}

function activePlatformsForBlock(block) {
  if (block.kind === 'triple') {
    return TARGET_PLATFORMS.filter(platform => tripleMatchesPlatform(block.cfg, platform))
  }
  const ast = parseCfgExpression(block.cfg)
  return TARGET_PLATFORMS.filter(platform => evaluateCfgNode(ast, TARGET_PROFILES[platform]))
}

function matchingRule(crate) {
  return PLATFORM_DEPENDENCY_RULES.find(rule => (rule.crates ? rule.crates.includes(crate) : rule.pattern.test(crate)))
}

function blockLabel(block) {
  if (block.kind === 'triple') return `target ${block.cfg}`
  return `cfg(${block.cfg})`
}

function globalDependencyViolations(globalDependencies) {
  const violations = []
  for (const crate of globalDependencies) {
    const rule = matchingRule(crate)
    if (!rule) continue
    const outOfScope = TARGET_PLATFORMS.filter(platform => !rule.platforms.includes(platform))
    violations.push(`${crate} in global [dependencies] leaks to ${outOfScope.join(', ')}; allowed ${rule.platforms.join('/')}`)
  }
  return violations
}

function blockParseErrors(block, dependencies, error) {
  const label = blockLabel(block)
  if (dependencies.length === 0) return [`cannot parse ${label}: ${error.message}`]
  return dependencies.map(crate => `${crate} in ${label} cannot be parsed: ${error.message}`)
}

function targetBlockViolations(block) {
  const dependencies = Array.isArray(block.dependencies) ? block.dependencies : []
  let activePlatforms
  try {
    activePlatforms = activePlatformsForBlock(block)
  } catch (error) {
    return blockParseErrors(block, dependencies, error)
  }
  const label = blockLabel(block)
  const violations = []
  for (const crate of dependencies) {
    const rule = matchingRule(crate)
    if (!rule) continue
    const outOfScope = activePlatforms.filter(platform => !rule.platforms.includes(platform))
    if (outOfScope.length > 0) {
      violations.push(`${crate} in ${label} leaks to ${outOfScope.join(', ')}; allowed ${rule.platforms.join('/')}`)
    }
  }
  return violations
}

function checkPlatformDependencyPlacement(globalDependencies, targetBlocks) {
  return [...globalDependencyViolations(globalDependencies), ...targetBlocks.flatMap(targetBlockViolations)]
}

function blockActiveForPlatform(block, platform) {
  try {
    if (block.kind === 'triple') return tripleMatchesPlatform(block.cfg, platform)
    return evaluateCfgExpression(block.cfg, platform)
  } catch {
    return false
  }
}

function computeEffectiveDependencies(globalDependencies, targetBlocks) {
  const effective = {}
  for (const platform of TARGET_PLATFORMS) {
    const dependencies = new Set(globalDependencies)
    for (const block of targetBlocks) {
      if (!blockActiveForPlatform(block, platform)) continue
      for (const crate of block.dependencies) dependencies.add(crate)
    }
    effective[platform] = [...dependencies].sort(compareText)
  }
  return effective
}

function collectPlatformDependencies(rootDir, packageVersion) {
  const parsed = parseCargoManifest(readText(rootDir, 'src-tauri/Cargo.toml'))
  const violations = checkPlatformDependencyPlacement(parsed.globalDependencies, parsed.targetBlocks)
  const effectiveDependenciesByTarget = computeEffectiveDependencies(parsed.globalDependencies, parsed.targetBlocks)
  const rejectedByRule = {}
  for (const crate of new Set([...parsed.globalDependencies, ...parsed.targetBlocks.flatMap(block => block.dependencies)])) {
    const rule = matchingRule(crate)
    if (!rule) continue
    const leaked = TARGET_PLATFORMS.filter(platform => !rule.platforms.includes(platform) && effectiveDependenciesByTarget[platform].includes(crate))
    if (leaked.length > 0) rejectedByRule[crate] = leaked
  }
  return {
    cargoPackageVersion: parsed.packageVersion,
    matchesPackageJson: parsed.packageVersion === packageVersion,
    globalDependencies: parsed.globalDependencies,
    targetBlocks: parsed.targetBlocks,
    effectiveDependenciesByTarget,
    rejectedByRule: sortRecord(rejectedByRule),
    violations,
    isolated: violations.length === 0
  }
}

function collectDigests(rootDir) {
  return Object.fromEntries(
    CONTRACT_FILES.map(file => {
      const bytes = readFileSync(join(rootDir, file))
      return [file, {sha256: sha256Bytes(bytes), bytes: bytes.length}]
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

export function createCompatLock(matrix, options = {}) {
  const lock = {
    schemaVersion: 1,
    task: 'R17',
    host: {
      packageVersion: matrix.host?.packageVersion ?? null,
      cargoPackageVersion: matrix.host?.cargoPackageVersion ?? null,
      hostApiVersion: matrix.host?.hostApiVersion ?? null
    },
    packages: Object.fromEntries(
      Object.keys(PACKAGE_FILES)
        .sort(compareText)
        .map(name => {
          const entry = matrix.packages?.[name] ?? {}
          return [
            name,
            {
              version: entry.version ?? null,
              exports: sortRecord(entry.exports),
              dependencies: sortRecord(entry.dependencies),
              peerDependencies: sortRecord(entry.peerDependencies)
            }
          ]
        })
    ),
    contracts: {
      digests: sortRecord(matrix.contracts?.digests)
    }
  }
  const external = options.external ?? matrix.external
  if (external !== undefined && external !== null) lock.external = external
  return lock
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function joinFieldPath(parent, key) {
  if (!parent) return key
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${parent}.${key}`
  return `${parent}[${JSON.stringify(key)}]`
}

function compareLockValues(expected, actual, field, differences) {
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort(compareText)
    for (const key of keys) {
      const nextField = joinFieldPath(field, key)
      if (!Object.hasOwn(expected, key)) {
        differences.push({field: nextField, expected: undefined, actual: actual[key]})
        continue
      }
      if (!Object.hasOwn(actual, key)) {
        differences.push({field: nextField, expected: expected[key], actual: undefined})
        continue
      }
      compareLockValues(expected[key], actual[key], nextField, differences)
    }
    return
  }
  if (!isDeepStrictEqual(expected, actual)) differences.push({field: field || '<root>', expected, actual})
}

function formatDifference(difference) {
  const render = value => (value === undefined ? '<missing>' : JSON.stringify(value))
  return `${difference.field}: expected ${render(difference.expected)}, actual ${render(difference.actual)}`
}

export function compareCompatLock(matrix, lock) {
  if (!isPlainObject(lock)) {
    return {ok: false, differences: [{field: '<lock>', expected: 'object', actual: typeof lock}], problems: ['compat lock must be a JSON object']}
  }
  const actual = createCompatLock(matrix)
  if (Object.hasOwn(lock, 'external') && lock.external !== null && lock.external !== undefined) {
    actual.external = matrix.external ?? null
  } else {
    delete actual.external
  }
  const differences = []
  compareLockValues(lock, actual, '', differences)
  return {ok: differences.length === 0, differences, problems: differences.map(formatDifference)}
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
    if (!Number.isInteger(digests[file]?.bytes) || digests[file].bytes <= 0) problems.push(`contracts.digests[${file}] must record the file byte length`)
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
  const expectedEffective = computeEffectiveDependencies(isolation.globalDependencies, isolation.targetBlocks)
  if (!isPlainObject(isolation.effectiveDependenciesByTarget)) {
    problems.push('platformDependencies.effectiveDependenciesByTarget is required')
  } else if (!isDeepStrictEqual(sortRecord(isolation.effectiveDependenciesByTarget), expectedEffective)) {
    problems.push('platformDependencies.effectiveDependenciesByTarget must match evaluated target dependencies')
  }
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

let pluginRegistryModule

async function loadPluginRegistryModule() {
  if (!pluginRegistryModule) {
    const {outputFiles} = await esbuildBuild({
      entryPoints: [join(ROOT, 'src/services/pluginRegistry.ts')],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node'
    })
    const directory = await mkdtemp(join(tmpdir(), 'm5-plugin-registry-'))
    const file = join(directory, 'pluginRegistry.cjs')
    try {
      await writeFile(file, outputFiles[0].text)
      pluginRegistryModule = createRequire(import.meta.url)(file)
    } finally {
      await rm(directory, {recursive: true, force: true})
    }
  }
  return pluginRegistryModule
}

function resolveInput(rootDir, value) {
  if (!value) return null
  return isAbsolute(value) ? value : resolve(rootDir, value)
}

function collectSignedCatalogDigests(directory) {
  const digests = {}
  for (const file of SIGNED_CATALOG_FILES) {
    const path = join(directory, file)
    if (!existsSync(path)) continue
    const bytes = readFileSync(path)
    digests[file] = {sha256: sha256Bytes(bytes), bytes: bytes.length}
  }
  return sortRecord(digests)
}

function makeRegistrySnapshot(catalog, {platform, appVersion, executablePermissions}) {
  return {
    catalog: {
      expiresAt: catalog?.expiresAt ?? 0,
      authors: catalog?.authors ?? [],
      plugins: catalog?.plugins ?? [],
      revoked: catalog?.revoked ?? []
    },
    status: 'online',
    installed: [],
    platform,
    appVersion,
    executableHost: true,
    executablePermissions: [...executablePermissions]
  }
}

function applicableReleasePermissions(release, platform) {
  return (release.permissions ?? []).filter(permission => typeof permission !== 'string' && (!permission.platforms || permission.platforms.includes(platform)))
}

function highestEligibleRelease(entry, snapshot, supportsPluginPermission) {
  let selected
  for (const release of entry.releases ?? []) {
    if (!release.platforms?.includes(snapshot.platform)) continue
    if (compareVersions(release.minAppVersion, snapshot.appVersion) > 0) continue
    if (release.format !== 'bmplugin/1') continue
    if (release.hostApiVersion !== 1 && release.hostApiVersion !== 2) continue
    const required = applicableReleasePermissions(release, snapshot.platform).filter(permission => permission.required !== false)
    if (required.some(permission => !supportsPluginPermission(snapshot, permission.name, release))) continue
    if (!selected || compareVersions(release.version, selected.version) > 0) selected = release
  }
  return selected
}

async function verifySignedCatalogTamper({directory, verifyOptions, signedFile}) {
  const temporary = await mkdtemp(join(tmpdir(), 'm5-catalog-tamper-'))
  try {
    const copy = join(temporary, 'catalog')
    await cp(directory, copy, {recursive: true})
    const target = join(copy, signedFile)
    const bytes = await readFile(target)
    bytes[bytes.length - 1] ^= 0x01
    await writeFile(target, bytes)
    const options = {...verifyOptions, directory: copy}
    try {
      await verifyDistribution(options)
    } catch {
      return {rejected: true, signedFile}
    }
    return {rejected: false, signedFile}
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
}

function resolveFirstInput(rootDir, ...values) {
  for (const value of values) {
    if (value) return resolveInput(rootDir, value)
  }
  return undefined
}

function failReport(report, problems, errorMessage, problemMessage = errorMessage) {
  report.status = 'failed'
  report.error = errorMessage
  problems.push(problemMessage)
}

async function verifyCatalogInput(rootDir, options, catalogInput, catalogReport, problems) {
  if (!catalogInput) return {}
  try {
    const stats = statSync(catalogInput)
    const directory = stats.isDirectory() ? catalogInput : dirname(catalogInput)
    const publicKey = resolveFirstInput(rootDir, options.publicKey, options.catalogPublicKey)
    if (!publicKey) throw new Error('catalog verification requires publicKey (--public-key)')
    const verifyOptions = {
      directory,
      publicKey,
      recoveryPublicKey: resolveFirstInput(rootDir, options.recoveryPublicKey, options.catalogRecoveryPublicKey),
      verifyV2: Boolean(options.verifyV2),
      verifyV3: Boolean(options.verifyV3),
      allowExpiredLegacy: Boolean(options.allowExpiredLegacy),
      desktopOnly: Boolean(options.desktopOnly)
    }
    const catalog = await verifyDistribution(verifyOptions)
    catalogReport.status = 'verified'
    catalogReport.path = options.catalog
    catalogReport.revision = catalog.revision
    catalogReport.pluginCount = catalog.plugins.length
    catalogReport.files = collectSignedCatalogDigests(directory)
    return {catalog, catalogDirectory: directory, verifyOptions}
  } catch (error) {
    catalogReport.path = options.catalog
    failReport(catalogReport, problems, error.message, `catalog verification failed: ${error.message}`)
    return {}
  }
}

function verifyPackageInput(options, packageInput, packageReport, problems) {
  if (!packageInput) return {}
  try {
    const bytes = readFileSync(packageInput)
    const sha256 = sha256Bytes(bytes)
    const archive = readPluginArchive(bytes)
    const manifest = validateManifest(archive.manifest)
    packageReport.status = 'verified'
    packageReport.path = options.package
    packageReport.id = manifest.id
    packageReport.version = manifest.version
    packageReport.sha256 = sha256
    packageReport.bytes = bytes.length
    return {packageBytes: bytes, packageSha256: sha256, packageManifest: manifest}
  } catch (error) {
    packageReport.path = options.package
    failReport(packageReport, problems, error.message, `package verification failed: ${error.message}`)
    return {}
  }
}

async function crossCheckPackageWithCatalog({catalog, packageBytes, packageSha256, packageManifest, packageReport, problems}) {
  if (!catalog || !packageBytes || !packageManifest) return
  const plugin = catalog.plugins.find(entry => entry.id === packageManifest.id)
  const release = plugin?.releases.find(entry => entry.version === packageManifest.version)
  if (!plugin || !release) {
    const message = `package ${packageManifest.id}@${packageManifest.version} is not listed in the verified catalog`
    failReport(packageReport, problems, message, `package verification failed: ${message}`)
    return
  }
  if (release.sha256 !== packageSha256 || release.size !== packageBytes.length) {
    const message = `package digest mismatch: expected sha256 ${release.sha256} (${release.size} bytes), actual ${packageSha256} (${packageBytes.length} bytes)`
    failReport(packageReport, problems, message, `package verification failed: ${message}`)
    return
  }
  try {
    await verifyExecutableManifest(packageBytes, plugin, release)
    packageReport.catalogMatch = true
    packageReport.releaseSha256 = release.sha256
  } catch (error) {
    failReport(packageReport, problems, error.message, `package verification failed: ${error.message}`)
  }
}

function checkOfficialPackage({packageManifest, packageSha256, officialReport, problems}) {
  const matchesOfficial = packageManifest?.id === EXTERNAL_OFFICIAL_PACKAGE.id && packageManifest.version === EXTERNAL_OFFICIAL_PACKAGE.version
  if (matchesOfficial && packageSha256 === EXTERNAL_OFFICIAL_PACKAGE.expectedSha256) {
    officialReport.status = 'verified'
    officialReport.actualSha256 = packageSha256
    return
  }
  if (matchesOfficial) {
    officialReport.status = 'failed'
    officialReport.actualSha256 = packageSha256
    officialReport.error = `expected sha256 ${EXTERNAL_OFFICIAL_PACKAGE.expectedSha256}, actual ${packageSha256}`
    problems.push(`external package ${EXTERNAL_OFFICIAL_PACKAGE.id}@${EXTERNAL_OFFICIAL_PACKAGE.version} sha256 mismatch: ${officialReport.error}`)
    return
  }
  if (packageManifest) {
    officialReport.note = `Provided package ${packageManifest.id}@${packageManifest.version} is not the official external release; official artifact remains pending`
  }
}

function createScenario(id, title) {
  return {id, title, status: 'pending', checks: [], problems: []}
}

function addScenarioCheck(problems, scenario, id, ok, detail) {
  scenario.checks.push({id, status: ok ? 'verified' : 'failed', detail})
  if (ok) return
  scenario.problems.push(`${id}: ${detail}`)
  problems.push(`${scenario.id}/${id}: ${detail}`)
}

function finalizeScenario(scenarios, scenario) {
  if (scenario.checks.some(check => check.status === 'failed')) scenario.status = 'failed'
  else if (scenario.checks.length > 0) scenario.status = 'verified'
  else scenario.status = 'pending'
  scenarios.push(scenario)
}

function collectOldReleases(catalog) {
  const releases = []
  for (const plugin of catalog.plugins) {
    for (const release of plugin.releases) {
      if (compareVersions(release.minAppVersion, '0.6.0') <= 0) releases.push({plugin, release})
    }
  }
  return releases
}

function buildOldPackageScenario(context) {
  const {catalog, packageManifest, packageReport, pluginReleases, newHostVersion, platformOption, allPermissions, problems, scenarios} = context
  const scenario = createScenario('old-package-new-host', '旧包 × 新宿主')
  const oldReleases = collectOldReleases(catalog)
  if (oldReleases.length === 0) {
    addScenarioCheck(problems, scenario, 'old-package-present', false, 'catalog has no release with minAppVersion <= 0.6.0 to verify old-package compatibility')
  }
  for (const {plugin, release} of oldReleases) {
    const entry = {...plugin, releases: [release]}
    const platform = release.platforms.includes(platformOption) ? platformOption : release.platforms[0]
    const snapshot = makeRegistrySnapshot({...catalog, plugins: [entry]}, {platform, appVersion: newHostVersion, executablePermissions: allPermissions})
    const result = pluginReleases(snapshot, entry)
    const detail = `expected installable ${release.version} on host ${newHostVersion}/${platform}, got ${result.installable?.version ?? 'none'} (${result.incompatible ?? 'compatible'})`
    addScenarioCheck(problems, scenario, `${plugin.id}@${release.version}`, result.installable?.version === release.version, detail)
  }
  if (packageReport.status === 'verified' && packageReport.catalogMatch && packageManifest && compareVersions(packageManifest.minAppVersion, '0.6.0') <= 0) {
    addScenarioCheck(problems, scenario, 'package-digest-match', true, `${packageManifest.id}@${packageManifest.version} sha256 ${context.packageSha256} matches verified catalog release`)
  }
  finalizeScenario(scenarios, scenario)
}

function checkOldHostVersion(context, scenario, plugin) {
  const {oldHostSnapshot, oldHostVersion, pluginReleases, supportsPluginPermission, problems} = context
  const expected = highestEligibleRelease(plugin, oldHostSnapshot, supportsPluginPermission)
  const result = pluginReleases(oldHostSnapshot, plugin)
  const oldOk = (result.installable?.version ?? null) === (expected?.version ?? null)
  addScenarioCheck(problems, scenario, `${plugin.id}-old-host`, oldOk, `host ${oldHostVersion} expected ${expected?.version ?? 'rejection'}, got ${result.installable?.version ?? 'none'} (${result.incompatible ?? 'compatible'})`)
  if (!expected && plugin.releases.length > 0) {
    addScenarioCheck(problems, scenario, `${plugin.id}-old-host-reject`, Boolean(result.incompatible), `host ${oldHostVersion} must reject incompatible release, got incompatible=${result.incompatible ?? 'none'}`)
  }
  if (result.installable) {
    const minVersionOk = compareVersions(result.installable.minAppVersion, oldHostVersion) <= 0
    addScenarioCheck(problems, scenario, `${plugin.id}-old-host-min-version`, minVersionOk, `selected release ${result.installable.version} minAppVersion ${result.installable.minAppVersion} must not exceed host ${oldHostVersion}`)
  }
}

function checkOldHostPermissions(context, scenario, plugin) {
  const {oldPermissionSnapshot, platformOption, pluginReleases, supportsPluginPermission, problems} = context
  const expected = highestEligibleRelease(plugin, oldPermissionSnapshot, supportsPluginPermission)
  const result = pluginReleases(oldPermissionSnapshot, plugin)
  const permissionOk = (result.installable?.version ?? null) === (expected?.version ?? null)
  addScenarioCheck(problems, scenario, `${plugin.id}-old-permissions`, permissionOk, `old permission set expected ${expected?.version ?? 'rejection'}, got ${result.installable?.version ?? 'none'} (${result.incompatible ?? 'compatible'})`)
  for (const release of plugin.releases) {
    const required = applicableReleasePermissions(release, platformOption).filter(permission => permission.required !== false)
    const unsupported = required.filter(permission => !supportsPluginPermission(oldPermissionSnapshot, permission.name, release))
    if (unsupported.length === 0) continue
    const detail = `release ${release.version} requires unsupported ${unsupported.map(item => item.name).join(', ')} and must not be selected on old host`
    addScenarioCheck(problems, scenario, `${plugin.id}@${release.version}-rejects-unknown-permission`, result.installable?.version !== release.version, detail)
  }
}

function buildOldHostScenario(context) {
  const {catalog, oldHostVersion, newHostVersion, platformOption, allPermissions, options, scenarios} = context
  const scenario = createScenario('old-host-compatible-catalog', '旧宿主 × 兼容目录')
  context.oldHostSnapshot = makeRegistrySnapshot(catalog, {platform: platformOption, appVersion: oldHostVersion, executablePermissions: allPermissions})
  context.oldPermissionSnapshot = makeRegistrySnapshot(catalog, {
    platform: platformOption,
    appVersion: newHostVersion,
    executablePermissions: options.oldExecutablePermissions ?? ['views.open']
  })
  for (const plugin of catalog.plugins) {
    checkOldHostVersion(context, scenario, plugin)
    checkOldHostPermissions(context, scenario, plugin)
  }
  finalizeScenario(scenarios, scenario)
}

function reducedPermissionSnapshot(context, permission) {
  return makeRegistrySnapshot(context.catalog, {
    platform: context.platformOption,
    appVersion: context.newHostVersion,
    executablePermissions: context.allPermissions.filter(name => name !== permission.name)
  })
}

function checkRequiredPermission(context, scenario, plugin, release, permission, singleEntry) {
  const reducedSnapshot = reducedPermissionSnapshot(context, permission)
  const missingResult = context.pluginReleases(reducedSnapshot, singleEntry)
  const detail = `required capability ${permission.name} missing must reject ${release.version}, got ${missingResult.installable?.version ?? 'rejected'}`
  addScenarioCheck(context.problems, scenario, `${plugin.id}@${release.version}-required-${permission.name}`, missingResult.installable?.version !== release.version, detail)
  const capability = context.pluginCapability(reducedSnapshot, permission, release, false)
  const capabilityOk = capability.available === false && capability.granted === false
  addScenarioCheck(context.problems, scenario, `${plugin.id}@${release.version}-required-${permission.name}-capability`, capabilityOk, `required capability ${permission.name} must report unavailable, got ${JSON.stringify(capability)}`)
}

function checkOptionalPermission(context, scenario, plugin, release, permission, singleEntry) {
  const reducedSnapshot = reducedPermissionSnapshot(context, permission)
  const optionalResult = context.pluginReleases(reducedSnapshot, singleEntry)
  const degradeOk = optionalResult.installable?.version === release.version && optionalResult.incompatible === undefined
  const detail = `optional capability ${permission.name} missing must degrade without blocking ${release.version}, got ${optionalResult.installable?.version ?? optionalResult.incompatible ?? 'none'}`
  addScenarioCheck(context.problems, scenario, `${plugin.id}@${release.version}-optional-${permission.name}`, degradeOk, detail)
  const capability = context.pluginCapability(reducedSnapshot, permission, release, false)
  const capabilityOk = capability.available === false && capability.granted === false
  addScenarioCheck(context.problems, scenario, `${plugin.id}@${release.version}-optional-${permission.name}-capability`, capabilityOk, `optional capability ${permission.name} must report unavailable without blocking, got ${JSON.stringify(capability)}`)
}

function checkReleasePermissions(context, scenario, plugin, release) {
  const singleEntry = {...plugin, releases: [release]}
  const baseResult = context.pluginReleases(context.newHostSnapshot, singleEntry)
  if (baseResult.installable?.version !== release.version) return
  for (const permission of applicableReleasePermissions(release, context.platformOption)) {
    const reducedSnapshot = reducedPermissionSnapshot(context, permission)
    if (context.supportsPluginPermission(reducedSnapshot, permission.name, release)) continue
    if (permission.required !== false) checkRequiredPermission(context, scenario, plugin, release, permission, singleEntry)
    else checkOptionalPermission(context, scenario, plugin, release, permission, singleEntry)
  }
}

function checkPackagePlatformSelection(context, scenario) {
  const {packageManifest, packageReport, catalog, packagePlatform, newHostVersion, platformOption, allPermissions, pluginReleases, problems} = context
  if (packageManifest?.platforms && !packageManifest.platforms.includes(platformOption)) {
    const detail = `platform ${platformOption} is not declared by ${packageManifest.id}@${packageManifest.version}; available ${packageManifest.platforms.join(', ')}`
    addScenarioCheck(problems, scenario, 'package-platform', false, detail)
    return
  }
  if (packageReport.status !== 'verified' || !packageManifest) return
  const platformSnapshot = makeRegistrySnapshot(catalog, {platform: packagePlatform, appVersion: newHostVersion, executablePermissions: allPermissions})
  const plugin = catalog.plugins.find(entry => entry.id === packageManifest.id)
  if (!plugin) return
  const selected = pluginReleases(platformSnapshot, plugin).installable
  addScenarioCheck(problems, scenario, 'package-platform-selection', Boolean(selected), `verified package ${packageManifest.id}@${packageManifest.version} must have a selectable release on ${packagePlatform}`)
}

function buildNewPackageScenario(context) {
  const {catalog, newHostVersion, pluginReleases, supportsPluginPermission, packageManifest, packageReport, problems, scenarios} = context
  const scenario = createScenario('new-package-new-host', '新包 × 新宿主')
  for (const plugin of catalog.plugins) {
    const expected = highestEligibleRelease(plugin, context.newHostSnapshot, supportsPluginPermission)
    const result = pluginReleases(context.newHostSnapshot, plugin)
    const newOk = (result.installable?.version ?? null) === (expected?.version ?? null)
    addScenarioCheck(problems, scenario, `${plugin.id}-new-host`, newOk, `host ${newHostVersion} expected ${expected?.version ?? 'rejection'}, got ${result.installable?.version ?? 'none'} (${result.incompatible ?? 'compatible'})`)
    for (const release of plugin.releases) checkReleasePermissions(context, scenario, plugin, release)
    if (packageManifest?.id === plugin.id && packageReport.status === 'verified' && packageReport.catalogMatch) {
      const detail = `verified package ${packageManifest.id}@${packageManifest.version} must be selectable on host ${newHostVersion}`
      addScenarioCheck(problems, scenario, `${plugin.id}-package-select`, result.installable !== undefined, detail)
    }
  }
  checkPackagePlatformSelection(context, scenario)
  finalizeScenario(scenarios, scenario)
}

function checkPackageTamper(context) {
  const {packageBytes, packageReport, packageSha256, tamper, problems} = context
  if (!(packageBytes && packageReport.status === 'verified' && packageReport.catalogMatch)) return
  const tampered = Buffer.from(packageBytes)
  tampered[tampered.length - 1] ^= 0x01
  let rejected = false
  try {
    readPluginArchive(tampered)
    rejected = sha256Bytes(tampered) !== packageSha256
  } catch {
    rejected = true
  }
  const status = rejected ? 'verified' : 'failed'
  const detail = rejected ? 'tampered package byte rejected by archive/digest validation' : 'tampered package was accepted'
  tamper.checks.push({id: 'package-content-1-byte', status, detail})
  if (!rejected) problems.push('tamper check failed: package content tampered by 1 byte was accepted')
}

async function checkCatalogTamper(context) {
  const {catalogDirectory, catalogReport, verifyOptions, tamper, options, problems} = context
  if (!(catalogDirectory && catalogReport.status === 'verified')) return
  const signedFile = options.desktopOnly ? 'catalog-v3.json' : 'catalog.json'
  try {
    const outcome = await verifySignedCatalogTamper({directory: catalogDirectory, verifyOptions, signedFile})
    const status = outcome.rejected ? 'verified' : 'failed'
    const detail = outcome.rejected ? `tampered ${outcome.signedFile} rejected by signature verification` : `tampered ${outcome.signedFile} was accepted`
    tamper.checks.push({id: 'catalog-signature-1-byte', status, detail})
    if (!outcome.rejected) problems.push(`tamper check failed: ${signedFile} tampered by 1 byte was accepted`)
  } catch (error) {
    tamper.checks.push({id: 'catalog-signature-1-byte', status: 'failed', detail: `unable to run catalog tamper check: ${error.message}`})
    problems.push(`tamper check failed: unable to run catalog tamper check: ${error.message}`)
  }
}

function tamperStatus(checks) {
  if (checks.length === 0) return 'pending'
  if (checks.some(check => check.status === 'failed')) return 'failed'
  return 'verified'
}

async function buildScenarios(context) {
  if (!context.catalog) {
    const pendingReason = ['Requires --catalog <signed catalog directory>']
    context.scenarios.push({...createScenario('old-package-new-host', '旧包 × 新宿主'), problems: pendingReason}, {...createScenario('old-host-compatible-catalog', '旧宿主 × 兼容目录'), problems: pendingReason}, {...createScenario('new-package-new-host', '新包 × 新宿主'), problems: pendingReason})
    return
  }
  const registry = await loadPluginRegistryModule()
  Object.assign(context, {
    ...registry,
    platformOption: context.options.platform ?? 'android',
    allPermissions: Array.isArray(context.options.executablePermissions) ? context.options.executablePermissions : PERMISSIONS,
    newHostVersion: context.options.newHostVersion ?? '0.6.2',
    oldHostVersion: context.options.oldHostVersion ?? '0.5.0'
  })
  context.packagePlatform = context.packageManifest?.platforms?.includes(context.platformOption) ? context.platformOption : (context.packageManifest?.platforms?.[0] ?? context.platformOption)
  context.newHostSnapshot = makeRegistrySnapshot(context.catalog, {
    platform: context.platformOption,
    appVersion: context.newHostVersion,
    executablePermissions: context.allPermissions
  })
  buildOldPackageScenario(context)
  buildOldHostScenario(context)
  buildNewPackageScenario(context)
  checkPackageTamper(context)
  await checkCatalogTamper(context)
  context.tamper.status = tamperStatus(context.tamper.checks)
}

function reportSucceeded({problems, catalogReport, packageReport, officialReport, scenarios, tamper}) {
  if (problems.length > 0) return false
  if ([catalogReport, packageReport, officialReport].some(report => report.status === 'failed')) return false
  if (scenarios.some(scenario => scenario.status === 'failed')) return false
  return tamper.status !== 'failed'
}

export async function verifyCatalogAndInstallerMatrix(rootDir = ROOT, options = {}) {
  const root = resolve(rootDir)
  const problems = []
  const catalogReport = {
    status: 'pending',
    hint: 'Pass --catalog <signed catalog directory> and --public-key <public key path> to verify a real signed catalog'
  }
  const packageReport = {
    status: 'pending',
    hint: 'Pass --package <path to .bmplugin> to verify a real signed package'
  }
  const officialReport = {
    id: EXTERNAL_OFFICIAL_PACKAGE.id,
    version: EXTERNAL_OFFICIAL_PACKAGE.version,
    expectedSha256: EXTERNAL_OFFICIAL_PACKAGE.expectedSha256,
    status: 'pending',
    hint: 'Pass --package <path> pointing to a local copy of licpp.music-charts@0.2.4 to verify the official Release artifact'
  }
  const catalogInput = resolveInput(root, options.catalog)
  const packageInput = resolveInput(root, options.package)
  const catalogState = await verifyCatalogInput(root, options, catalogInput, catalogReport, problems)
  const packageState = verifyPackageInput(options, packageInput, packageReport, problems)
  const {catalog, catalogDirectory, verifyOptions} = catalogState
  const {packageBytes, packageSha256, packageManifest} = packageState
  await crossCheckPackageWithCatalog({catalog, packageBytes, packageSha256, packageManifest, packageReport, problems})
  checkOfficialPackage({packageManifest, packageSha256, officialReport, problems})

  const scenarios = []
  const tamper = {status: 'pending', checks: []}
  const context = {
    catalog: catalog ?? null,
    catalogDirectory,
    catalogReport,
    options,
    packageBytes,
    packageManifest,
    packageReport,
    packageSha256,
    problems,
    scenarios,
    tamper,
    verifyOptions
  }
  await buildScenarios(context)

  const ok = reportSucceeded({problems, catalogReport, packageReport, officialReport, scenarios, tamper})
  return {
    schemaVersion: 1,
    task: 'R17',
    ok,
    catalog: catalogReport,
    package: packageReport,
    officialRelease: officialReport,
    external: {
      catalog: catalogReport,
      package: packageReport,
      officialRelease: officialReport
    },
    scenarios,
    tamper,
    problems
  }
}

function createExternalLockSummary(report) {
  if (!report) return null
  const external = {}
  if (report.catalog?.status === 'verified') {
    external.catalog = {
      revision: report.catalog.revision,
      files: sortRecord(report.catalog.files)
    }
  }
  if (report.package?.status === 'verified') {
    external.package = {
      id: report.package.id,
      version: report.package.version,
      sha256: report.package.sha256,
      bytes: report.package.bytes
    }
  }
  return Object.keys(external).length > 0 ? external : null
}

function defaultCliRoot() {
  const cwd = process.cwd()
  if (existsSync(join(cwd, 'package.json')) && existsSync(join(cwd, 'src-tauri/Cargo.toml')) && existsSync(join(cwd, 'packages/plugin-sdk/contract.mjs'))) return cwd
  return ROOT
}

function buildCliVerificationOptions(values) {
  return {
    catalog: values.catalog,
    package: values.package,
    publicKey: values['public-key'],
    recoveryPublicKey: values['recovery-public-key'],
    verifyV2: values['verify-v2'],
    verifyV3: values['verify-v3'],
    desktopOnly: values['desktop-only'],
    platform: values.platform
  }
}

function failCli(problems) {
  for (const problem of problems) console.error(problem)
  process.exitCode = 1
}

async function runFreezeCli({root, matrix, values, verificationOptions, hasExternalInput}) {
  const validation = validateCompatMatrix(matrix)
  if (!validation.ok) {
    failCli(validation.problems)
    return
  }
  let external
  if (hasExternalInput) {
    const verification = await verifyCatalogAndInstallerMatrix(root, verificationOptions)
    if (!verification.ok) {
      failCli(verification.problems)
      return
    }
    external = createExternalLockSummary(verification)
  }
  const lock = createCompatLock(matrix, {external})
  const target = resolve(root, values.freeze)
  mkdirSync(dirname(target), {recursive: true})
  writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`)
  if (values.json) console.log(JSON.stringify(lock, null, 2))
  else console.log(`M5 compatibility lock written: ${values.freeze}`)
}

async function compareWithLock({root, matrix, values, verificationOptions, hasExternalInput}) {
  const lockPath = values.lock ? resolve(root, values.lock) : join(root, DEFAULT_LOCK_PATH)
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    let liveMatrix = matrix
    let verification
    if (hasExternalInput) {
      verification = await verifyCatalogAndInstallerMatrix(root, verificationOptions)
      const external = createExternalLockSummary(verification)
      if (external) liveMatrix = {...matrix, external}
    }
    return {lockComparison: compareCompatLock(liveMatrix, lock), verification}
  } catch (error) {
    const message = `unable to read compat lock: ${error.message}`
    return {lockComparison: {ok: false, differences: [], problems: [message]}}
  }
}

function printCheckSummary(matrix, values, lockComparison) {
  const digests = Object.keys(matrix.contracts.digests).length
  let lockSummary = ''
  if (lockComparison?.ok) lockSummary = `, lock ${values.lock ?? DEFAULT_LOCK_PATH} OK`
  console.log(
    `M5 compatibility matrix OK: host ${matrix.host.packageVersion} API v${matrix.host.hostApiVersion}, ` +
      `${digests} contract digests, ${matrix.scenarios.length} scenarios, ` +
      `${matrix.platformDependencies.targetBlocks.length} target dependency blocks, ` +
      `${Object.keys(matrix.platformDependencies.effectiveDependenciesByTarget).length} target profiles${lockSummary}.`
  )
}

function printCheckJson(matrix, validation, lockComparison, verification) {
  const payload = {...matrix, validation}
  if (lockComparison) payload.lock = lockComparison
  if (verification) payload.verification = verification
  console.log(JSON.stringify(payload, null, 2))
}

async function runCheckCli({root, matrix, values, verificationOptions, hasExternalInput}) {
  const validation = validateCompatMatrix(matrix)
  let lockComparison
  let verification
  if (values.check) {
    const result = await compareWithLock({root, matrix, values, verificationOptions, hasExternalInput})
    lockComparison = result.lockComparison
    verification = result.verification
    if (verification && !verification.ok) validation.problems.push(...verification.problems)
    if (lockComparison && !lockComparison.ok) validation.problems.push(...lockComparison.problems)
    validation.ok = validation.problems.length === 0
  }
  if (values.json) {
    if (values.check) printCheckJson(matrix, validation, lockComparison, verification)
    else console.log(JSON.stringify(matrix, null, 2))
  }
  if (!validation.ok) {
    failCli(validation.problems)
    return
  }
  if (values.check && !values.json) printCheckSummary(matrix, values, lockComparison)
}

async function runCli() {
  const {values} = parseArgs({
    options: {
      check: {type: 'boolean'},
      json: {type: 'boolean'},
      baseline: {type: 'string'},
      freeze: {type: 'string'},
      lock: {type: 'string'},
      root: {type: 'string'},
      catalog: {type: 'string'},
      package: {type: 'string'},
      'public-key': {type: 'string'},
      'recovery-public-key': {type: 'string'},
      'verify-v2': {type: 'boolean'},
      'verify-v3': {type: 'boolean'},
      'desktop-only': {type: 'boolean'},
      platform: {type: 'string'}
    }
  })
  const root = values.root ? resolve(values.root) : defaultCliRoot()
  const matrix = collectCompatMatrix(root, values.baseline ? {baselineSha: values.baseline} : {})
  const verificationOptions = buildCliVerificationOptions(values)
  const hasExternalInput = Boolean(values.catalog || values.package)
  if (values.freeze) {
    await runFreezeCli({root, matrix, values, verificationOptions, hasExternalInput})
    return
  }
  await runCheckCli({root, matrix, values, verificationOptions, hasExternalInput})
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
