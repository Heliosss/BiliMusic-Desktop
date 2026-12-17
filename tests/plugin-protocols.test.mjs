import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readProjectManifest} from '../packages/plugin-tools/dist/project.mjs'
import test from 'node:test'
import {manifestResources, validateManifest, validateArgs, validateProtocolPayload, permissionsForCall, HOST_ICON_SLOTS, ICON_THEME_SLOTS, PROTOCOL_LIMITS, PROTOCOL_VERSIONS, STANDARD_COMPONENTS, STANDARD_UI_FEATURES} from '../packages/plugin-sdk/contract.mjs'
import {buildPluginArchive, readPluginArchive} from '../packages/plugin-tools/dist/archive.js'

const {protocols, limits, features, examples, manifestCases, resources} = JSON.parse(await readFile(new URL('./fixtures/ui-plugin/protocols.json', import.meta.url), 'utf8'))
const invalid = {code: 'invalid_argument'}
test('generated request, result and UI fixtures reject undeclared fields', () => {
  assert.deepEqual(PROTOCOL_VERSIONS, protocols)
  assert.deepEqual(PROTOCOL_LIMITS, limits)
  for (const [kind, value] of Object.entries(examples)) {
    assert.equal(validateProtocolPayload(kind, value), value)
    assert.throws(() => validateProtocolPayload(kind, {...value, unknown: true}), invalid)
  }
})
test('standard UI v2 advertises only the delivered primitives and feature tokens', () => {
  assert.equal(protocols['standard-ui'], 2)
  assert.deepEqual(features, [...STANDARD_UI_FEATURES])
  assert.deepEqual([...STANDARD_UI_FEATURES], ['standard-ui.layout', 'standard-ui.display', 'standard-ui.icons'])
  assert.equal(HOST_ICON_SLOTS.length, 143)
  assert.equal(ICON_THEME_SLOTS.length, 152)
  for (const slot of ['calendar-days', 'x', 'chevron-down', 'list-music', 'more-horizontal']) assert.ok(HOST_ICON_SLOTS.includes(slot), slot)
  for (const slot of ['theme-system', ...Array.from({length: 8}, (_, index) => `folder-pattern-${index + 1}`)]) {
    assert.equal(HOST_ICON_SLOTS.includes(slot), false, slot)
    assert.equal(ICON_THEME_SLOTS.includes(slot), true, slot)
  }
  assert.ok(features.every(token => token.startsWith('standard-ui.')))
  for (const absent of ['standard-ui.timers', 'standard-ui.async-state']) {
    assert.equal(features.includes(absent), false)
  }
  for (const name of ['Stack', 'Grid', 'Text', 'Divider', 'Surface', 'Notice', 'Badge', 'Icon']) {
    assert.equal(Object.hasOwn(STANDARD_COMPONENTS, name), true)
  }
  for (const name of ['Card', 'Sheet', 'Image', 'ListItem', 'MediaTile', 'Dialog']) {
    assert.equal(Object.hasOwn(STANDARD_COMPONENTS, name), false)
  }
  assert.equal(STANDARD_COMPONENTS.Surface.children, true)
  assert.equal(STANDARD_COMPONENTS.Notice.children, true)
  assert.equal(STANDARD_COMPONENTS.Divider.children, false)
  assert.equal(STANDARD_COMPONENTS.Badge.children, false)
  assert.equal(STANDARD_COMPONENTS.Icon.children, false)
})

