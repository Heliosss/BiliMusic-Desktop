// Android Lint over the generated app and the player plugin, restricted to the
// security-relevant checks. The generated module has lint findings the project
// cannot fix in place (`android:init` rewrites it), so this wrapper does not
// inherit Gradle's abort-on-any-error: it requires a fresh report and fails only
// on the security issue set below. Everything else stays in the HTML report.
//
//   node scripts/android-lint.mjs [--no-daemon]
//
// Requires the generated project (`pnpm run android:init`) and JDK 17.
import {existsSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs'
import {homedir} from 'node:os'
import {join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const isWindows = process.platform === 'win32'
const exe = isWindows ? '.exe' : ''
const gradleDir = join(ROOT, 'src-tauri', 'gen', 'android')
const gradlew = join(gradleDir, isWindows ? 'gradlew.bat' : 'gradlew')

// Findings that must stop the run. The WebView needs JavaScript for the login
// dialog, so SetJavaScriptEnabled is reported below instead of failing.
const BLOCKING = new Set([
  'AddJavascriptInterface',
  'AppLinkUrlError',
  'BadHostnameVerifier',
  'CleartextTrafficPermitted',
  'ExportedActivity',
  'ExportedContentProvider',
  'ExportedReceiver',
  'ExportedService',
  'HardcodedDebugMode',
  'JavascriptInterface',
  'TrustAllX509TrustManager',
  'UnsafeIntentLaunch',
  'WeakCipher',
  'WebViewClientOnReceivedSslError',
  'WorldReadableFiles',
  'WorldWriteableFiles'
])
const REPORT_ONLY = new Set(['SetJavaScriptEnabled'])

function javaHome() {
  const candidates = [
    process.env.BILIMUSIC_ANDROID_JAVA_HOME,
    process.env.JAVA_HOME,
    ...(existsSync('D:/JDKs') ? readdirSync('D:/JDKs').map(name => join('D:/JDKs', name)) : []),
    ...(existsSync(join(homedir(), '.jdks')) ? readdirSync(join(homedir(), '.jdks')).map(name => join(homedir(), '.jdks', name)) : []),
    ...(existsSync(join(homedir(), 'Library/Java/JavaVirtualMachines'))
      ? readdirSync(join(homedir(), 'Library/Java/JavaVirtualMachines'))
          .sort()
          .reverse()
          .map(name => join(homedir(), 'Library/Java/JavaVirtualMachines', name, 'Contents/Home'))
      : []),
    ...(existsSync('C:/Program Files/Java') ? readdirSync('C:/Program Files/Java').map(name => join('C:/Program Files/Java', name)) : [])
  ].filter(Boolean)
  return candidates.find(path => {
    const release = join(path, 'release')
    return existsSync(join(path, 'bin', `javac${exe}`)) && existsSync(release) && /^JAVA_VERSION="17[."]/m.test(readFileSync(release, 'utf8'))
  })
}

const java = javaHome()
if (!java) {
  console.error('JDK 17 not found. Set BILIMUSIC_ANDROID_JAVA_HOME or JAVA_HOME.')
  process.exit(1)
}
if (!existsSync(gradlew)) {
  console.error(`No generated Android project at ${gradleDir}; run \`pnpm run android:init\` first.`)
  process.exit(1)
}

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || 'D:/Android/Sdk'
const env = {...process.env, JAVA_HOME: java, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk}
// Gradle reads the proxy from JVM properties, not HTTPS_PROXY; only forward a
// plain unauthenticated HTTP proxy to this child.
const proxyValue = process.env.HTTPS_PROXY || process.env.https_proxy
if (proxyValue) {
  try {
    const proxy = new URL(proxyValue)
    if (proxy.protocol === 'http:' && !proxy.username && !proxy.password && /^[\w.:[\]-]+$/.test(proxy.hostname)) {
      const port = proxy.port || '80'
      env.JAVA_TOOL_OPTIONS = [env.JAVA_TOOL_OPTIONS, `-Dhttp.proxyHost=${proxy.hostname}`, `-Dhttp.proxyPort=${port}`, `-Dhttps.proxyHost=${proxy.hostname}`, `-Dhttps.proxyPort=${port}`, '-Dhttp.nonProxyHosts=localhost|127.*|[::1]'].filter(Boolean).join(' ')
    }
  } catch {
    // An unparseable proxy is not a reason to fail lint.
  }
}

// Reports are named after the variant; delete the old ones so a compile error
// cannot leave a stale "passing" report behind.
const reports = [join(gradleDir, 'app', 'build', 'reports', 'lint-results-armDebug.xml'), join(ROOT, 'native', 'android-player', 'android', 'build', 'reports', 'lint-results-debug.xml')]
for (const report of reports) rmSync(report, {force: true})

const args = [':app:lintArmDebug', ':tauri-plugin-android-player:lintDebug', '--console=plain', ...(process.argv.includes('--no-daemon') ? ['--no-daemon'] : [])]
const started = Date.now()
const result = isWindows ? spawnSync('cmd', ['/c', gradlew, ...args], {cwd: gradleDir, env, stdio: 'inherit'}) : spawnSync(gradlew, args, {cwd: gradleDir, env, stdio: 'inherit'})
if (result.error) throw result.error

// Gradle exits non-zero for any lint error, including the generated module's
// own findings. What matters here is that the analysis ran and produced fresh
// reports; the curated check below decides whether the security policy failed.
const missing = reports.filter(report => !existsSync(report) || statSync(report).mtimeMs < started)
if (missing.length) {
  console.error('Android lint did not produce a fresh report; the build failed before analysis:')
  for (const report of missing) console.error(`  ${relative(ROOT, report)}`)
  process.exit(1)
}

const issues = []
for (const report of reports) {
  const xml = readFileSync(report, 'utf8')
  for (const match of xml.matchAll(/<issue\b([^>]*)>/g)) {
    const attributes = {}
    const parts = match[1].split('"')
    for (let index = 0; index + 1 < parts.length; index += 2) {
      attributes[parts[index].trim().replace(/=$/, '')] = parts[index + 1]
    }
    const location = xml.slice(match.index, xml.indexOf('</issue>', match.index)).match(/<location\b([^>]*)\/?>/)
    const file = location?.[1].match(/file="([^"]*)"/)?.[1]
    const line = location?.[1].match(/line="([^"]*)"/)?.[1]
    issues.push({...attributes, file, line})
  }
}

const blocking = issues.filter(item => BLOCKING.has(item.id))
const reportOnly = issues.filter(item => REPORT_ONLY.has(item.id))
const describe = item => [item.id, item.file + (item.line ? ':' + item.line : ''), item.message ?? ''].join('  ')
for (const item of reportOnly) console.log(`NOTE  ${describe(item)}`)
for (const item of blocking) console.error(`FAIL  ${describe(item)}`)
if (blocking.length) {
  console.error(`\n${blocking.length} security lint issue(s); the full report is under app/build/reports.`)
  process.exit(1)
}
console.log(`Android lint security checks passed (${issues.length} lint issue(s) in total, none blocking).`)
