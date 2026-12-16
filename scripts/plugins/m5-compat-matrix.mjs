import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs'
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
const CONTRACT_FILES = [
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
  'packages/plugin-platform/standard.d.mts'
]
const DEFAULT_LOCK_PATH = 'docs/plugin-platform/m5-compat-lock.json'
const PACKAGE_FILES = {
  '@bilimusic/plugin-platform': 'packages/plugin-platform/package.json',
  '@bilimusic/plugin-sdk': 'packages/plugin-sdk/package.json',
  '@bilimusic/plugin-ui': 'packages/plugin-ui/package.json',
  '@bilimusic/plugin-tools': 'packages/plugin-tools/package.json'
}
const EXPECTED_EXPORTS = {
  '@bilimusic/plugin-platform': ['./logic', './globals', './standard'],
  '@bilimusic/plugin-sdk': ['.', './view', './contract', './theme', './permissions', './limits'],
  '@bilimusic/plugin-ui': ['.', './preact'],
  '@bilimusic/plugin-tools': ['.', './core']
}
const TARGET_PLATFORMS = ['macos', 'windows', 'linux', 'android', 'ios', 'harmony']
// Real build/release targets declared by release-all.yml, release-publish.yml,
// android.yml, ios.yml and scripts/release_build.py. Keep one entry per triple;
// platform names alone cannot distinguish Windows x64/ARM64 or Android ABIs.
export const PLATFORM_TARGET_TRIPLES = Object.freeze({
  macos: Object.freeze(['aarch64-apple-darwin', 'x86_64-apple-darwin']),
  windows: Object.freeze(['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc']),
  linux: Object.freeze(['x86_64-unknown-linux-gnu']),
  android: Object.freeze(['aarch64-linux-android', 'armv7-linux-androideabi']),
  ios: Object.freeze(['aarch64-apple-ios']),
  harmony: Object.freeze(['aarch64-unknown-linux-ohos'])
})
export const SUPPORTED_TARGETS = Object.freeze(TARGET_PLATFORMS.flatMap(platform => PLATFORM_TARGET_TRIPLES[platform].map(triple => Object.freeze({platform, triple}))))
export const TARGET_MATRIX_NOTES = Object.freeze({
  sources: Object.freeze(['.github/workflows/release-all.yml', '.github/workflows/release-publish.yml', '.github/workflows/android.yml', '.github/workflows/ios.yml', '.github/workflows/build.yml', 'scripts/release_build.py', 'scripts/android-target.mjs']),
  discrepancies: Object.freeze([
    'scripts/tauri.mjs generates bindgen bindings for x86_64-linux-android, i686-linux-android, aarch64-apple-ios-sim and x86_64-apple-ios, but release workflows and scripts/release_build.py build only the listed supported triples.',
    'src-tauri/build.rs emits no custom cargo:rustc-cfg; desktop/mobile aliases from tauri-build are not present in rustc --print cfg, so target cfg blocks using them are reported uncovered.'
  ])
})
export const TARGET_PROFILES = Object.freeze({
  macos: Object.freeze({target_os: 'macos', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: true, mobile: false}),
  windows: Object.freeze({target_os: 'windows', target_env: 'msvc', target_family: 'windows', unix: false, windows: true, desktop: true, mobile: false}),
  linux: Object.freeze({target_os: 'linux', target_env: 'gnu', target_family: 'unix', unix: true, windows: false, desktop: true, mobile: false}),
  android: Object.freeze({target_os: 'android', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true}),
  ios: Object.freeze({target_os: 'ios', target_env: '', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true}),
  // Harmony desktop builds use the Linux target OS with the OHOS environment.
  harmony: Object.freeze({target_os: 'linux', target_env: 'ohos', target_family: 'unix', unix: true, windows: false, desktop: false, mobile: true})
})
const STANDARD_CFG_FLAGS = new Set(['unix', 'windows', 'debug_assertions'])
const STANDARD_CFG_KEYS = new Set([
  'panic',
  'target_abi',
  'target_arch',
  'target_endian',
  'target_env',
  'target_family',
  'target_feature',
  'target_has_atomic',
  'target_has_atomic_equal_alignment',
  'target_has_atomic_load_store',
  'target_has_atomic_primitive_alignment',
  'target_os',
  'target_pointer_width',
  'target_vendor'
])
const CFG_TRUE = 'true'
const CFG_FALSE = 'false'
const CFG_UNKNOWN = 'unknown'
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

