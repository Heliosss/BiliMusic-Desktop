import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {JSDOM} from 'jsdom'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = new JSDOM('<!doctype html><html><body></body></html>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'localStorage', 'Event']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const require = createRequire(import.meta.url)
const React = require('react')
const {render, cleanup, act} = require('@testing-library/react')
const calls = []
const platform = {isAndroid: true, isIOS: false, isOHOS: false}
const {keepAwakePreference, setKeepAwakePreference, lyricsKeepAwakeActive, useKeepScreenAwake, KEEP_AWAKE_STORAGE_KEY} = await loadComponent('src/features/player/keepAwake.ts', {
  react: React,
  '../../services/platform': platform,
  './mobileAudio': {controlMobileAudio: async (...args) => calls.push(args)}
})
const {KeepAwakeSettings} = await loadComponent('src/features/settings/KeepAwakeSettings.tsx', {
  react: React,
  '../../shared/icons': {Sun: () => null},
  '../player/keepAwake': await loadComponent('src/features/player/keepAwake.ts', {
    react: React,
    '../../services/platform': platform,
    './mobileAudio': {controlMobileAudio: async (...args) => calls.push(args)}
  })
})
let visibility = 'visible'
Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visibility})
function Probe({active}) {
  useKeepScreenAwake(active)
  return null
}
test.afterEach(() => {
  cleanup()
  localStorage.clear()
  calls.length = 0
  visibility = 'visible'
})
test.after(() => dom.window.close())

test('screen awake defaults on, follows the lyrics surface and visibility, and always releases the native flag', async () => {
  assert.equal(keepAwakePreference(), true)
  const view = render(React.createElement(Probe, {active: false}))
  assert.deepEqual(calls, [], 'closed lyrics surface does not request keep-awake')
  view.rerender(React.createElement(Probe, {active: true}))
  assert.deepEqual(calls, [['keepAwake', 1]])
  await act(async () => setKeepAwakePreference(false))
  assert.equal(localStorage.getItem(KEEP_AWAKE_STORAGE_KEY), 'false')
  assert.deepEqual(calls.at(-1), ['keepAwake', 0])
  await act(async () => setKeepAwakePreference(true))
  assert.deepEqual(calls.at(-1), ['keepAwake', 1])
  await act(async () => {
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.deepEqual(calls.at(-1), ['keepAwake', 0], 'backgrounding the app releases the display')
  await act(async () => {
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.deepEqual(calls.at(-1), ['keepAwake', 1])
  await act(async () => window.dispatchEvent(new Event('pagehide')))
  assert.deepEqual(calls.at(-1), ['keepAwake', 0], 'pagehide releases the display')
  await act(async () => window.dispatchEvent(new Event('pageshow')))
  assert.deepEqual(calls.at(-1), ['keepAwake', 1])
  await act(async () => view.unmount())
  assert.deepEqual(calls.at(-1), ['keepAwake', 0], 'closing the player releases the native idle timer')
})

test('only keeps the display awake while the lyrics page is open and playback is actively playing', async () => {
  for (const status of ['idle', 'resolving', 'buffering', 'paused', 'error']) assert.equal(lyricsKeepAwakeActive(true, status), false, status)
  assert.equal(lyricsKeepAwakeActive(true, 'playing'), true)
  assert.equal(lyricsKeepAwakeActive(false, 'playing'), false)
  const view = render(React.createElement(Probe, {active: lyricsKeepAwakeActive(true, 'paused')}))
  assert.deepEqual(calls, [], 'an opened lyrics page with paused playback must not hold the screen')
  view.rerender(React.createElement(Probe, {active: lyricsKeepAwakeActive(true, 'playing')}))
  assert.deepEqual(calls, [['keepAwake', 1]])
  view.rerender(React.createElement(Probe, {active: lyricsKeepAwakeActive(true, 'paused')}))
  assert.deepEqual(calls.at(-1), ['keepAwake', 0], 'pausing playback releases the native keep-awake flag')
  view.rerender(React.createElement(Probe, {active: lyricsKeepAwakeActive(true, 'playing')}))
  assert.deepEqual(calls.at(-1), ['keepAwake', 1])
  view.rerender(React.createElement(Probe, {active: lyricsKeepAwakeActive(false, 'playing')}))
  assert.deepEqual(calls.at(-1), ['keepAwake', 0], 'closing lyrics while playback continues releases the native keep-awake flag')
})

test('the playback settings switch reflects and persists the keep-awake preference', async () => {
  const view = render(React.createElement(KeepAwakeSettings))
  const toggle = view.getByRole('switch', {name: '播放页面保持亮屏'})
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  await act(async () => toggle.click())
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(localStorage.getItem(KEEP_AWAKE_STORAGE_KEY), 'false')
  assert.equal(keepAwakePreference(), false)
})
