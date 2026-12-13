import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {h} from 'preact'
import {components, preactView} from '@bilimusic/plugin-ui/preact'
import {loadComponent} from './helpers/component-fixture.mjs'

const {Button, Stack} = components

const require = createRequire(import.meta.url)
function create(initial) {
  let state = initial()
  const hook = selector => (selector ? selector(state) : state)
  hook.getState = () => state
  hook.setState = next => {
    state = {...state, ...(typeof next === 'function' ? next(state) : next)}
  }
  hook.subscribe = () => () => {}
  return hook
}

const {StandardPage} = await loadComponent('src/features/plugins/standardPages.ts', {
  react: require('react'),
  zustand: {create},
  '@tauri-apps/api/core': {invoke: async () => assert.fail('the tree is driven directly')},
  '../../shared/randomUuid': {requireRandomUuid: () => '11111111-1111-4111-8111-111111111111'},
  './embeddedView': {
    beginEmbeddedView: () => () => true,
    forgetEmbeddedView: () => {},
    useEmbeddedExtensionView: {getState: () => ({current: undefined})}
  },
  './context': {
    failure: (code, message) => {
      throw Object.assign(new Error(message), {code})
    }
  },
  './contentProviders': {}
})

function page(components) {
  const controller = new AbortController()
  const manifest = {id: 'test.standard', version: '1.0.0'}
  const session = {
    manifest,
    instance: 'instance',
    signal: controller.signal,
    grants: [],
    check() {},
    closeView() {},
    artworkSource() {}
  }
  const declaration = {id: 'daily', title: '每日推荐', renderer: 'standard', registration: 'daily', uiEntry: 'ui.js', components}
  return new StandardPage(session, declaration, {manifest}, {})
}

const view = preactView(() => h(Stack, null, h(Button, {label: '刷新'})))

test('an undeclared component rejects the page with its name, view and plugin', async () => {
  const target = page(['Stack'])
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args)
  try {
    const ui = await view(target.id, undefined)
    const reply = target.runtime.tree.receive(await ui({kind: 'open'}))
    assert.equal(reply.kind, 'resync')
    assert.match(target.runtime.tree.failure.message, /Button 未在 manifest\.components 中声明（视图 daily）/)
  } finally {
    console.warn = warn
  }
  assert.deepEqual(warnings, [['BiliMusic: plugin.standard.undeclared_component', {plugin: 'test.standard', version: '1.0.0', viewId: 'daily', component: 'Button'}]])
})

test('a declared component set accepts the same tree', async () => {
  const target = page(['Stack', 'Button'])
  const ui = await view(target.id, undefined)
  assert.equal(target.runtime.tree.receive(await ui({kind: 'open'})).kind, 'ack')
  assert.equal(target.runtime.tree.failure, undefined)
})
