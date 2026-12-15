import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {JSDOM} from 'jsdom'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = new JSDOM('<!doctype html>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'localStorage', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
localStorage.setItem('bilimusic-floating-lyrics-style-v1', JSON.stringify({fontSize: 48, language: 'bilingual'}))

const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, within} = require('@testing-library/react')
let capability
const {FloatingLyricsSettings} = await loadComponent('src/features/settings/FloatingLyricsSettings.tsx', {
  react: require('react'),
  '../../services/floatingLyrics': {
    floatingCapability: async () => capability,
    setFloatingLyrics: async () => {},
    useFloatingLyrics: () => ({enabled: false, busy: false, error: ''})
  },
  '../../services/platform': {isMobile: true, isAndroid: true, isOHOS: false},
  '../../services/desktopApi': {commandErrorMessage: String}
})

const {FloatingCenteredLines} = await loadComponent('src/features/lyrics/FloatingCenteredLines.tsx', {react: require('react')})

test.afterEach(cleanup)
test.after(() => dom.window.close())

async function open(support) {
  capability = {supported: true, enabled: false, ...support}
  const view = render(createElement(FloatingLyricsSettings))
  view.container.querySelector('details').open = true
  await view.findByLabelText('悬浮歌词样式预览')
  return view
}

test('preview and palette precede language, alignment and size, with lock controls below', async () => {
  const view = await open()
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  const preview = within(top).getByLabelText('悬浮歌词样式预览')
  assert.equal(top.firstElementChild, preview)
  assert.equal(preview.style.getPropertyValue('--preview-font-size'), '48px')
  assert.equal(preview.querySelectorAll('.floating-lyric-viewport').length, 2)
  assert(within(top).getByRole('group', {name: '歌词配色'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '悬浮歌词语言'}))
  assert(within(bottom.firstElementChild).getByRole('group', {name: '歌词对齐'}))
  assert.equal(within(bottom.lastElementChild).getByRole('slider', {name: '悬浮歌词字号'}).value, '48')
  const lock = view.getByRole('checkbox', {name: '锁定悬浮歌词位置'})
  assert(bottom.compareDocumentPosition(lock) & window.Node.DOCUMENT_POSITION_FOLLOWING)
})

test('system-disabled colors leave one preview in the first row', async () => {
  const view = await open({colorSupported: false, lockSupported: false})
  const [top, bottom] = view.container.querySelectorAll('.floating-settings-row')
  assert.equal(top.children.length, 1)
  assert.equal(top.firstElementChild, view.getByLabelText('悬浮歌词样式预览'))
  assert.equal(view.queryByRole('group', {name: '歌词配色'}), null)
  assert(within(bottom).getByRole('slider', {name: '悬浮歌词字号'}))
  assert.equal(view.queryByRole('checkbox', {name: '锁定悬浮歌词位置'}), null)
})

test('a finished long scrolling sentence stays highlighted beside the final active short row', () => {
  const widths = new Map([
    ['一句远超窗口宽度的长歌词', 300],
    ['收尾短句', 50]
  ])
  const element = dom.window.Element.prototype
  const clientWidth = Object.getOwnPropertyDescriptor(dom.window.HTMLElement.prototype, 'clientWidth')
  const bounds = Object.getOwnPropertyDescriptor(element, 'getBoundingClientRect')
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {configurable: true, get: () => 200})
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return {width: widths.get(this.textContent) ?? 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {}}
    }
  })
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  try {
    const lines = [
      {timeMs: 0, text: '一句远超窗口宽度的长歌词'},
      {timeMs: 1000, text: '收尾短句'}
    ]
    const view = render(createElement(FloatingCenteredLines, {lines, timeMs: 2500, fontSize: 28, identityPrefix: 'flow', className: 'floating-lyric-lines'}))
    const scrolling = view.container.querySelector('[data-slot="0"]')
    assert.ok(scrolling?.querySelector('.floating-lyric-viewport'), 'the finished long sentence remains in the scrolling context row')
    assert.match(scrolling.className, /\bcurrent\b/, 'the finished scrolling sentence keeps its sung highlight')
    assert.match(view.container.querySelector('[data-slot="1"]').className, /\bcurrent\b/, 'the final short sentence is active')
  } finally {
    if (clientWidth) Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', clientWidth)
    else delete dom.window.HTMLElement.prototype.clientWidth
    if (bounds) Object.defineProperty(element, 'getBoundingClientRect', bounds)
    else delete element.getBoundingClientRect
    delete globalThis.getComputedStyle
  }
})

test('centered lyrics reuse geometry across clock frames but refresh timings, text and font size', t => {
  const element = dom.window.Element.prototype
  const clientWidth = Object.getOwnPropertyDescriptor(element, 'clientWidth')
  let reads = 0
  let width = 200
  let resize
  const previousObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(callback) {
      resize = callback
    }
    observe() {}
    disconnect() {}
  }
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
  Object.defineProperty(element, 'clientWidth', {configurable: true, get: () => width})
  t.after(() => {
    Object.defineProperty(element, 'clientWidth', clientWidth)
    globalThis.ResizeObserver = previousObserver
    delete globalThis.getComputedStyle
  })
  t.mock.method(element, 'getBoundingClientRect', function () {
    if (this.closest('.floating-flow-measure')) reads++
    return {width: 60}
  })
  const frame = (start, fontSize = 28, single = false) =>
    createElement(FloatingCenteredLines, {
      lines: single
        ? [{text: '新歌', timeMs: 0}]
        : [
            {text: '早晨', timeMs: 0},
            {text: '日落', timeMs: start}
          ],
      fontSize,
      timeMs: 500,
      identityPrefix: 'player',
      className: 'floating-lyric-lines'
    })
  const view = render(frame(1000))
  const active = () => view.container.querySelector('.floating-flow-segment.current')?.textContent
  assert.equal(active(), '早晨')
  for (let n = 0; n < 10; n++) view.rerender(frame(300))
  assert.equal(active(), '日落')
  assert.equal(reads, 2)
  width = 100
  require('@testing-library/react').act(() => resize())
  assert.equal(view.container.querySelectorAll('[data-flow-row]').length, 2)
  assert.equal(reads, 2)
  view.rerender(frame(300, 32))
  assert.equal(reads, 4)
  view.rerender(frame(300, 32, true))
  assert.equal(active(), '新歌')
  assert.equal(reads, 5)
})
