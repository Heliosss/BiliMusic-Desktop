import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const preview = {
  exportedAt: '2026-12-02T04:15:00Z',
  appVersion: '0.5.0',
  accountScope: 'guest',
  backupSha256: 'fixture-digest',
  counts: {playlists: 12, tracks: 36, favorites: 14, collections: 5, chapters: 7, lyrics: 3, listeningRecords: 28},
  warnings: ['本地音频文件、播放缓存及离线 B 站字幕不在备份内。']
}
const selection = {preview, source: {directory: '/chosen/backup'}, expectedEpoch: 'session', epoch: 0}

const stubs = {
  react: 'export const {useState,useEffect,useRef}=fixture.hooks',
  '@tanstack/react-query': 'export const useQueryClient=()=>fixture.client',
  desktopApi: 'export const {inDesktopShell,selectLocalBackup,importLocalBackup,exportLocalBackup,commandErrorMessage}=fixture.api',
  accountScope: 'export const accountEpoch=()=>0',
  CollectionDialog: 'export const CollectionDialog=()=>null',
  SharedDialog: 'export const SharedDialog=()=>null',
  LargeDialog: 'export const LargeDialog=()=>null',
  DialogScrollRegion: 'export const DialogScrollRegion=()=>null',
  librarySync: 'export const refreshSyncedLibrary=()=>Promise.resolve()',
  SettingsDisclosure: 'export const SettingsDisclosure=()=>null'
}
const {
  outputFiles: [output]
} = await build({
  entryPoints: ['src/features/settings/LocalDataSettings.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react/jsx-runtime', '../../shared/icons'],
  loader: {'.css': 'empty'},
  plugins: [
    {
      name: 'local-backup-fixtures',
      setup(builder) {
        builder.onResolve({filter: /^(?:react|@tanstack\/react-query)$|\/(desktopApi|accountScope|CollectionDialog|SharedDialog|LargeDialog|DialogScrollRegion|librarySync|SettingsDisclosure)$/}, ({path}) => ({
          path: Object.hasOwn(stubs, path) ? path : path.split('/').at(-1),
          namespace: 'fixture'
        }))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({contents: stubs[path]}))
      }
    }
  ]
})

function setup(inDesktopShell = true) {
  const states = []
  const refs = []
  let state = 0
  let ref = 0
  const imports = []
  const fixture = {
    hooks: {
      useState(initial) {
        const index = state++
        if (!(index in states)) states[index] = initial
        return [states[index], value => (states[index] = value)]
      },
      useRef(initial) {
        refs[ref] ??= {current: initial}
        return refs[ref++]
      },
      useEffect() {}
    },
    client: {invalidateQueries: async () => undefined},
    api: {
      inDesktopShell,
      selectLocalBackup: async () => selection,
      importLocalBackup: async (...args) => {
        imports.push(args)
        return {safetySnapshotPath: '/safety/backup'}
      },
      exportLocalBackup: async () => '/chosen/export',
      commandErrorMessage: String
    }
  }
  const mod = {exports: {}}
  const require = createRequire(import.meta.url)
  new Function('require', 'module', 'exports', 'fixture', output.text)(name => require(name === '../../shared/icons' ? 'lucide-react' : name), mod, mod.exports, fixture)
  const {LocalDataSettings, LocalBackupDialog} = mod.exports
  return {
    imports,
    render(props = {}) {
      state = ref = 0
      return LocalDataSettings(props)
    },
    dialog(props) {
      state = ref = 0
      return LocalBackupDialog(props)
    }
  }
}

test('local data settings opens a preview through the picker before importing', async () => {
  const {render, imports} = setup()
  const entry = render()
  assert.equal(entry.props.title, '本机资料')
  const [exportButton, importButton] = entry.props.children[0].props.children
  assert.equal(exportButton.props.children[1].trim(), '选择文件夹导出')
  assert.equal(importButton.props.children[1].trim(), '选择文件夹导入')
  importButton.props.onClick()
  await new Promise(setImmediate)

  const dialog = render().props.children[2]
  assert.equal(dialog.props.preview, preview)
  assert.deepEqual(imports, [])
  dialog.props.confirm('merge')
  await new Promise(setImmediate)
  const [, message, closed] = render().props.children
  assert.equal(closed, undefined)
  assert.match(message.props.text, /安全快照已保存到 \/safety\/backup/)
  assert.deepEqual(imports, [[selection, 'merge']])
})

test('folder controls are disabled outside the native shell', () => {
  const entry = setup(false).render()
  assert.ok(entry.props.children[0].props.children.every(button => button.props.disabled))
})

test('preview defaults to merge and shows the overwrite warning only for overwrite', () => {
  const {dialog} = setup()
  const confirmed = []
  const props = {preview, busy: false, large: false, close() {}, confirm: mode => confirmed.push(mode)}
  const view = dialog(props)
  const [metadata, counts, warnings, modes, warning] = view.props.children.props.children
  assert.equal(view.props.title, '导入本机资料')
  assert.equal(metadata.props.children[0].props.dateTime, preview.exportedAt)
  assert.equal(metadata.props.children[2].props.children, '游客资料')
  assert.deepEqual(
    counts.props.children.map(row => row.props.children[1].props.children),
    ['12', '36', '14', '5', '7', '3', '28']
  )
  assert.equal(warnings[0].props.children, preview.warnings[0])
  assert.equal(warning, false)
  const [, merge, overwrite] = modes.props.children
  assert.equal(merge.props.children[0].props.checked, true)
  assert.equal(overwrite.props.children[0].props.checked, false)
  const confirm = rendered => rendered.props.scrollLayout.footer.props.children[1]
  assert.equal(confirm(view).props.children, '确认合并')
  confirm(view).props.onClick()

  overwrite.props.children[0].props.onChange()
  const dangerous = dialog(props)
  assert.match(dangerous.props.children.props.children[4].props.children[1].props.children, /覆盖会移除.*安全快照.*已下载音频和登录状态会保留/)
  assert.equal(confirm(dangerous).props.children, '确认覆盖')
  confirm(dangerous).props.onClick()
  assert.deepEqual(confirmed, ['merge', 'overwrite'])
  assert.equal(dialog({...props, busy: true}).props.canClose(), false)
})

test('car layout uses the same preview and mode selection with a large dialog', () => {
  const {dialog} = setup()
  const view = dialog({preview, busy: true, large: true, close() {}, confirm() {}})
  const [metadata, counts, warnings, modes] = view.props.children.props.children
  assert.equal(view.props.title, '导入本机资料')
  assert.equal(view.props.scrollLayout.label, '备份预览与导入方式')
  assert.equal(view.props.scrollLayout.footerClassName, 'local-data-footer')
  assert.equal(metadata.props.children[0].props.dateTime, preview.exportedAt)
  assert.equal(counts.props.children.length, 7)
  assert.equal(warnings[0].props.children, preview.warnings[0])
  assert.equal(modes.props.disabled, true)
  assert.equal(view.props.scrollLayout.footer.props.children[1].props.children, '正在导入…')
  assert.equal(view.props.scrollLayout.footer.props.children[1].props.className, 'large-primary local-data-confirm')
  assert.equal(view.props.canClose(), false)
})