test('standard UI layout, display and icon primitives validate their typed props', () => {
  const node = (component, props) => validateProtocolPayload('StandardNode', {component, props})
  for (const [component, props] of [
    ['Stack', {}],
    ['Stack', {direction: 'row', gap: 'large', padding: 'small', align: 'stretch', justify: 'between', wrap: true, grow: false}],
    ['Grid', {columns: 3, gap: 'small', align: 'center'}],
    ['Grid', {minColumnWidth: 180, gap: 'none', align: 'end'}],
    ['Text', {value: ''}],
    ['Text', {value: '正文', tone: 'secondary', lines: 8, variant: 'caption', weight: 'semibold', align: 'center', nowrap: true, headingLevel: 2}],
    ['Text', {value: '标题', variant: 'heading', weight: 'bold', headingLevel: 4}],
    ['Text', {value: '12月17日', variant: 'display', semantic: 'time', accessibleLabel: '2026年12月17日 星期四'}],
    ['Text', {value: '每日推荐', variant: 'eyebrow', tone: 'accent'}],
    ['Divider', {}],
    ['Divider', {orientation: 'vertical'}],
    ['Surface', {}],
    ['Surface', {variant: 'plain'}],
    ['Surface', {variant: 'card', padding: 'large'}],
    ['Surface', {variant: 'group', padding: 'none'}],
    ['Surface', {variant: 'featured', padding: 'medium'}],
    ['Surface', {variant: 'inset'}],
    ['Surface', {variant: 'accent', padding: 'small'}],
    ['Notice', {tone: 'info'}],
    ['Notice', {tone: 'success', title: '完成', message: '已同步'}],
    ['Notice', {tone: 'warning', icon: {kind: 'host', id: 'triangle-alert'}}],
    ['Notice', {tone: 'error', icon: {kind: 'plugin', id: 'mark'}}],
    ['Badge', {label: '默认'}],
    ['Badge', {label: '精选', tone: 'neutral', variant: 'outline'}],
    ['Badge', {label: '成功', tone: 'success', icon: {kind: 'host', id: 'circle-check'}, variant: 'solid'}],
    ['Badge', {label: '提示', tone: 'accent', variant: 'soft'}],
    ['Badge', {label: '信息', tone: 'info'}],
    ['Badge', {label: '警告', tone: 'warning'}],
    ['Badge', {label: '危险', tone: 'danger'}],
    ['Icon', {icon: {kind: 'host', id: 'play'}}],
    ['Icon', {icon: {kind: 'plugin', id: 'mark'}, label: '收藏', size: 'small', tone: 'secondary'}],
    ['Icon', {icon: {kind: 'host', id: 'info'}, label: '说明', size: 'medium', tone: 'primary'}],
    ['Icon', {icon: {kind: 'host', id: 'triangle-alert'}, label: '警告', size: 'large', tone: 'danger'}],
    ['Icon', {icon: {kind: 'host', id: 'circle-check'}, tone: 'accent'}],
    ['Icon', {icon: {kind: 'host', id: 'calendar-days'}, size: 'medium'}],
    ['Icon', {icon: {kind: 'plugin', id: 'custom-slot'}, label: '自定义'}]
  ]) {
    node(component, props)
  }

  const rejectNode = (component, props) => assert.throws(() => node(component, props), invalid)
  rejectNode('Stack', {align: 'middle'})
  rejectNode('Stack', {justify: 'around'})
  rejectNode('Stack', {wrap: 'yes'})
  rejectNode('Stack', {grow: 1})
  rejectNode('Stack', {gap: 'huge'})
  rejectNode('Stack', {padding: 'compact'})
  rejectNode('Stack', {direction: 'row', unknown: true})
  rejectNode('Grid', {columns: 0})
  rejectNode('Grid', {columns: 13})
  rejectNode('Grid', {columns: 3, align: 'top'})
  rejectNode('Grid', {minColumnWidth: 79})
  rejectNode('Grid', {minColumnWidth: 601})
  rejectNode('Grid', {minColumnWidth: 180, align: 'middle'})
  rejectNode('Text', {value: 'x', tone: 'muted'})
  rejectNode('Text', {value: 'x', lines: 0})
  rejectNode('Text', {value: 'x', lines: 9})
  rejectNode('Text', {value: 'x', variant: 'secondary'})
  rejectNode('Text', {value: 'x', weight: 'heavy'})
  rejectNode('Text', {value: 'x', align: 'justify'})
  rejectNode('Text', {value: 'x', nowrap: 'true'})
  rejectNode('Text', {value: 'x', headingLevel: 1})
  rejectNode('Text', {value: 'x', headingLevel: 5})
  rejectNode('Text', {value: 'x', semantic: 'date'})
  rejectNode('Text', {value: 'x', accessibleLabel: ''})
  rejectNode('Text', {value: 'x', accessibleLabel: '说'.repeat(513)})
  rejectNode('Text', {value: 'x', unknown: true})
  rejectNode('Divider', {orientation: 'diagonal'})
  rejectNode('Divider', {unknown: true})
  rejectNode('Surface', {variant: 'glass'})
  rejectNode('Surface', {padding: 'huge'})
  rejectNode('Surface', {variant: 'card', unknown: true})
  rejectNode('Notice', {})
  rejectNode('Notice', {tone: 'neutral'})
  rejectNode('Notice', {tone: 'info', title: ''})
  rejectNode('Notice', {tone: 'info', message: ''})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'plugin'}})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'other', id: 'x'}})
  rejectNode('Notice', {tone: 'info', unknown: true})
  rejectNode('Badge', {})
  rejectNode('Badge', {label: ''})
  rejectNode('Badge', {label: '新', tone: 'brand'})
  rejectNode('Badge', {label: '新', variant: 'ghost'})
  rejectNode('Badge', {label: '新', icon: {kind: 'host'}})
  rejectNode('Badge', {label: '新', unknown: true})
  rejectNode('Icon', {})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, label: ''})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, label: '标'.repeat(161)})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, size: 'xlarge'})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, tone: 'neutral'})
  rejectNode('Icon', {icon: {kind: 'host', id: 'play'}, unknown: true})
  rejectNode('Icon', {icon: {kind: 'host', id: 'calendar'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'more'}})
  rejectNode('Badge', {label: '新', icon: {kind: 'host', id: 'list'}})
  rejectNode('Notice', {tone: 'info', icon: {kind: 'host', id: 'close'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'theme-system'}})
  rejectNode('Icon', {icon: {kind: 'host', id: 'folder-pattern-1'}})
})

