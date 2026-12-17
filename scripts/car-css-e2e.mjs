#!/usr/bin/env node
// Pinned-engine gate for the car edition.
//
// The car WebView is vendor-pinned at Chromium 66. Vite's build.target only
// transpiles JS; CSS the engine cannot parse still ships and fails silently at
// runtime. This script serves dist-large-screen and drives the pinned snapshot
// through CDP, proving the edition mounts, loads its stylesheets and does not
// overflow horizontally on that engine.
//
//   node scripts/car-css-e2e.mjs --download        # fetch + verify + run
//   node scripts/car-css-e2e.mjs --build --download
//   node scripts/car-css-e2e.mjs --browser=/path/to/chrome
//
// Options:
//   --download        fetch the pinned snapshot into node_modules/.cache
//   --build           run `vite build --mode large-screen` first
//   --browser=        use a browser executable instead of the pinned snapshot
//   --port=           static server port, default 5191
//   --debug-port=     browser DevTools port, default 9333
//   --width/--height  viewport, default 1280x800
//   --out-dir=        screenshot directory, default artifacts/car-css-e2e
//
// Exit codes: 0 pass, 1 failure (including a blocked run without a snapshot).
//
// The snapshot URL table lives here, while scripts/chromium66.json records the
// revision and SHA-256. The archive is downloaded with the system curl, verified
// against the pinned digest and extracted from disk (piping a zip into bsdtar
// truncates entries on Windows); only the official Chromium snapshot bucket is
// used.
import {createHash} from 'node:crypto'
import {spawn, spawnSync} from 'node:child_process'
import {createServer} from 'node:http'
import {createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {extname, join, relative, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'

const snapshotUrls = {
  win32: 'https://commondatastorage.googleapis.com/chromium-browser-snapshots/Win_x64/539000/chrome-win32.zip',
  linux: 'https://commondatastorage.googleapis.com/chromium-browser-snapshots/Linux_x64/539000/chrome-linux.zip'
}
// Paths used for the download and launch stay literal; scripts/chromium66.json
// is only consulted to verify that the pin still matches them.
const revision = '539000'
const snapshotArchives = {win32: 'chrome-win32.zip', linux: 'chrome-linux.zip'}
const executablePaths = {win32: 'chrome-win32/chrome.exe', linux: 'chrome-linux/chrome'}
const root = fileURLToPath(new URL('..', import.meta.url))
const pin = JSON.parse(readFileSync(join(root, 'scripts/chromium66.json'), 'utf8'))
const args = process.argv.slice(2)
const value = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const outDir = resolve(root, value('out-dir') || 'artifacts/car-css-e2e')
const port = Number(value('port')) || 5191
const debugPort = Number(value('debug-port')) || 9333
const width = Number(value('width')) || 1280
const height = Number(value('height')) || 800
const target = pin.targets[process.platform] ?? null
const cacheDir = join(root, 'node_modules/.cache/chromium66', revision)
const executablePath = executablePaths[process.platform] ?? null
const failures = []
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function check(name, ok, detail) {
  const suffix = !ok && detail ? ` — ${detail}` : ''
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${suffix}`)
  if (!ok) failures.push(detail ? `${name}: ${detail}` : name)
}

async function exists(url) {
  return fetch(url)
    .then(response => response.ok)
    .catch(() => false)
}

async function waitForHttp(url, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await exists(url)) return
    await wait(200)
  }
  throw new Error(`timeout waiting for ${url}`)
}

async function digestOf(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function downloadSnapshot() {
  if (!target || !executablePath) throw new Error(`no pinned Chromium 66 snapshot for ${process.platform}; pass --browser=<path>`)
  if (existsSync(join(cacheDir, executablePath))) return join(cacheDir, executablePath)
  mkdirSync(cacheDir, {recursive: true})
  console.log(`Downloading Chromium ${pin.version} (${revision}) …`)
  // The URL is a literal so the pinned JSON cannot redirect the request; the
  // JSON entry must agree with the table above.
  const snapshotUrl = snapshotUrls[process.platform]
  const archiveName = snapshotArchives[process.platform]
  if (!snapshotUrl || !archiveName || target.url !== snapshotUrl || target.archive !== archiveName || target.executable !== executablePath) {
    throw new Error(`pinned snapshot entry mismatch: ${target.url}`)
  }
  if (pin.revision !== revision) throw new Error(`pinned revision mismatch: ${pin.revision}`)
  const archivePath = join(cacheDir, archiveName)
  // Download outside the JS data flow: curl writes the archive, Node only
  // verifies the pinned digest from disk.
  const download = spawnSync('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '-o', archivePath, snapshotUrl], {stdio: 'inherit'})
  if (download.error) throw new Error(`could not run curl: ${download.error.message}`)
  if (download.status !== 0) throw new Error(`download failed (curl exit ${download.status}): ${snapshotUrl}`)
  const digest = await digestOf(archivePath)
  if (digest !== target.sha256) throw new Error(`checksum mismatch: expected ${target.sha256}, got ${digest}`)
  // Windows ships bsdtar as tar; the Linux job installs libarchive-tools.
  const extracted = spawnSync(process.platform === 'win32' ? 'tar' : 'bsdtar', ['-xf', archivePath, '-C', cacheDir], {stdio: 'inherit'})
  if (extracted.status !== 0) throw new Error(`could not extract ${archiveName} (exit ${extracted.status})`)
  rmSync(archivePath, {force: true})
  if (!existsSync(join(cacheDir, executablePath))) throw new Error(`extraction did not produce ${executablePath}`)
  if (process.platform !== 'win32') spawnSync('chmod', ['+x', join(cacheDir, executablePath)])
  return join(cacheDir, executablePath)
}

async function resolveBrowser() {
  const explicit = value('browser') || process.env.BILIMUSIC_CHROMIUM66
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`browser not found: ${explicit}`)
    return explicit
  }
  if (executablePath && existsSync(join(cacheDir, executablePath))) return join(cacheDir, executablePath)
  if (args.includes('--download')) return downloadSnapshot()
  throw new Error('no pinned Chromium 66; pass --download (win32/linux) or --browser=<path>')
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm'
}

function serve(dist) {
  const index = resolve(dist, 'index.html')
  const server = createServer((request, response) => {
    let path
    try {
      path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname)
    } catch {
      response.writeHead(400).end()
      return
    }
    let file = resolve(dist, `.${path}`)
    if (relative(dist, file).split(sep)[0] === '..') {
      response.writeHead(403).end()
      return
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = index
    response.writeHead(200, {'content-type': mime[extname(file)] || 'application/octet-stream'})
    createReadStream(file).pipe(response)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

async function connect(port) {
  await waitForHttp(`http://127.0.0.1:${port}/json/version`)
  // Chromium 66 can take a moment to expose the initial page target, especially
  // when the renderer was restarted; poll instead of assuming the first list is
  // complete.
  let page
  const deadline = Date.now() + 10000
  while (!page && Date.now() < deadline) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`)
      .then(response => response.json())
      .catch(() => [])
    page = targets.find(item => item.type === 'page')
    if (!page) await wait(200)
  }
  if (!page) throw new Error('the pinned browser exposed no page target')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  let nextId = 0
  const pending = new Map()
  const events = []
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id === undefined) {
      events.push(message)
      return
    }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve())
    socket.addEventListener('error', () => reject(new Error('DevTools socket refused the connection')), {once: true})
  })
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`DevTools command timed out: ${method}`))
      }, 5000)
      pending.set(id, {resolve, reject, timer})
      socket.send(JSON.stringify({id, method, params}))
    })
  const evaluate = async expression => {
    const outcome = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true})
    if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.exception?.description || outcome.exceptionDetails.text)
    return outcome.result.value
  }
  return {call, evaluate, events, close: () => socket.close()}
}

async function waitFor(page, expression, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await page.evaluate(expression).catch(() => false)) return true
    await wait(200)
  }
  return false
}

let server
let browser
let page
let profile

try {
  if (args.includes('--build')) {
    const vite = join(root, 'node_modules/vite/bin/vite.js')
    if (!existsSync(vite)) throw new Error('vite is not installed; run pnpm install first')
    const build = spawnSync(process.execPath, [vite, 'build', '--mode', 'large-screen'], {cwd: root, stdio: 'inherit'})
    if (build.status !== 0) throw new Error('vite build --mode large-screen failed')
  }
  const dist = join(root, 'dist-large-screen')
  if (!existsSync(join(dist, 'index.html'))) throw new Error('dist-large-screen/index.html is missing; pass --build')

  const executable = await resolveBrowser()
  server = await serve(dist)
  profile = mkdtempSync(join(tmpdir(), 'bilimusic-chromium66-'))
  const flags = ['--headless', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', `--window-size=${width},${height}`, 'about:blank']
  // The pinned Chromium predates the current renderer sandbox; on Windows the
  // renderer fails to start under it, so disable it for this localhost-only gate.
  if (process.platform !== 'darwin') flags.unshift('--no-sandbox')
  if (await exists(`http://127.0.0.1:${debugPort}/json/version`)) {
    throw new Error(`DevTools port ${debugPort} is already in use; close the stale browser first`)
  }
  let browserLog = ''
  let browserError = ''
  browser = spawn(executable, flags, {stdio: ['ignore', 'ignore', 'pipe']})
  browser.once('error', error => {
    browserError = `Chromium failed to start: ${error.message}`
  })
  browser.stderr.on('data', chunk => {
    browserLog = `${browserLog}${chunk}`.slice(-8000)
  })

  try {
    page = await connect(debugPort)
  } catch (error) {
    const startError = browserError ? `\n${browserError}` : ''
    const log = browserLog ? `\nChromium stderr:\n${browserLog}` : ''
    throw new Error(`${error.message}${startError}${log}`, {cause: error})
  }
  await page.call('Page.enable')
  await page.call('Runtime.enable')
  await page.call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false})
  await page.call('Page.navigate', {url: `http://127.0.0.1:${port}/`})
  const mounted = await waitFor(page, `document.readyState === 'complete' && Boolean(document.querySelector('.large-shell, .rail-button'))`)
  check('the car edition mounts on Chromium 66', mounted)

  const shell = await page.evaluate(`(() => {
    const root = document.querySelector('#root')
    return {
      root: Boolean(root && root.children.length),
      large: Boolean(document.querySelector('.large-shell')),
      rail: document.querySelectorAll('.rail-button').length,
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      sheets: document.styleSheets.length,
      fontSize: getComputedStyle(document.documentElement).fontSize,
      elements: document.querySelectorAll('*').length,
    }
  })()`)
  check('the large-screen shell renders', shell.large || shell.rail > 0, JSON.stringify(shell))
  check('the app root has content', shell.root, JSON.stringify(shell))
  check('stylesheets load', shell.sheets > 0, `${shell.sheets} stylesheet(s)`)
  check('the root font size is 16px', shell.fontSize === '16px', shell.fontSize)
  check('nothing overflows horizontally', shell.scrollWidth <= shell.width + 1, `${shell.scrollWidth} > ${shell.width}`)
  check('the page has content', shell.elements > 100, `${shell.elements} elements`)

  await page.evaluate(`localStorage.setItem('bilimusic-text-scale', '1000')`)
  await page.call('Page.reload')
  const settingsReady = `document.documentElement.style.getPropertyValue('--text-scale') === '10' && Boolean(document.querySelector('[data-focus="nav-settings"]'))`
  if (!(await waitFor(page, settingsReady))) throw new Error('car settings navigation was not rendered')
  await page.evaluate(`document.querySelector('[data-focus="nav-settings"]').click()`)
  const textSetting = `document.querySelector('.text-size-setting-large')`
  if (!(await waitFor(page, `Boolean(${textSetting})`))) throw new Error('car text size settings were not rendered')
  check(
    'car text size starts collapsed at the saved percentage',
    await page.evaluate(`(() => {
    const setting = ${textSetting}
    return !setting.open && setting.querySelector('summary small').textContent === '当前 1000%' && !setting.querySelector('input')
  })()`)
  )
  await page.evaluate(`(${textSetting}).querySelector('summary').click()`)
  check('car text size opens its editor on Chromium 66', await waitFor(page, `Boolean((${textSetting}).querySelector('.text-size-custom input'))`))
  check(
    'car text size caps the summary and editor at 1000%',
    await page.evaluate(`(() => {
    const setting = ${textSetting}
    const limit = 1.5 * parseFloat(getComputedStyle(document.documentElement).fontSize)
    return ['summary strong', 'summary small', '.text-size-custom input', '.text-size-controls button'].every(selector =>
      parseFloat(getComputedStyle(setting.querySelector(selector)).fontSize) <= limit
    )
  })()`)
  )
  await page.evaluate(`(${textSetting}).querySelector('[data-focus="settings-text-scale-reset"]').click()`)
  check('car text size can reset to 100%', await waitFor(page, `(${textSetting}).querySelector('summary small').textContent === '当前 100%'`))

  const exceptions = page.events.filter(event => event.method === 'Runtime.exceptionThrown')
  check('no uncaught exceptions', exceptions.length === 0, exceptions.map(event => event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text).join(' | '))

  const version = await page.evaluate('navigator.userAgent')
  check(`the engine is Chromium ${pin.version.split('.')[0]}`, /Chrome\/66\./.test(version), version)

  mkdirSync(outDir, {recursive: true})
  const shot = await page.call('Page.captureScreenshot', {format: 'png'})
  const file = join(outDir, 'car-edition-chromium66.png')
  writeFileSync(file, Buffer.from(shot.data, 'base64'))
  console.log(`Screenshot (headless WebView viewport, not UI evidence): ${file}`)
} catch (error) {
  console.error(`ERROR  ${error.message}`)
  failures.push(error.message)
} finally {
  try {
    await page?.call('Browser.close')
  } catch {
    // the browser may already be gone after a failed launch
  }
  try {
    page?.close()
  } catch {
    // the socket may already be gone after a failed launch
  }
  if (browser && browser.pid) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], {stdio: 'ignore'})
    else browser.kill('SIGTERM')
  }
  if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
    await new Promise(resolve => browser.once('exit', resolve))
  }
  if (profile) rmSync(profile, {recursive: true, force: true})
  server?.close()
}

if (failures.length) {
  console.error(`\nChromium 66 car gate failed: ${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nChromium 66 car gate passed')