function isIdentifierStart(character) {
  return (character >= 'A' && character <= 'Z') || (character >= 'a' && character <= 'z') || character === '_'
}

function isIdentifierPart(character) {
  return isIdentifierStart(character) || (character >= '0' && character <= '9')
}

function isIdentifier(text) {
  if (!text || !isIdentifierStart(text[0])) return false
  for (let index = 1; index < text.length; index++) {
    if (!isIdentifierPart(text[index])) return false
  }
  return true
}

function stripTargetQuotes(spec) {
  if ((spec.startsWith("'") && spec.endsWith("'")) || (spec.startsWith('"') && spec.endsWith('"'))) return spec.slice(1, -1)
  return spec
}

function targetFromSpec(spec) {
  const inner = stripTargetQuotes(spec)
  if (!inner) return null
  if (inner.startsWith('cfg(') && inner.endsWith(')')) return {kind: 'cfg', cfg: inner.slice(4, -1)}
  return {kind: 'triple', cfg: inner}
}

function cargoMetadataErrorDetail(error) {
  if (!error) return 'unknown cargo metadata failure'
  const stderr = error.stderr === undefined ? '' : String(error.stderr).trim()
  const message = error.message ? String(error.message).trim() : String(error)
  return (stderr || message).replace(/\s+/g, ' ').slice(0, 300)
}