test('only host controlled sources, component properties and events cross the bridge', () => {
  const reject = (type, value) => assert.throws(() => validateProtocolPayload(type, value), invalid)
  reject('ResolveResult', {kind: 'source', source: {provider: 'bilibili', url: 'https://example.test/track'}})
  reject('ResolveResult', {kind: 'candidates', items: [{kind: 'track', track: 'ref', url: 'https://example.test/track'}]})
  reject('BrowseResult', {...examples.BrowseResult, items: Array(limits.pageEntries + 1).fill(examples.BrowseResult.items[0])})
  reject('StandardNode', {component: 'Text', props: {value: 'abc', style: 'color:red'}})
  reject('StandardNode', {component: 'Button', props: {label: 'abc', onClick: 'run()'}})
  validateProtocolPayload('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'above'}})
  reject('StandardNode', {component: 'Input', props: {label: '搜索', value: '', labelPosition: 'inline'}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {columns: 3}})
  validateProtocolPayload('StandardNode', {component: 'Grid', props: {minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {columns: 3, minColumnWidth: 180}})
  reject('StandardNode', {component: 'Grid', props: {}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 79}})
  reject('StandardNode', {component: 'Grid', props: {minColumnWidth: 601}})
  reject('StandardNode', {component: 'iframe', props: {}})
  reject('StandardBatch', {...examples.StandardBatch, changes: [{kind: 'remove', node: 0}]})
  reject('QueueEntry', {...examples.QueueEntries.items[0], status: 'ready'})
  reject('QueueEntry', {...examples.QueueEntries.items[0], track: 'ref'})
  reject('constructor', {})
})
test('list playback, read and queue editing use independent permissions and revisions', () => {
  const play = examples.PlayListRequest
  const edit = {revision: 'r1', edit: examples.QueueEntryEdit}
  for (const [method, args, name] of [
    ['player.playList', [play], 'player.control'],
    ['player.getQueueEntries', [], 'player.read'],
    ['player.editQueue', [edit], 'player.queue.write']
  ]) {
    validateArgs(method, args)
    assert.deepEqual(permissionsForCall(method, args), [name])
  }
  assert.throws(() => validateArgs('player.playList', [{snapshot: 's'}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{edit: edit.edit}]), invalid)
  assert.throws(() => validateArgs('player.editQueue', [{...edit, edit: {kind: 'addList', snapshot: 's'}}]), invalid)
})
test('new projects must use supported slots even when old archives are readable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bm-icon-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const legacy = manifestCases.filter(item => item.legacyHostIcon)
  assert.ok(legacy.length >= 4)
  for (const {manifest, legacyHostIcon} of legacy) {
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await assert.rejects(readProjectManifest(dir), {...invalid, message: 'Unknown host icon slot: ' + legacyHostIcon})
  }
})
for (const {id, manifest, error} of manifestCases) {
  test('shared manifest and archive case ' + id, () => {
    if (error === 'invalid_argument') assert.throws(() => validateManifest(manifest), invalid)
    else assert.equal(validateManifest(manifest), manifest)
    const files = Object.entries({'manifest.json': JSON.stringify(manifest), ...resources}).map(([key, content]) => [key, Buffer.from(content)])
    if (error) {
      assert.throws(() => buildPluginArchive(files), error === 'invalid_argument' ? invalid : /Missing plugin package resource|Unknown vector icon/)
      return
    }
    assert.deepEqual(readPluginArchive(buildPluginArchive(files)).manifest, manifest)
    if (id === 'standard') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js'])
    if (id === 'mixed') assert.deepEqual(manifestResources(manifest), ['code/main.js', 'code/ui.js', 'views/home.html'])
  })
}

test('batch bytes include UTF-8 expansion, and list identity follows occurrences', () => {
  const change = {kind: 'text', node: 1, value: '歌'.repeat(4000)}
  assert.throws(() => validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(6).fill(change)}), {code: 'limit_exceeded'})
  validateProtocolPayload('StandardBatch', {...examples.StandardBatch, changes: Array(5).fill(change)})
  const item = examples.BrowseResult.items[0]
  const page = {...examples.BrowseResult, items: [item, {...item, sourceEntryId: 'row-8'}]}
  assert.throws(() => validateProtocolPayload('BrowseResult', page), invalid)
  validateProtocolPayload('BrowseResult', {...page, total: 2})
  assert.throws(() => validateProtocolPayload('BrowseResult', {...page, total: 2, items: [item, item]}), invalid)
})
