import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const output = await build({
  entryPoints: ['src/features/sync/SyncSettings.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react/jsx-runtime'],
  plugins: [
    {
      name: 'settings-boundaries',
      setup(builder) {
        builder.onResolve({filter: /\/shared\/icons$/}, () => ({path: 'icons', namespace: 'test'}))
        builder.onResolve({filter: /^react$/}, () => ({path: 'react-hooks', namespace: 'test'}))
        builder.onResolve({filter: /^@tanstack\/react-query$/}, () => ({path: 'queries', namespace: 'test'}))
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'invoke', namespace: 'test'}))
        builder.onResolve({filter: /syncAttention$/}, () => ({path: 'attention', namespace: 'test'}))
        builder.onResolve({filter: /services\/(sync|desktopApi)$/}, args => ({path: args.path.endsWith('/sync') ? 'sync' : 'api', namespace: 'test'}))
        builder.onResolve({filter: /librarySync$/}, () => ({path: 'library-sync', namespace: 'test'}))
        builder.onResolve({filter: /player\/playerStore$/}, () => ({path: 'player', namespace: 'test'}))
        builder.onResolve({filter: /shared\/ActionMenu$/}, () => ({path: 'menu', namespace: 'test'}))
        builder.onResolve({filter: /shared\/CollectionDialog$/}, () => ({path: 'dialog', namespace: 'test'}))
        builder.onLoad({filter: /.*/, namespace: 'test'}, ({path}) => ({
          contents: {
            icons: `export const Monitor=()=>null; export const Smartphone=()=>null; export const Cloud=()=>null; export const LoaderCircle=()=>null; export const RefreshCw=()=>null; export const Check=()=>null; export const ChevronDown=()=>null;`,
            attention: `export const useSyncAttention=select=>select(globalThis.syncSettingsTest.attention);export const clearSyncAttention=()=>{};export const reportSyncError=()=>{};`,
            menu: `export const ActionMenu=()=>null;`,
            dialog: `export const CollectionDialog=()=>null;`,
            'react-hooks': `export const useState = initial => globalThis.syncSettingsTest.useState(initial); export const useEffect = () => {};`,
            queries: `export const useQuery = () => globalThis.syncSettingsTest.query; export const useQueryClient = () => ({invalidateQueries:async()=>{}});`,
            invoke: `export const invoke = (...args) => globalThis.syncSettingsTest.invoke(...args);`,
            sync: `export const defaultSyncConfig={enabled:false,provider:'webdav',uid:'42',url:'https://dav.jianguoyun.com/dav/',history:false,initialized:false,deviceId:''}; export const syncNow=(...args)=>globalThis.syncSettingsTest.syncNow(...args); export const syncStatus=async()=>({});`,
            'library-sync': `export const refreshSyncedLibrary=async()=>{};`,
            api: `export const inDesktopShell=true; export const commandErrorMessage=e=>e.message; export const exportLocalBackup=async()=>null;`,
            player: `export const resetPlayerForAccount=async()=>{throw new Error('Connecting sync must not reset the account or player')};`
          }[path]
        }))
      }
    }
  ]
})

function elements(node, predicate) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(child => elements(child, predicate))
  return [...(predicate(node) ? [node] : []), ...elements(node.props?.children, predicate)]
}
function setup(fail = false) {
  const calls = []
  let cursor = 0
  const state = []
  const config = {enabled: false, provider: 'webdav', uid: '42', initialized: false}
  globalThis.window = {dispatchEvent() {}}
  globalThis.syncSettingsTest = {
    attention: {outcome: null, library: '', statistics: '', libraryIssue: null, statisticsIssue: null},
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = initial
      return [
        state[index],
        value => {
          state[index] = typeof value === 'function' ? value(state[index]) : value
        }
      ]
    },
    query: {data: {config}, isPending: false, refetch: async () => {}},
    invoke: async (command, args) => {
      calls.push([command, args])
      if (fail) throw new Error('连接失败，请重试')
      return {config: {...config, enabled: true}}
    },
    syncNow: async (...args) => {
      calls.push(['preview', ...args])
      return {conflicts: [], records: 3, bytes: 200, changed: false}
    }
  }
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  const render = props => {
    cursor = 0
    return module.exports.SyncSettings(props)
  }
  return {calls, render}
}
async function connect(render) {
  elements(render(), node => node.type === 'button' && node.props['aria-expanded'] === false)[0].props.onClick()
  const form = elements(render(), node => node.type === 'form')[0]
  const consent = elements(form, node => node.type === 'input' && node.props.type === 'checkbox').at(-1)
  consent.props.onChange({target: {checked: true}})
  elements(render(), node => node.type === 'form')[0].props.onSubmit({preventDefault() {}})
  await new Promise(setImmediate)
}