function runCargoMetadata(manifestPath) {
  const output = execFileSync('cargo', ['metadata', '--offline', '--no-deps', '--format-version=1', '--manifest-path', manifestPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return JSON.parse(output)
}

// Cargo validates target cfg expressions while parsing the manifest. For the
// malformed-cfg regression, replace every cfg target table header with a valid
// placeholder in a temporary mirror so structured dependency extraction still
// works; the original cfg strings are restored and reported as parse failures.
function sanitizeCfgTargetHeaders(source) {
  const aliases = new Map()
  let changed = false
  let index = 0
  const lines = source.split('\n').map(rawLine => {
    const carriage = rawLine.endsWith('\r') ? '\r' : ''
    const line = carriage ? rawLine.slice(0, -1) : rawLine
    const content = line.trimStart()
    const indent = line.slice(0, line.length - content.length)
    if (!content.startsWith('[target.')) return rawLine
    const closing = content.indexOf(']')
    if (closing < 0) return rawLine
    const tail = content.slice(closing)
    const afterHeader = tail.slice(1).trimStart()
    if (afterHeader && !afterHeader.startsWith('#')) return rawLine
    const suffixes = ['.dependencies', '.dev-dependencies', '.build-dependencies']
    let specPart = content.slice('[target.'.length, closing).trimEnd()
    let suffix = ''
    for (const candidate of suffixes) {
      if (specPart.endsWith(candidate)) {
        suffix = candidate
        specPart = specPart.slice(0, -candidate.length)
        break
      }
    }
    const trimmedSpec = specPart.trim()
    if (!stripTargetQuotes(trimmedSpec).startsWith('cfg(')) return rawLine
    const placeholderTarget = `cfg(__m5_sanitized_${index})`
    index++
    aliases.set(placeholderTarget, targetFromSpec(trimmedSpec))
    changed = true
    return `${indent}[target.'${placeholderTarget}'${suffix}${tail}${carriage}`
  })
  return {source: lines.join('\n'), aliases, changed}
}

function loadCargoMetadata(manifestPath) {
  try {
    return {metadata: runCargoMetadata(manifestPath), rootManifestPath: manifestPath, targetAliases: null}
  } catch (error) {
    const detail = cargoMetadataErrorDetail(error)
    const failureText = `${error?.stderr ?? ''}\n${error?.message ?? ''}`
    if (!/cfg expression/i.test(failureText)) throw new Error(`cargo metadata --offline --no-deps failed for ${manifestPath}: ${detail}`)
    let source
    try {
      source = readFileSync(manifestPath, 'utf8')
    } catch {
      throw new Error(`cargo metadata --offline --no-deps failed for ${manifestPath}: ${detail}`)
    }
    const sanitized = sanitizeCfgTargetHeaders(source)
    if (!sanitized.changed) throw new Error(`cargo metadata --offline --no-deps failed for ${manifestPath}: ${detail}`)
    const temporaryRoot = mkdtempSync(join(tmpdir(), 'm5-cargo-metadata-'))
    try {
      const mirrorManifestDir = join(temporaryRoot, 'src-tauri')
      const mirrorManifestPath = join(mirrorManifestDir, 'Cargo.toml')
      mkdirSync(join(mirrorManifestDir, 'src'), {recursive: true})
      writeFileSync(mirrorManifestPath, sanitized.source)
      writeFileSync(join(mirrorManifestDir, 'src/lib.rs'), '')
      writeFileSync(join(mirrorManifestDir, 'src/main.rs'), '')
      writeFileSync(join(mirrorManifestDir, 'build.rs'), '')
      const projectRoot = dirname(dirname(manifestPath))
      const nativeDependencies = join(projectRoot, 'native')
      if (existsSync(nativeDependencies)) cpSync(nativeDependencies, join(temporaryRoot, 'native'), {recursive: true})
      const metadata = runCargoMetadata(mirrorManifestPath)
      return {metadata, rootManifestPath: mirrorManifestPath, targetAliases: sanitized.aliases}
    } catch {
      throw new Error(`cargo metadata --offline --no-deps failed for ${manifestPath}: ${detail}`)
    } finally {
      rmSync(temporaryRoot, {recursive: true, force: true})
    }
  }
}

function resolveCargoMetadata(manifestPath, options = {}) {
  if (options.cargoMetadata === undefined) return loadCargoMetadata(manifestPath)
  const result = typeof options.cargoMetadata === 'function' ? options.cargoMetadata(manifestPath) : options.cargoMetadata
  const metadata = typeof result === 'string' ? JSON.parse(result) : result
  return {metadata, rootManifestPath: manifestPath, targetAliases: null}
}

function canonicalPath(path) {
  const resolved = resolve(path)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function findCargoRootPackage(metadata, manifestPath) {
  if (!metadata || !Array.isArray(metadata.packages)) throw new Error('cargo metadata output is missing packages')
  const expected = canonicalPath(manifestPath)
  const rootPackage = metadata.packages.find(pkg => typeof pkg?.manifest_path === 'string' && canonicalPath(pkg.manifest_path) === expected)
  if (!rootPackage) throw new Error(`cargo metadata did not return root package for ${manifestPath}`)
  return rootPackage
}

function cargoDependencyTarget(dep, targetAliases) {
  if (dep.target === null || dep.target === undefined) return null
  if (typeof dep.target !== 'string') throw new Error('cargo metadata dependency target must be a string')
  if (targetAliases?.has(dep.target)) {
    const aliased = targetAliases.get(dep.target)
    if (!aliased) throw new Error(`cargo metadata dependency target alias is invalid: ${dep.target}`)
    return aliased
  }
  const target = targetFromSpec(dep.target)
  if (!target) throw new Error(`cargo metadata dependency target is invalid: ${JSON.stringify(dep.target)}`)
  return target
}

function collectCargoPlatformDependencies(manifestPath, options = {}) {
  const {metadata, rootManifestPath, targetAliases} = resolveCargoMetadata(manifestPath, options)
  const rootPackage = findCargoRootPackage(metadata, rootManifestPath)
  if (typeof rootPackage.version !== 'string') throw new Error('cargo metadata root package version is missing')
  if (!Array.isArray(rootPackage.dependencies)) throw new Error('cargo metadata root package dependencies are missing')
  const global = new Set()
  const blocks = new Map()
  for (const dep of rootPackage.dependencies) {
    if (dep.kind !== null) continue
    if (typeof dep.name !== 'string' || !dep.name) throw new Error('cargo metadata dependency is missing its package name')
    const target = cargoDependencyTarget(dep, targetAliases)
    if (!target) {
      global.add(dep.name)
      continue
    }
    const key = `${target.kind}:${target.cfg}`
    if (!blocks.has(key)) blocks.set(key, {...target, dependencies: new Set()})
    blocks.get(key).dependencies.add(dep.name)
  }
  return {
    packageVersion: rootPackage.version,
    globalDependencies: [...global].sort(compareText),
    targetBlocks: [...blocks.values()].map(block => ({kind: block.kind, cfg: block.cfg, dependencies: [...block.dependencies].sort(compareText)})).sort((left, right) => compareText(left.cfg, right.cfg) || compareText(left.kind, right.kind))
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

function evaluateLegacyCfgNode(node, profile) {
  switch (node.type) {
    case 'kv':
      return Object.hasOwn(profile, node.key) ? profile[node.key] === node.value : false
    case 'ident':
      return Boolean(profile[node.name])
    case 'not':
      return !evaluateLegacyCfgNode(node.items[0], profile)
    case 'all':
      return node.items.every(item => evaluateLegacyCfgNode(item, profile))
    case 'any':
      return node.items.some(item => evaluateLegacyCfgNode(item, profile))
    default:
      throw new Error(`Unsupported cfg node: ${node.type}`)
  }
}

// Kept for callers of the original profile helper. Production dependency
// isolation uses evaluateCfgNodeResult against real rustc cfg facts below.
export function evaluateCfgExpression(source, platform) {
  const profile = TARGET_PROFILES[platform]
  if (!profile) throw new Error(`Unknown target platform: ${platform}`)
  return evaluateLegacyCfgNode(parseCfgExpression(source), profile)
}

function decodeCfgFactString(value) {
  try {
    return JSON.parse(`"${value}"`)
  } catch {
    return value
  }
}

function parseRustcCfgFactLine(line) {
  const equals = line.indexOf('=')
  if (equals < 0) {
    if (!isIdentifier(line)) throw new Error(`unrecognized rustc cfg fact: ${line}`)
    return {key: line}
  }
  const key = line.slice(0, equals).trim()
  if (!isIdentifier(key)) throw new Error(`unrecognized rustc cfg fact: ${line}`)
  const raw = line.slice(equals + 1).trim()
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) throw new Error(`unrecognized rustc cfg fact: ${line}`)
  const inner = raw.slice(1, -1)
  for (let index = 0; index < inner.length; index++) {
    if (inner[index] === '\\') index++
    else if (inner[index] === '"') throw new Error(`unrecognized rustc cfg fact: ${line}`)
  }
  return {key, value: decodeCfgFactString(inner)}
}

export function parseRustcCfgOutput(output) {
  const flags = new Set()
  const values = new Map()
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const fact = parseRustcCfgFactLine(line)
    if (fact.value === undefined) {
      flags.add(fact.key)
      continue
    }
    if (!values.has(fact.key)) values.set(fact.key, new Set())
    values.get(fact.key).add(fact.value)
  }
  if (flags.size === 0 && values.size === 0) throw new Error('rustc cfg facts are empty')
  return {
    flags: [...flags].sort(compareText),
    values: sortRecord(Object.fromEntries([...values.entries()].map(([key, set]) => [key, [...set].sort(compareText)])))
  }
}

function canonicalFacts(facts) {
  if (!facts || typeof facts !== 'object') throw new Error('cfg facts must be an object')
  const flags = Array.isArray(facts.flags) ? facts.flags.map(String).sort(compareText) : []
  const valuesSource = facts.values && typeof facts.values === 'object' && !Array.isArray(facts.values) ? facts.values : {}
  const values = {}
  for (const key of Object.keys(valuesSource).sort(compareText)) {
    const entry = valuesSource[key]
    const list = Array.isArray(entry) ? entry : [entry]
    values[key] = [...new Set(list.map(String))].sort(compareText)
  }
  if (flags.length === 0 && Object.keys(values).length === 0) throw new Error('cfg facts are empty')
  return {flags, values}
}

function factSetsFromCanonical(facts) {
  return {
    flags: new Set(facts.flags),
    values: new Map(Object.entries(facts.values).map(([key, list]) => [key, new Set(list)]))
  }
}

function cfgErrorDetail(error) {
  if (!error) return 'unknown rustc failure'
  const stderr = error.stderr === undefined ? '' : String(error.stderr).trim()
  const message = error.message ? String(error.message).trim() : String(error)
  const detail = stderr || message
  return detail.replace(/\s+/g, ' ').slice(0, 300)
}

function normalizeInjectedTargetFacts(value, triple) {
  if (value === undefined || value === null) return {available: false, error: `target cfg facts unavailable for ${triple}`}
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    try {
      return {available: true, facts: parseRustcCfgOutput(String(value))}
    } catch (error) {
      return {available: false, error: cfgErrorDetail(error)}
    }
  }
  if (typeof value !== 'object') return {available: false, error: `invalid target cfg facts for ${triple}`}
  if (value.available === false) return {available: false, error: String(value.error ?? `target cfg facts unavailable for ${triple}`)}
  if (Array.isArray(value.raw)) {
    try {
      return {available: true, facts: parseRustcCfgOutput(value.raw.join('\n'))}
    } catch (error) {
      return {available: false, error: cfgErrorDetail(error)}
    }
  }
  if (typeof value.output === 'string') {
    try {
      return {available: true, facts: parseRustcCfgOutput(value.output)}
    } catch (error) {
      return {available: false, error: cfgErrorDetail(error)}
    }
  }
  if (value.facts && typeof value.facts === 'object') return normalizeInjectedTargetFacts(value.facts, triple)
  try {
    return {available: true, facts: canonicalFacts(value)}
  } catch (error) {
    return {available: false, error: cfgErrorDetail(error)}
  }
}

export function loadRustcCfgFacts(triple, runner) {
  try {
    const output = typeof runner === 'function' ? runner(triple) : execFileSync('rustc', ['--print', 'cfg', '--target', triple], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})
    return normalizeInjectedTargetFacts(output, triple)
  } catch (error) {
    return {available: false, error: `rustc --print cfg --target ${triple} failed: ${cfgErrorDetail(error)}`}
  }
}

function cfgResult(value, reasons = []) {
  return {value, reasons}
}

function negateCfgValue(value) {
  if (value === CFG_TRUE) return CFG_FALSE
  if (value === CFG_FALSE) return CFG_TRUE
  return CFG_UNKNOWN
}

function evaluateCfgKeyValue(node, facts) {
  if (STANDARD_CFG_KEYS.has(node.key)) {
    const values = facts.values.get(node.key)
    return cfgResult(values?.has(node.value) ? CFG_TRUE : CFG_FALSE)
  }
  if (STANDARD_CFG_FLAGS.has(node.key)) return cfgResult(CFG_FALSE)
  return cfgResult(CFG_UNKNOWN, [`unknown cfg key ${node.key} = ${JSON.stringify(node.value)}`])
}

function evaluateCfgIdentifier(node, facts) {
  if (facts.flags.has(node.name)) return cfgResult(CFG_TRUE)
  if (STANDARD_CFG_FLAGS.has(node.name) || STANDARD_CFG_KEYS.has(node.name)) return cfgResult(CFG_FALSE)
  return cfgResult(CFG_UNKNOWN, [`unknown cfg predicate ${node.name}`])
}

function evaluateCfgNegation(node, facts) {
  const inner = evaluateCfgNodeResult(node.items[0], facts)
  return cfgResult(negateCfgValue(inner.value), inner.value === CFG_UNKNOWN ? inner.reasons : [])
}

function evaluateCfgListResults(operator, results) {
  const decisive = operator === 'all' ? CFG_FALSE : CFG_TRUE
  if (results.some(result => result.value === decisive)) return cfgResult(decisive)
  const unknown = results.filter(result => result.value === CFG_UNKNOWN)
  if (unknown.length > 0)
    return cfgResult(
      CFG_UNKNOWN,
      unknown.flatMap(result => result.reasons)
    )
  return cfgResult(operator === 'all' ? CFG_TRUE : CFG_FALSE)
}

function evaluateCfgNodeResult(node, facts) {
  switch (node.type) {
    case 'kv':
      return evaluateCfgKeyValue(node, facts)
    case 'ident':
      return evaluateCfgIdentifier(node, facts)
    case 'not':
      return evaluateCfgNegation(node, facts)
    case 'all':
    case 'any':
      return evaluateCfgListResults(
        node.type,
        node.items.map(item => evaluateCfgNodeResult(item, facts))
      )
    default:
      throw new Error(`Unsupported cfg node: ${node.type}`)
  }
}

export function evaluateCfgWithFacts(source, facts) {
  const canonical = typeof facts === 'string' ? parseRustcCfgOutput(facts) : canonicalFacts(facts)
  return evaluateCfgNodeResult(parseCfgExpression(source), factSetsFromCanonical(canonical)).value
}

function blockLabel(block) {
  if (block.kind === 'triple') return `target ${block.cfg}`
  return `cfg(${block.cfg})`
}

function matchingRule(crate) {
  return PLATFORM_DEPENDENCY_RULES.find(rule => (rule.crates ? rule.crates.includes(crate) : rule.pattern.test(crate)))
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

function uncoveredMessage(item) {
  return `uncovered target ${item.target} (${item.platform}) condition ${item.condition} dependencies [${item.dependencies.join(', ')}]: ${item.reason}`
}

function injectTargetFacts(injected, triple, platform) {
  if (typeof injected === 'function') {
    try {
      return normalizeInjectedTargetFacts(injected(triple, platform), triple)
    } catch (error) {
      return {available: false, error: `target cfg facts failed for ${triple}: ${cfgErrorDetail(error)}`}
    }
  }
  if (injected instanceof Map) return normalizeInjectedTargetFacts(injected.get(triple), triple)
  if (typeof injected === 'object') return normalizeInjectedTargetFacts(Object.hasOwn(injected, triple) ? injected[triple] : undefined, triple)
  return {available: false, error: `invalid target cfg facts source for ${triple}`}
}

function createTargetState(target, resolved) {
  return {
    triple: target.triple,
    platform: target.platform,
    available: resolved.available,
    error: resolved.available ? undefined : resolved.error,
    facts: resolved.available ? resolved.facts : null,
    factSets: resolved.available ? factSetsFromCanonical(resolved.facts) : null
  }
}

function resolveTargetStates(options = {}) {
  const injected = options.targetFacts
  const states = new Map()
  for (const target of SUPPORTED_TARGETS) {
    const resolved = injected ? injectTargetFacts(injected, target.triple, target.platform) : loadRustcCfgFacts(target.triple)
    states.set(target.triple, createTargetState(target, resolved))
  }
  return states
}

function evaluateBlockOnTarget(block, ast, state) {
  if (!state.available) return cfgResult(CFG_UNKNOWN, [`target cfg unavailable for ${state.triple}: ${state.error}`])
  if (block.kind === 'triple') return cfgResult(block.cfg === state.triple ? CFG_TRUE : CFG_FALSE)
  return evaluateCfgNodeResult(ast, state.factSets)
}

function extractStoredTargetFacts(platformDependencies) {
  const stored = platformDependencies?.tripleEvaluations
  if (!isPlainObject(stored)) return undefined
  const facts = {}
  for (const {triple} of SUPPORTED_TARGETS) {
    const entry = stored[triple]
    if (!isPlainObject(entry)) {
      facts[triple] = {available: false, error: 'stored target cfg facts are missing'}
      continue
    }
    if (entry.available === false) {
      facts[triple] = {available: false, error: String(entry.error ?? 'stored target cfg facts are unavailable')}
      continue
    }
    if (!entry.facts || typeof entry.facts !== 'object') {
      facts[triple] = {available: false, error: 'stored target cfg facts are incomplete'}
      continue
    }
    facts[triple] = {available: true, facts: entry.facts}
  }
  return facts
}

function parseCfgBlocks(targetBlocks) {
  return targetBlocks.map(block => {
    if (block.kind !== 'cfg') return {block, ast: null, error: null}
    try {
      return {block, ast: parseCfgExpression(block.cfg), error: null}
    } catch (error) {
      return {block, ast: null, error}
    }
  })
}

function blockDependencies(block) {
  return Array.isArray(block.dependencies) ? block.dependencies : []
}

function recordBlockEvaluation(blockEvaluationByKey, block, triple, result) {
  const key = `${block.kind}:${block.cfg}`
  if (!blockEvaluationByKey.has(key)) blockEvaluationByKey.set(key, new Map())
  blockEvaluationByKey.get(key).set(triple, result)
}

function unknownCfgReason(result) {
  return [...new Set(result.reasons)].join('; ') || 'cfg condition could not be evaluated'
}

function evaluateBlockForTriple(blockParse, state, active, blockResults, blockEvaluationByKey, uncovered) {
  const {block, ast, error} = blockParse
  const {triple, platform} = state
  const label = blockLabel(block)
  const dependencies = blockDependencies(block)
  let result
  if (error) {
    const reason = `cannot parse ${label}: ${error.message}`
    result = cfgResult(CFG_UNKNOWN, [reason])
    uncovered.push({target: triple, platform, condition: label, dependencies: [...dependencies], reason})
  } else {
    result = evaluateBlockOnTarget(block, ast, state)
    if (result.value === CFG_TRUE) dependencies.forEach(crate => active.add(crate))
    else if (result.value === CFG_UNKNOWN) {
      uncovered.push({target: triple, platform, condition: label, dependencies: [...dependencies], reason: unknownCfgReason(result)})
    }
  }
  blockResults[label] = {value: result.value, reasons: [...new Set(result.reasons)]}
  recordBlockEvaluation(blockEvaluationByKey, block, triple, result)
}

function evaluateTripleDependencies(state, globalDependencies, blockParses, blockEvaluationByKey, uncovered) {
  const active = new Set(globalDependencies)
  const blockResults = {}
  for (const blockParse of blockParses) {
    evaluateBlockForTriple(blockParse, state, active, blockResults, blockEvaluationByKey, uncovered)
  }
  const effectiveDependencies = state.available ? [...active].sort(compareText) : null
  return {
    evaluation: {
      triple: state.triple,
      platform: state.platform,
      available: state.available,
      ...(state.available ? {} : {error: state.error}),
      facts: state.facts,
      effectiveDependencies,
      blocks: blockResults
    },
    effectiveDependencies
  }
}

function outOfScopeTargets(rule, evaluations) {
  return SUPPORTED_TARGETS.filter(({platform, triple}) => !rule.platforms.includes(platform) && evaluations.get(triple)?.value === CFG_TRUE)
}

function collectBlockViolations(blockParses, blockEvaluationByKey, violations) {
  for (const {block, error} of blockParses) {
    const label = blockLabel(block)
    const dependencies = blockDependencies(block)
    if (error) {
      violations.push(...blockParseErrors(block, dependencies, error))
      continue
    }
    const evaluations = blockEvaluationByKey.get(`${block.kind}:${block.cfg}`)
    for (const crate of dependencies) {
      const rule = matchingRule(crate)
      if (!rule) continue
      const outOfScope = outOfScopeTargets(rule, evaluations)
      if (outOfScope.length === 0) continue
      const outOfScopeText = outOfScope.map(entry => `${entry.platform} (${entry.triple})`).join(', ')
      violations.push(`${crate} in ${label} leaks to ${outOfScopeText}; allowed ${rule.platforms.join('/')}`)
    }
  }
}

function effectivePlatformDependencies(globalDependencies, triples, effectiveByTriple) {
  const dependencies = new Set(globalDependencies)
  for (const triple of triples) {
    for (const crate of effectiveByTriple[triple] ?? []) dependencies.add(crate)
  }
  return [...dependencies].sort(compareText)
}

function buildPlatformSummaries(globalDependencies, tripleEvaluations, effectiveByTriple) {
  const effectiveDependenciesByTarget = {}
  const platformEvaluations = {}
  for (const platform of TARGET_PLATFORMS) {
    const triples = PLATFORM_TARGET_TRIPLES[platform]
    effectiveDependenciesByTarget[platform] = effectivePlatformDependencies(globalDependencies, triples, effectiveByTriple)
    platformEvaluations[platform] = {
      triples: [...triples],
      available: triples.every(triple => tripleEvaluations[triple]?.available === true),
      effectiveDependencies: [...effectiveDependenciesByTarget[platform]]
    }
  }
  return {effectiveDependenciesByTarget, platformEvaluations}
}

function collectUnavailableTargetUncovered(targetBlocks, targetStates, uncovered) {
  if (targetBlocks.length > 0) return
  for (const {triple, platform} of SUPPORTED_TARGETS) {
    const state = targetStates.get(triple)
    if (state.available) continue
    uncovered.push({target: triple, platform, condition: 'target cfg facts', dependencies: [], reason: `target cfg unavailable for ${triple}: ${state.error}`})
  }
}

function collectRejectedByRule(globalDependencies, targetBlocks, effectiveDependenciesByTarget) {
  const rejectedByRule = {}
  const crates = new Set([...globalDependencies, ...targetBlocks.flatMap(block => blockDependencies(block))])
  for (const crate of crates) {
    const rule = matchingRule(crate)
    if (!rule) continue
    const leaked = TARGET_PLATFORMS.filter(platform => !rule.platforms.includes(platform) && effectiveDependenciesByTarget[platform].includes(crate))
    if (leaked.length > 0) rejectedByRule[crate] = leaked
  }
  return sortRecord(rejectedByRule)
}

function evaluatePlatformDependencyIsolation(globalDependencies, targetBlocks, options = {}) {
  const targetStates = resolveTargetStates(options)
  const blockParses = parseCfgBlocks(targetBlocks)
  const tripleEvaluations = {}
  const effectiveDependenciesByTriple = {}
  const uncovered = []
  const violations = globalDependencyViolations(globalDependencies)
  const blockEvaluationByKey = new Map()

  for (const {triple} of SUPPORTED_TARGETS) {
    const result = evaluateTripleDependencies(targetStates.get(triple), globalDependencies, blockParses, blockEvaluationByKey, uncovered)
    tripleEvaluations[triple] = result.evaluation
    effectiveDependenciesByTriple[triple] = result.effectiveDependencies
  }
  collectBlockViolations(blockParses, blockEvaluationByKey, violations)
  const {effectiveDependenciesByTarget, platformEvaluations} = buildPlatformSummaries(globalDependencies, tripleEvaluations, effectiveDependenciesByTriple)
  collectUnavailableTargetUncovered(targetBlocks, targetStates, uncovered)

  return {
    globalDependencies,
    targetBlocks,
    targetMatrix: {
      supported: SUPPORTED_TARGETS.map(({platform, triple}) => ({platform, triple})),
      sources: [...TARGET_MATRIX_NOTES.sources],
      discrepancies: [...TARGET_MATRIX_NOTES.discrepancies]
    },
    platformEvaluations,
    tripleEvaluations,
    effectiveDependenciesByTarget,
    effectiveDependenciesByTriple,
    rejectedByRule: collectRejectedByRule(globalDependencies, targetBlocks, effectiveDependenciesByTarget),
    uncovered,
    violations,
    isolated: violations.length === 0 && uncovered.length === 0
  }
}

function collectPlatformDependencies(rootDir, packageVersion, options = {}) {
  const parsed = collectCargoPlatformDependencies(join(rootDir, 'src-tauri/Cargo.toml'), options)
  const isolation = evaluatePlatformDependencyIsolation(parsed.globalDependencies, parsed.targetBlocks, options)
  return {
    cargoPackageVersion: parsed.packageVersion,
    matchesPackageJson: parsed.packageVersion === packageVersion,
    ...isolation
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

function upstreamComponent(rootDir, path, pr, integration) {
  return {
    path,
    status: existsSync(join(rootDir, path)) ? 'present' : 'missing',
    marker: `pr_${pr.slice(1)}`,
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
  const platformDependencies = collectPlatformDependencies(root, hostManifest.version, options)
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
      pluginPlatformCodec: upstreamComponent(root, 'crates/plugin-platform-codec', '#220', 'Rust 共享编解码 crate；独立校验，共享样本锁定行为'),
      pluginPlatform: upstreamComponent(root, 'packages/plugin-platform', '#220', '环境类型包；宿主嵌入生成脚本，类型按入口引入'),
      runtimeFix: {
        issue: '#207',
        status: 'present',
        marker: 'pr_222',
        pr: '#222',
        owner: UPSTREAM_OWNER,
        integration: 'P0 blob/timeout 修复；1 MiB Blob 分块校验与 worker 错误归因'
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
    if (entry.status !== 'present') problems.push(`upstream.${key}.status is unsupported`)
    if (entry.pr !== pr) problems.push(`upstream.${key}.pr must reference ${pr}`)
    const marker = `pr_${pr.slice(1)}`
    if (entry.marker !== marker) problems.push(`upstream.${key}.marker must be ${marker}`)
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
  const storedFacts = extractStoredTargetFacts(isolation)
  if (!storedFacts) {
    problems.push('platformDependencies.tripleEvaluations must include every supported target triple')
    return
  }
  const expected = evaluatePlatformDependencyIsolation(isolation.globalDependencies, isolation.targetBlocks, {targetFacts: storedFacts})
  if (expected.violations.length > 0) problems.push(...expected.violations)
  if (expected.uncovered.length > 0) problems.push(...expected.uncovered.map(uncoveredMessage))
  if (!isolation.isolated || isolation.violations?.length) problems.push('platform dependency isolation check must be clean')
  if (isolation.isolated !== expected.isolated) problems.push('platformDependencies.isolated must match target cfg evaluation')
  if (!Array.isArray(isolation.uncovered)) {
    problems.push('platformDependencies.uncovered is required')
  } else if (!isDeepStrictEqual(isolation.uncovered, expected.uncovered)) {
    problems.push('platformDependencies.uncovered must match target cfg evaluation')
  }
  if (!isPlainObject(isolation.effectiveDependenciesByTarget)) {
    problems.push('platformDependencies.effectiveDependenciesByTarget is required')
  } else if (!isDeepStrictEqual(sortRecord(isolation.effectiveDependenciesByTarget), sortRecord(expected.effectiveDependenciesByTarget))) {
    problems.push('platformDependencies.effectiveDependenciesByTarget must match evaluated target dependencies')
  }
  if (!isPlainObject(isolation.effectiveDependenciesByTriple)) {
    problems.push('platformDependencies.effectiveDependenciesByTriple is required')
  } else if (!isDeepStrictEqual(sortRecord(isolation.effectiveDependenciesByTriple), sortRecord(expected.effectiveDependenciesByTriple))) {
    problems.push('platformDependencies.effectiveDependenciesByTriple must match evaluated target dependencies')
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
      `${Object.keys(matrix.platformDependencies.effectiveDependenciesByTriple).length} target triples, ` +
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
