import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createElement} from 'react'
import vm from 'node:vm'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const runtimeBundle = await build({
  stdin: {
    contents: `
      export * from './src/runtime/bootAssembly'
      export * from './src/runtime/recovery'
      export {RecoveryShell} from './src/runtime/RecoveryShell'
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  loader: {'.css': 'empty'},
  external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  plugins: [
    {
      name: 'r15-runtime-mocks',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'tauri-core', namespace: 'r15'}))
        builder.onResolve({filter: /\/shared\/copyText$/}, () => ({path: 'copy-text', namespace: 'r15'}))
        builder.onResolve({filter: /.*/}, args => {
          if (args.path.includes('/features/') || args.path.includes('/services/') || args.path.endsWith('/localPlayback')) return {path: args.path, namespace: 'r15-dep'}
        })
        builder.onLoad({filter: /.*/, namespace: 'r15'}, ({path}) => {
          if (path === 'tauri-core') {
            return {
              loader: 'js',
              contents: `export const invoke = (...args) => globalThis.r15Test.invoke(...args); export const isTauri = () => globalThis.r15Test.isTauri();`
            }
          }
          if (path === 'copy-text') {
            return {loader: 'js', contents: `export const copyText = text => globalThis.r15Test.copyText(text)`}
          }
        })
        builder.onLoad({filter: /.*/, namespace: 'r15-dep'}, ({path}) => {
          const name = path.split('/').at(-1)
          return {
            loader: 'js',
            contents: `
              const noop = () => () => {}
              export const startAutomaticLyrics = noop
              export const startFloatingLyrics = noop
              export const startCreatorQueue = noop
              export const startListeningStatistics = noop
              export const startPreloadingNextTrack = noop
              export const installExtensionHost = noop
              export const installSafeAreaPlugins = noop
              export const startCloudSync = noop
              export const startFeedbackUpdateChecks = noop
              export const startMusicLexiconChecks = noop
              export const installPluginMaintenance = noop
              export const installAccountQueryScope = noop
              export const startUpdateChecks = noop
              export const installLocalPlayback = noop
              export const __depName = ${JSON.stringify(name)}
            `
          }
        })
      }
    }
  ]
})

const runtime = (() => {
  const module = {exports: {}}
  new Function('require', 'module', 'exports', runtimeBundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  return module.exports
})()

test('boot profiles clearly separate normal, large-screen, background and recovery assembly', () => {
  assert.ok(runtime.BOOT_PROFILES.normal.includes('extensionHost'))
  assert.ok(runtime.BOOT_PROFILES['large-screen'].includes('localPlayback'))
  assert.deepEqual(runtime.BOOT_PROFILES.background, ['accountQueryScope'])
  assert.deepEqual(runtime.BOOT_PROFILES.recovery, [])

  assert.equal(runtime.resolveBootMode({search: '', status: runtime.defaultStartupBootStatus()}), 'normal')
  assert.equal(runtime.resolveBootMode({search: '', largeScreen: true, status: runtime.defaultStartupBootStatus()}), 'large-screen')
  assert.equal(runtime.resolveBootMode({search: '', auxiliaryWindow: true}), 'background')
  assert.equal(runtime.resolveBootMode({search: '?recovery=1', status: runtime.defaultStartupBootStatus()}), 'recovery')
  assert.equal(runtime.resolveBootMode({search: '?mode=recovery', largeScreen: true}), 'recovery')
  assert.equal(
    runtime.resolveBootMode({
      search: '',
      status: {...runtime.defaultStartupBootStatus(), recoveryRequired: true, databaseOk: false, code: 'database_open_failed'}
    }),
    'recovery'
  )
})

test('plugin startup exception is isolated without aborting core runtime or recovery teardown', () => {
  const started = []
  const stopped = []
  const faults = []
  const client = {}
  const mk = name => () => {
    started.push(name)
    return () => stopped.push(name)
  }
  const installed = runtime.installRuntimeProfile('large-screen', client, {
    installers: {
      accountQueryScope: mk('accountQueryScope'),
      localPlayback: mk('localPlayback'),
      updates: mk('updates'),
      musicLexicon: mk('musicLexicon'),
      feedbackUpdates: mk('feedbackUpdates'),
      safeAreaPlugins: mk('safeAreaPlugins'),
      pluginMaintenance: () => {
        throw new Error('corrupt plugin manifest')
      },
      extensionHost: () => {
        throw new Error('extension runtime crashed at boot')
      },
      cloudSync: mk('cloudSync'),
      automaticLyrics: mk('automaticLyrics'),
      listeningStatistics: mk('listeningStatistics'),
      preloadNextTrack: mk('preloadNextTrack'),
      creatorQueue: mk('creatorQueue'),
      floatingLyrics: mk('floatingLyrics')
    },
    onFault: fault => faults.push(fault)
  })
  assert.equal(faults.length, 2)
  assert.deepEqual(
    faults.map(f => f.module),
    ['pluginMaintenance', 'extensionHost']
  )
  assert.ok(started.includes('accountQueryScope'))
  assert.ok(started.includes('localPlayback'))
  assert.ok(started.includes('cloudSync'))
  installed.stop()
  installed.stop()
  assert.deepEqual(stopped, [...started].reverse())
})

test('corrupt extension theme snapshot in boot.js is rejected and stripped without breaking default boot', async () => {
  const bootSource = await readFile('public/boot.js', 'utf8')
  const store = new Map([
    ['bilimusic-theme', 'light'],
    ['bilimusic-extension-theme', 'bad.theme:broken'],
    ['bilimusic-extension-theme-boot', '{not-valid-json']
  ])
  const props = new Map()
  const attrs = {}
  const meta = {
    setAttribute(k, v) {
      attrs[k] = v
    }
  }
  const sandbox = {
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    },
    document: {
      documentElement: {
        dataset: {},
        style: {
          setProperty: (k, v) => props.set(k, v),
          removeProperty: k => props.delete(k)
        }
      },
      querySelector: selector => (selector === 'meta[name="theme-color"]' ? meta : null),
      addEventListener() {}
    },
    window: {
      location: {search: ''},
      matchMedia: () => ({matches: false, media: 'all'})
    }
  }
  vm.runInNewContext(bootSource, sandbox)
  assert.equal(sandbox.document.documentElement.dataset.theme, 'light')
  assert.equal(sandbox.document.documentElement.dataset.extensionTheme, undefined)
  assert.equal(sandbox.window.__bilimusicBootThemeRejected, true)
  assert.equal(store.has('bilimusic-extension-theme-boot'), false)
  assert.equal(attrs.content, '#f4f6fa')

  // In explicit recovery mode, even a structurally valid snapshot must not be applied.
  const validSnapshot = JSON.stringify({
    v: 1,
    plugin: 'good.theme',
    themeId: 'main',
    light: Object.fromEntries(
      [
        '--base',
        '--panel',
        '--panel-raised',
        '--line',
        '--ink',
        '--muted',
        '--cyan',
        '--extension-theme-accent-text',
        '--extension-theme-selection',
        '--extension-theme-focus',
        '--extension-theme-danger',
        '--extension-theme-warning',
        '--extension-theme-success',
        '--extension-theme-app-shade',
        '--extension-theme-player-shade',
        '--extension-theme-lyrics-shade'
      ].map(k => [k, '#112233'])
    ),
    dark: Object.fromEntries(
      [
        '--base',
        '--panel',
        '--panel-raised',
        '--line',
        '--ink',
        '--muted',
        '--cyan',
        '--extension-theme-accent-text',
        '--extension-theme-selection',
        '--extension-theme-focus',
        '--extension-theme-danger',
        '--extension-theme-warning',
        '--extension-theme-success',
        '--extension-theme-app-shade',
        '--extension-theme-player-shade',
        '--extension-theme-lyrics-shade'
      ].map(k => [k, '#112233'])
    )
  })
  store.set('bilimusic-extension-theme', 'good.theme:main')
  store.set('bilimusic-extension-theme-boot', validSnapshot)
  sandbox.window.location.search = '?recovery=1'
  sandbox.document.documentElement.dataset = {}
  vm.runInNewContext(bootSource, sandbox)
  assert.equal(sandbox.document.documentElement.dataset.extensionTheme, undefined)
})

test('recovery shell works offline without plugins on database open failure and never deletes user data', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const calls = []
  let copied = ''
  let retried = 0
  let safeModeEvents = 0
  window.addEventListener('bilimusic-plugin-safe-mode-changed', () => {
    safeModeEvents++
  })
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async (cmd, args) => {
      calls.push([cmd, args])
      return null
    },
    copyText: async text => {
      copied = text
    }
  }
  localStorage.setItem('bilimusic-extension-theme', 'broken.theme:dark')
  localStorage.setItem('bilimusic-extension-theme-boot', '{"broken":true}')
  document.documentElement.dataset.extensionTheme = 'broken.theme'
  document.documentElement.style.setProperty('--cyan', '#ff0000')

  const status = {
    recoveryRequired: true,
    databaseOk: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'database',
    code: 'database_open_failed',
    detail: 'file is not a database',
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3'
  }
  const view = testing.render(
    createElement(runtime.RecoveryShell, {
      status,
      faults: [{module: 'extensionHost', message: 'worker crashed'}],
      onRetry: () => {
        retried++
      }
    })
  )
  assert.match(view.container.textContent, /原有数据库文件已原样保留，绝不会自动清理/)
  assert.match(view.container.textContent, /resonance\.sqlite3/)

  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '开启插件安全模式'}))
  })
  assert.deepEqual(calls, [['extension_set_safe_mode', {enabled: true}]])
  assert.equal(safeModeEvents, 1)

  testing.fireEvent.click(view.getByRole('button', {name: '重置扩展主题'}))
  assert.equal(localStorage.getItem('bilimusic-extension-theme'), 'default')
  assert.equal(localStorage.getItem('bilimusic-extension-theme-boot'), null)
  assert.equal(document.documentElement.dataset.extensionTheme, undefined)
  assert.equal(document.documentElement.style.getPropertyValue('--cyan'), '')

  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '复制恢复摘要'}))
  })
  assert.match(copied, /原库已保留/)
  assert.match(copied, /extensionHost: worker crashed/)

  testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  assert.equal(retried, 1)
  view.unmount()
})

test('R15 clears the last direction exception and large-screen no longer imports src/app', async () => {
  const largeScreenMain = await readFile('src/large-screen/main.tsx', 'utf8')
  assert.doesNotMatch(largeScreenMain, /\.\.\/app\//)
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  assert.equal(exceptions.directionExceptions.length, 0)
})