test('a missing track is archived only after confirmation and then retries sync', async () => {
  const {calls, render} = setup()
  const query = globalThis.syncSettingsTest.query
  query.data.config.enabled = true
  const preview = {revision: 'preview-proof', total: 1, entries: [{kind: 'favorite', trackId: 'legacy', label: ''}]}
  query.data.trackRepair = preview
  globalThis.syncSettingsTest.invoke = async (command, args) => {
    calls.push([command, args])
    if (command === 'sync_archive_invalid_track_references') {
      query.data.trackRepair = null
      return '/app/sync-repair.json'
    }
  }
  const open = () => elements(render(), node => node.type === 'button' && node.props.children === '查看并修复')[0].props.onClick()
  const dialog = () => elements(render(), node => node.props?.preview === preview)[0]
  open()
  assert.deepEqual(calls, [])
  dialog().props.onClose()
  assert.equal(dialog(), undefined)
  open()
  dialog().props.onArchive(preview.revision)
  await new Promise(setImmediate)
  assert.deepEqual(calls.slice(0, 2), [
    ['sync_archive_invalid_track_references', {revision: 'preview-proof'}],
    ['preview', false]
  ])
  assert.equal(dialog(), undefined)
  assert.ok(elements(render(), node => node.type === 'code' && node.props.children === '/app/sync-repair.json').length)
})

test('connecting sync automatically merges without a confirmation when no conflict exists', async () => {
  const {calls, render} = setup()
  await connect(render)
  assert.deepEqual(
    calls.slice(0, 2).map(call => call[0]),
    ['sync_connect_v2', 'preview']
  )
  assert.equal(calls[1][1], false)
  assert.equal(elements(render(), node => node.props?.className === 'sync-preview').length, 0)
  assert.equal(elements(render(), node => node.props?.role === 'status')[0].props.children, '同步完成')
})

test('automatic initial sync still presents genuine conflicts and never chooses destructively', async () => {
  const {calls, render} = setup()
  globalThis.syncSettingsTest.syncNow = async (...args) => {
    calls.push(['preview', ...args])
    return {conflicts: [{key: 'playlist:x', field: '__present'}], records: 3, bytes: 200, changed: false}
  }
  await connect(render)
  assert.equal(calls[1][1], false)
  assert.equal(calls.filter(c => c[0] === 'preview').length, 1)
  assert.ok(elements(render(), node => node.props?.className === 'sync-preview').length)
  assert.equal(elements(render(), node => node.props?.role === 'status')[0].props.children, '发现不同修改，请选择保留哪一侧。')
  globalThis.syncSettingsTest.query.data.config.enabled = true
  const dialog = elements(render(), node => Array.isArray(node.props?.issues) && Boolean(node.props.outcome?.conflicts.length))[0]
  assert.ok(dialog)
  dialog.props.onRetry(false)
  await new Promise(setImmediate)
  assert.deepEqual(calls.at(-1), ['preview', true])
})

test('the recovery window shows partial failure and can retry statistics separately', async () => {
  const {calls, render} = setup()
  const app = globalThis.syncSettingsTest
  app.query.data.config.enabled = true
  app.query.data.importError = '读取同步对象失败：坚果云返回 HTTP 507'
  app.attention.statisticsIssue = {kind: 'retry', message: '请稍后重试'}
  elements(render(), node => node.type === 'button' && node.props.children === '处理同步问题')[0].props.onClick()
  const dialog = elements(render(), node => Array.isArray(node.props?.issues))[0]
  assert.deepEqual(
    dialog.props.issues.map(({area, issue}) => [area, issue.kind]),
    [
      ['导入歌单', 'limit'],
      ['听歌统计', 'retry']
    ]
  )
  dialog.props.onRetry(true)
  await new Promise(setImmediate)
  assert.deepEqual(calls, [['listening_sync', undefined]])
})

