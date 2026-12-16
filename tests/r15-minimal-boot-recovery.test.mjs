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
      export {installMainWindowRuntime} from './src/app/mainWindowRuntime'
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
          const exports = [
            'startAutomaticLyrics',
            'startFloatingLyrics',
            'startCreatorQueue',
            'startListeningStatistics',
            'startPreloadingNextTrack',
            'installExtensionHost',
            'installSafeAreaPlugins',
            'startCloudSync',
            'startFeedbackUpdateChecks',
            'startMusicLexiconChecks',
            'installPluginMaintenance',
            'installAccountQueryScope',
            'startUpdateChecks',
            'installLocalPlayback'
          ]
          return {
            loader: 'js',
            contents: `
              const start = (name, args) => {
                const test = globalThis.r15Test
                if (test && typeof test.startModule === 'function') return test.startModule(name, args)
                return () => {}
              }
              ${exports.map(symbol => `export const ${symbol} = (...args) => start(${JSON.stringify(symbol)}, args)`).join('\n')}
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

test('normal window entry isolates synchronous extensionHost failure before createRoot and cleans all started services', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const started = []
  const stopped = []
  const faults = []
  globalThis.r15Test = {
    startModule(name) {
      if (name === 'installExtensionHost') throw new Error('extension host crashed synchronously')
      started.push(name)
      return () => stopped.push(name)
    }
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  const testing = await import('@testing-library/react')
  const stop = runtime.installMainWindowRuntime({}, {onFault: fault => faults.push(fault)})
  assert.equal(typeof stop, 'function')
  assert.deepEqual(
    faults.map(fault => fault.module),
    ['extensionHost']
  )
  assert.match(faults[0].message, /extension host crashed synchronously/)
  assert.equal(stop.faults.length, 1)
  assert.deepEqual(started, [
    'installAccountQueryScope',
    'installLocalPlayback',
    'startUpdateChecks',
    'startMusicLexiconChecks',
    'startFeedbackUpdateChecks',
    'installSafeAreaPlugins',
    'installPluginMaintenance',
    'startCloudSync',
    'startAutomaticLyrics',
    'startListeningStatistics',
    'startPreloadingNextTrack',
    'startCreatorQueue',
    'startFloatingLyrics'
  ])
  const view = testing.render(createElement('main', null, '可用界面'))
  assert.match(view.container.textContent, /可用界面/)
  view.unmount()
  stop()
  stop()
  assert.deepEqual(stopped, [...started].reverse())
})

test('required runtime module failure rolls back previously started services in reverse order', t => {
  const started = []
  const stopped = []
  const faults = []
  globalThis.r15Test = {
    startModule(name) {
      if (name === 'installLocalPlayback') throw new Error('local playback unavailable')
      started.push(name)
      return () => stopped.push(name)
    }
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  let error
  try {
    runtime.installMainWindowRuntime({}, {onFault: fault => faults.push(fault)})
  } catch (cause) {
    error = cause
  }
  assert.match(error?.message ?? '', /local playback unavailable/)
  assert.deepEqual(started, ['installAccountQueryScope'])
  assert.deepEqual(stopped, ['installAccountQueryScope'])
  assert.deepEqual(
    faults.map(fault => fault.module),
    ['localPlayback']
  )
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

test('startup status read failures stay unknown and never render as healthy', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async () => null,
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })

  const failed = await runtime.fetchStartupBootStatus(async () => {
    throw new Error('ipc denied')
  }, true)
  assert.equal(failed.recoveryRequired, true)
  assert.equal(failed.databaseOk, false)
  assert.equal(runtime.resolveDatabaseStatus(failed), 'unknown')
  assert.equal(failed.statusReadError, 'ipc denied')
  const failedSummary = runtime.buildRecoverySummary(failed)
  assert.match(failedSummary, /数据库状态：状态读取失败/)
  assert.match(failedSummary, /ipc denied/)
  assert.doesNotMatch(failedSummary, /数据库状态：正常/)

  const malformed = await runtime.fetchStartupBootStatus(async () => null, true)
  assert.equal(malformed.recoveryRequired, true)
  assert.equal(malformed.databaseOk, false)
  assert.equal(malformed.databaseStatus, 'unknown')
  assert.match(malformed.statusReadError, /格式无效/)
  assert.doesNotMatch(runtime.buildRecoverySummary(malformed), /数据库状态：正常/)

  const preview = await runtime.fetchStartupBootStatus(async () => null, false)
  assert.equal(preview.recoveryRequired, false)
  assert.equal(runtime.resolveDatabaseStatus(preview), 'ok')

  const view = testing.render(createElement(runtime.RecoveryShell, {status: failed}))
  assert.match(view.container.textContent, /状态读取失败/)
  assert.match(view.container.textContent, /ipc denied/)
  assert.ok(view.getByRole('button', {name: '开启插件安全模式'}))
  assert.ok(view.getByRole('button', {name: '重置扩展主题'}))
  assert.ok(view.getByRole('button', {name: '复制恢复摘要'}))
  assert.ok(view.getByRole('button', {name: '重新尝试启动'}))
  view.unmount()
})

test('startup retry uses the real database retry command and requires restart when optional services were skipped', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const calls = []
  const status = {
    recoveryRequired: true,
    databaseOk: true,
    restartRequired: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: null
  }
  const result = await runtime.retryStartupDatabaseOpen(async (command, args) => {
    calls.push([command, args])
    return {recovered: true, restartRequired: true, status}
  }, true)
  assert.deepEqual(calls, [['startup_retry_database_open', undefined]])
  assert.equal(result.recovered, true)
  assert.equal(result.restartRequired, true)
  assert.equal(runtime.resolveDatabaseStatus(result.status), 'ok')
  await assert.rejects(
    runtime.retryStartupDatabaseOpen(async () => ({recovered: true}), true),
    /无效/
  )
  assert.equal(await runtime.retryStartupDatabaseOpen(async () => null, false), null)

  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async command => {
      assert.equal(command, 'startup_retry_database_open')
      return {recovered: true, restartRequired: true, status}
    },
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  const failedStatus = {
    recoveryRequired: true,
    databaseOk: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'database',
    code: 'database_open_failed',
    detail: 'file is not a database',
    preservedDatabasePath: null
  }
  const view = testing.render(createElement(runtime.RecoveryShell, {status: failedStatus}))
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.match(view.container.textContent, /数据库已恢复，请完全退出后重新打开 BiliMusic/)
  assert.doesNotMatch(view.container.textContent, /状态读取失败/)
  view.unmount()
})

test('recovered database on a skipped-services process keeps recovery mode across both window entries and remounts', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const recoveredRestartStatus = {
    recoveryRequired: true,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: true
  }
  const parsed = await runtime.fetchStartupBootStatus(async () => recoveredRestartStatus, true)
  assert.equal(parsed.databaseOk, true)
  assert.equal(parsed.recoveryRequired, true)
  assert.equal(parsed.restartRequired, true)
  assert.equal(runtime.resolveDatabaseStatus(parsed), 'ok')
  assert.equal(runtime.resolveBootMode({search: '', status: {...parsed, recoveryRequired: false, restartRequired: true}}), 'recovery')
  for (const largeScreen of [false, true]) {
    const inspected = await runtime.fetchStartupBootStatus(async () => recoveredRestartStatus, true)
    const mode = runtime.resolveBootMode({search: '', largeScreen, status: inspected})
    assert.equal(mode, 'recovery')
    const started = []
    if (mode !== 'recovery') {
      const installers = Object.fromEntries(
        runtime.BOOT_PROFILES[mode].map(id => [
          id,
          () => {
            started.push(id)
            return () => {}
          }
        ])
      )
      runtime.installRuntimeProfile(mode, {}, {installers})
    }
    assert.deepEqual(started, [])
  }

  let copied = ''
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async command => {
      assert.equal(command, 'startup_boot_status')
      return recoveredRestartStatus
    },
    copyText: async text => {
      copied = text
    }
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  for (let mount = 0; mount < 2; mount++) {
    const status = await runtime.fetchStartupBootStatus(async () => recoveredRestartStatus, true)
    const view = testing.render(createElement(runtime.RecoveryShell, {status}))
    assert.match(view.container.textContent, /数据库已恢复，请完全退出后重新打开/)
    assert.doesNotMatch(view.container.textContent, /打开失败|状态读取失败/)
    assert.ok(view.getByRole('button', {name: '开启插件安全模式'}))
    assert.ok(view.getByRole('button', {name: '重置扩展主题'}))
    assert.ok(view.getByRole('button', {name: '复制恢复摘要'}))
    assert.ok(view.getByRole('button', {name: '重新尝试启动'}))
    if (mount === 1) {
      await testing.act(async () => {
        testing.fireEvent.click(view.getByRole('button', {name: '复制恢复摘要'}))
      })
      assert.match(copied, /数据库状态：正常/)
      assert.match(copied, /数据库已恢复，需完全退出后重新打开/)
    }
    view.unmount()
  }
})

test('corrupt database retry failure stays in recovery and preserves the original file', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const corruptStatus = {
    recoveryRequired: true,
    databaseOk: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'database',
    code: 'database_open_failed',
    detail: 'file is not a database',
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: false
  }
  const calls = []
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async (command, args) => {
      calls.push([command, args])
      if (command === 'startup_retry_database_open') {
        return {recovered: false, restartRequired: false, status: {...corruptStatus, restartRequired: true}}
      }
      throw new Error('unexpected command ' + command)
    },
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  const view = testing.render(createElement(runtime.RecoveryShell, {status: corruptStatus}))
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.deepEqual(calls, [['startup_retry_database_open', undefined]])
  assert.match(view.container.textContent, /数据库仍无法打开，原文件已保留未修改/)
  assert.match(view.container.textContent, /file is not a database/)
  assert.match(view.container.textContent, /resonance\.sqlite3/)
  assert.doesNotMatch(view.container.textContent, /数据库已恢复/)
  assert.ok(view.getByRole('button', {name: '开启插件安全模式'}))
  assert.ok(view.getByRole('button', {name: '重置扩展主题'}))
  assert.ok(view.getByRole('button', {name: '复制恢复摘要'}))
  assert.ok(view.getByRole('button', {name: '重新尝试启动'}))
  view.unmount()
})

test('complete healthy startup assembles normal or large-screen services once without restart guidance', async () => {
  const healthyStatus = {
    recoveryRequired: false,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: false
  }
  for (const largeScreen of [false, true]) {
    const status = await runtime.fetchStartupBootStatus(async () => healthyStatus, true)
    assert.equal(status.restartRequired, false)
    assert.equal(status.recoveryRequired, false)
    assert.equal(runtime.isRecoveredPendingRestart(status), false)
    const mode = runtime.resolveBootMode({search: '', largeScreen, status})
    assert.equal(mode, largeScreen ? 'large-screen' : 'normal')
    const started = []
    const installers = Object.fromEntries(
      runtime.BOOT_PROFILES[mode].map(id => [
        id,
        () => {
          started.push(id)
          return () => {}
        }
      ])
    )
    const installed = runtime.installRuntimeProfile(mode, {}, {installers})
    assert.deepEqual(started, [...runtime.BOOT_PROFILES[mode]])
    installed.stop()
    assert.deepEqual(started, [...runtime.BOOT_PROFILES[mode]])
  }
  const summary = runtime.buildRecoverySummary(healthyStatus)
  assert.match(summary, /数据库状态：正常/)
  assert.doesNotMatch(summary, /数据库已恢复，需完全退出后重新打开/)
})

test('unknown startup status retry re-reads boot status before any database open command', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const healthyStatus = {
    recoveryRequired: false,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: false
  }
  let bootReads = 0
  const calls = []
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async (command, args) => {
      calls.push([command, args])
      if (command === 'startup_boot_status') {
        bootReads++
        if (bootReads === 1) throw new Error('status temporarily unavailable')
        return healthyStatus
      }
      throw new Error('unexpected command ' + command)
    },
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  const unavailable = await runtime.fetchStartupBootStatus(async () => {
    throw new Error('ipc denied')
  }, true)
  assert.equal(runtime.resolveDatabaseStatus(unavailable), 'unknown')
  const view = testing.render(createElement(runtime.RecoveryShell, {status: unavailable}))
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.equal(runtime.resolveDatabaseStatus({...unavailable, statusReadError: 'status temporarily unavailable'}), 'unknown')
  assert.match(view.container.textContent, /状态读取失败/)
  assert.deepEqual(
    calls.map(([command]) => command),
    ['startup_boot_status']
  )
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.deepEqual(
    calls.map(([command]) => command),
    ['startup_boot_status', 'startup_boot_status']
  )
  assert.match(view.container.textContent, /正常入口|正在重新启动界面/)
  view.unmount()
})

test('healthy manual recovery retries without reporting a restored damaged database', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const healthyStatus = {
    recoveryRequired: false,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: false
  }
  const calls = []
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async command => {
      calls.push(command)
      if (command === 'startup_retry_database_open') return {recovered: true, restartRequired: false, status: healthyStatus}
      throw new Error('unexpected command ' + command)
    },
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  assert.equal(runtime.resolveBootMode({search: '?recovery=1', status: healthyStatus}), 'recovery')
  const view = testing.render(createElement(runtime.RecoveryShell, {status: healthyStatus}))
  assert.doesNotMatch(view.container.textContent, /数据库已恢复，请完全退出后重新打开/)
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.deepEqual(calls, ['startup_retry_database_open'])
  assert.match(view.container.textContent, /正在重新启动界面|正常入口/)
  view.unmount()
})

test('a repaired retry result reports restart instead of a failed database', async t => {
  const dom = installDom()
  t.after(() => removeDom(dom))
  const testing = await import('@testing-library/react')
  const recoveredRestartStatus = {
    recoveryRequired: true,
    databaseOk: true,
    databaseDeleted: false,
    safeMode: false,
    stage: null,
    code: null,
    detail: null,
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: true
  }
  globalThis.r15Test = {
    isTauri: () => true,
    invoke: async command => {
      assert.equal(command, 'startup_retry_database_open')
      return {recovered: true, restartRequired: true, status: recoveredRestartStatus}
    },
    copyText: async () => {}
  }
  t.after(() => {
    delete globalThis.r15Test
  })
  const failedStatus = {
    recoveryRequired: true,
    databaseOk: false,
    databaseDeleted: false,
    safeMode: false,
    stage: 'database',
    code: 'database_open_failed',
    detail: 'file is not a database',
    preservedDatabasePath: '/Users/demo/Library/Application Support/BiliMusic/resonance.sqlite3',
    restartRequired: false
  }
  const view = testing.render(createElement(runtime.RecoveryShell, {status: failedStatus}))
  await testing.act(async () => {
    testing.fireEvent.click(view.getByRole('button', {name: '重新尝试启动'}))
  })
  assert.match(view.container.textContent, /数据库已恢复，请完全退出后重新打开/)
  assert.match(view.container.textContent, /数据库状态/)
  assert.doesNotMatch(view.container.textContent, /打开失败|状态读取失败/)
  view.unmount()
})

test('recovery shell scrolls in short viewports and uses typography tokens', async () => {
  const css = await readFile('src/runtime/recovery.css', 'utf8')
  assert.match(css, /\.recovery-shell\s*\{[^}]*height:\s*100%;/)
  assert.match(css, /\.recovery-shell\s*\{[^}]*overflow-y:\s*auto;/)
  assert.doesNotMatch(css, /\.recovery-shell\s*\{[^}]*position:\s*fixed;/)
  assert.match(css, /\.recovery-shell\s*\{[^}]*-webkit-overflow-scrolling:\s*touch;/)
  assert.match(css, /\.recovery-card\s*\{[^}]*margin:\s*auto;/)
  assert.doesNotMatch(css, /\binset:/)
  assert.doesNotMatch(css, /100vh/)
  assert.doesNotMatch(css, /\bmin\(/)
  assert.deepEqual(
    css.split('\n').filter(line => line.includes('font-size:') && line.includes('px')),
    []
  )
})

test('R15 clears the last direction exception and large-screen no longer imports src/app', async () => {
  const largeScreenMain = await readFile('src/large-screen/main.tsx', 'utf8')
  assert.doesNotMatch(largeScreenMain, /\.\.\/app\//)
  const exceptions = JSON.parse(await readFile('tests/fixtures/architecture-exceptions.json', 'utf8'))
  assert.equal(exceptions.directionExceptions.length, 0)
})

test('both window entries defer normal app and boot modules until after the recovery decision', async () => {
  const [main, largeScreen] = await Promise.all([readFile('src/main.tsx', 'utf8'), readFile('src/large-screen/main.tsx', 'utf8')])
  for (const entry of [main, largeScreen]) {
    assert.doesNotMatch(entry, /^import .*bootAssembly/m)
  }
  assert.doesNotMatch(main, /^import \{App\}/m)
  assert.doesNotMatch(main, /^import \{PageBackdrop\}/m)
  assert.doesNotMatch(main, /^import \{PageThemeBackdrop\}/m)
  assert.doesNotMatch(main, /^import \{SubtitleController\}/m)
  assert.doesNotMatch(main, /^import .*mainWindowRuntime/m)
  assert.match(main, /import\('\.\/app\/App'\)/)
  assert.match(main, /import\('\.\/runtime\/bootAssembly'\)/)
  assert.doesNotMatch(largeScreen, /^import \{LargeScreenApp\}/m)
  assert.doesNotMatch(largeScreen, /^import \{SubtitleController\}/m)
  assert.doesNotMatch(largeScreen, /^import \{installLargeScreenRuntime\}/m)
  assert.match(largeScreen, /import\('\.\/LargeScreenApp'\)/)
  assert.match(largeScreen, /import\('\.\.\/runtime\/bootAssembly'\)/)
})
