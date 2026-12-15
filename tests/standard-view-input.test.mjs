import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, within} = require('@testing-library/react')

const {StandardView} = await loadComponent('src/features/plugins/StandardView.tsx', {
  react: require('react'),
  './standardPages': {useStandardPages: () => [], isDetailHeader: () => false},
  './ContentList': {ContentList: () => null},
  '../../shared/ActionMenu': {ActionMenu: () => null},
  '../../shared/ListBackToTop': {ListBackToTop: () => createElement('button', {'data-back-to-top': 'true'})},
  '../../shared/ListSkeleton': {ListSkeleton: () => null},
  '../../shared/Artwork': {Artwork: () => null},
  '../../shared/icons': {ResourceIcon: () => null},
  '../../shared/useStickyState': {useStickyState: () => true},
  './standard.module.css': {__esModule: true, default: new Proxy({}, {get: (_, name) => String(name)})}
})

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function page(props) {
  const roots = [1]
  const row = {children: [], actions: {}}
  const model = {component: 'Input', props}
  return {
    id: 1,
    declaration: {id: 'input', title: '输入测试', renderer: 'standard', registration: 'view'},
    inputKey: id => id,
    memory: {input: new Map()},
    status: () => ({loading: false, error: false}),
    event: async () => {},
    runtime: {
      tree: {
        roots,
        subscribe: () => () => {},
        row: () => row,
        model: () => model
      }
    }
  }
}

test('labelPosition above renders a visible label tied to the input', () => {
  const view = render(createElement(StandardView, {page: page({label: '搜索歌曲', value: '', labelPosition: 'above'})}))
  const input = view.getByLabelText('搜索歌曲')
  const field = input.closest('label')
  assert.ok(field, 'input is wrapped in its label element')
  assert.match(field.textContent, /搜索歌曲/)
  assert.equal(field.querySelector('input'), input)
  assert.equal(input.hasAttribute('aria-label'), false, 'the label element provides the accessible name')
})

test('the default keeps the label accessible without rendering it', () => {
  const view = render(createElement(StandardView, {page: page({label: '搜索歌曲', value: ''})}))
  const input = view.getByLabelText('搜索歌曲')
  assert.equal(input.closest('label'), null)
  assert.equal(within(view.container).queryByText('搜索歌曲'), null)
  assert.ok(view.container.querySelector('[data-back-to-top="true"]'))
})

test('leading search row and tabs group into a sticky header before the list', () => {
  const models = {
    1: {component: 'Stack', props: {direction: 'row', gap: 'small'}},
    2: {component: 'Input', props: {label: '搜索榜单', value: ''}},
    3: {component: 'Tabs', props: {items: [{id: 'artists', label: '歌手'}], selected: 'artists'}},
    4: {component: 'TrackList', props: {snapshot: 'issue:chart:artists'}}
  }
  const rows = {
    1: {children: [2], actions: {}},
    2: {children: [], actions: {}},
    3: {children: [], actions: {}},
    4: {children: [], actions: {}}
  }
  const stickyPage = {
    id: 2,
    declaration: {id: 'board', title: '音乐榜', renderer: 'standard', registration: 'board'},
    inputKey: id => id,
    memory: {input: new Map()},
    status: () => ({loading: false, error: false, route: 'main'}),
    event: async () => {},
    runtime: {
      tree: {
        roots: [1, 3, 4],
        subscribe: () => () => {},
        row: id => rows[id],
        model: id => models[id]
      }
    }
  }
  const view = render(createElement(StandardView, {page: stickyPage}))
  const sticky = view.container.querySelector('.standard-sticky-header')
  assert.ok(sticky, 'tabs and leading search bar are wrapped in standard-sticky-header')
  assert.ok(sticky.querySelector('input'))
  assert.ok(sticky.querySelector('[role="group"]'))
})