test('failed connection retains editable settings and shows the error without a merge', async () => {
  const {calls, render} = setup(true)
  await connect(render)
  assert.deepEqual(
    calls.map(call => call[0]),
    ['sync_connect_v2']
  )
  assert.ok(elements(render(), node => node.type === 'form').length)
  const message = elements(render(), node => node.props?.role === 'status')[0]
  assert.equal(message.props.children, '连接失败，请重试')
})

test('connection form shows Jianguoyun WebDAV directly without BiliMusic Cloud picker or delete action', async () => {
  const {render} = setup()
  elements(render(), node => node.type === 'button' && node.props['aria-expanded'] === false)[0].props.onClick()
  const tree = render()
  const text = JSON.stringify(tree)
  assert.equal(elements(tree, node => node.props?.panelClassName === 'sync-provider-menu').length, 0)
  assert.ok(!text.includes('BiliMusic 云'))
  assert.ok(!text.includes('删除云端资料'))
  assert.ok(elements(tree, node => node.type === 'input' && node.props.type === 'url').length === 1)
  const submit = elements(tree, node => node.type === 'button' && node.props.type === 'submit')[0]
  assert.equal(submit.props.disabled, true)
  const consent = elements(tree, node => node.type === 'input' && node.props.type === 'checkbox').at(-1)
  consent.props.onChange({target: {checked: true}})
  assert.equal(elements(render(), node => node.type === 'button' && node.props.type === 'submit')[0].props.disabled, false)
})

test('legacy saved BiliMusic Cloud config is treated as unconnected and connects as WebDAV only', async () => {
  for (const legacyState of [
    {enabled: true, initialized: true},
    {enabled: false, initialized: true}
  ]) {
    const {calls, render} = setup()
    globalThis.syncSettingsTest.query.data.config = {
      ...legacyState,
      provider: 'cloud',
      uid: '42',
      url: 'https://bilimusic.cn/api/sync/v1',
      history: true,
      deviceId: 'legacy-device'
    }
    const tree = render({embedded: true})
    const text = JSON.stringify(tree)
    assert.ok(!text.includes('BiliMusic 云'))
    assert.ok(!text.includes('删除云端资料'))
    const form = elements(tree, node => node.type === 'form')[0]
    assert.ok(form, 'legacy cloud config must show the WebDAV connection form directly')
    const urlInput = elements(form, node => node.type === 'input' && node.props.type === 'url')[0]
    assert.equal(urlInput.props.value, 'https://dav.jianguoyun.com/dav/')
    elements(form, node => node.type === 'input' && node.props.type === 'checkbox')
      .at(-1)
      .props.onChange({target: {checked: true}})
    elements(render({embedded: true}), node => node.type === 'form')[0].props.onSubmit({preventDefault() {}})
    await new Promise(setImmediate)
    assert.equal(calls[0][0], 'sync_connect_v2')
    assert.equal(calls[0][1].request.settings.provider, 'webdav')
    assert.equal(calls[0][1].request.settings.url, 'https://dav.jianguoyun.com/dav/')
  }
})

test('inline sync opens its connection fields directly and retains consent before connecting', async () => {
  const {render, calls} = setup()
  const form = elements(render({embedded: true}), node => node.type === 'form')[0]
  assert.ok(form)
  assert.equal(elements(render({embedded: true}), node => node.props?.className === 'sync-heading').length, 0)
  assert.equal(elements(form, node => node.type === 'button' && node.props.children === '取消').length, 0)
  elements(form, node => node.type === 'input' && node.props.type === 'checkbox')
    .at(-1)
    .props.onChange({target: {checked: true}})
  elements(render({embedded: true}), node => node.type === 'form')[0].props.onSubmit({preventDefault() {}})
  await new Promise(setImmediate)
  assert.deepEqual(
    calls.slice(0, 2).map(call => call[0]),
    ['sync_connect_v2', 'preview']
  )
})
