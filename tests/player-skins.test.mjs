import assert from 'node:assert/strict'
import test, {after} from 'node:test'
import {createElement} from 'react'
import {create} from 'zustand'
import * as query from '@tanstack/react-query'
import {loadComponent} from './helpers/component-bundle.mjs'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const dom = installDom()
const {cleanup, fireEvent, render} = await import('@testing-library/react')
const skinKey = 'bilimusic-player-skin'
const panels = []
let skipped = 0
const usePlayerStore = create(set => ({
  current: {id: 'song', title: '满船清梦', artist: '唐珙'},
  queue: [],
  status: 'playing',
  progressSeconds: 11,
  durationSeconds: 100,
  volume: 0.5,
  next: () => skipped++,
  setVolume: volume => set({volume})
}))
const mocks = {
  './playerStore': {usePlayerStore},
  '../../services/platform': {isMobile: false},
  '../../services/immersiveWindow': {setMiniPlayerPanel: async expanded => panels.push(expanded)},
  '../lyrics/useBiliSubtitles': {
    useBiliSubtitles: () => ({active: false}),
    useStoredPlaybackLyrics: () => ({
      saved: {data: {biasMs: 1500}},
      lyrics: [
        {timeMs: 9000, text: '醉后不知天在水'},
        {timeMs: 10000, text: '满船清梦压星河'}
      ]
    })
  },
  '../../shared/useMarquee': {useMarquee: () => false},
  '@tanstack/react-query': query
}
after(() => removeDom(dom))

test('six wheel skins are opt-in, persisted and safe to read after an invalid selection', async t => {
  t.after(() => localStorage.clear())
  localStorage.setItem(skinKey, 'constructor')
  const {playerSkins, readPlayerSkin, usePlayerSkin, wheelDelta} = await loadComponent('src/features/player/skins/playerSkin.ts')
  assert.equal(usePlayerSkin.getState().skin, 'default')
  assert.deepEqual(Object.keys(playerSkins), ['default', 'silver', 'eclipse', 'clear', 'vinyl', 'stardust', 'lake'])
  usePlayerSkin.getState().select('lake')
  assert.equal(readPlayerSkin(), 'lake')
  assert.ok(Math.abs(wheelDelta(Math.PI - 0.1, -Math.PI + 0.1) - 0.2) < 1e-8)
})

test('mini wheel uses saved lyric timing, shares the queue panel and collapses on Escape', async t => {
  const client = new query.QueryClient()
  t.after(() => {
    cleanup()
    client.clear()
    localStorage.clear()
  })
  localStorage.setItem(skinKey, 'lake')
  const {MiniPlayer} = await loadComponent('src/features/player/MiniPlayer.tsx', mocks)
  const view = render(createElement(query.QueryClientProvider, {client}, createElement(MiniPlayer, {onError: assert.fail, onRestore: assert.fail})))
  fireEvent.click(view.getByLabelText('展开转盘'))
  assert.equal(view.container.querySelector('.skin-lines [data-current]').textContent, '醉后不知天在水')
  fireEvent.click(view.getByLabelText('显示歌曲'))
  assert.ok(view.container.querySelector('.skin-title'))
  fireEvent.click(view.getByLabelText('播放菜单'))
  assert.ok(view.getByText('暂无歌曲'))
  assert.equal(view.container.querySelector('.skin-wheel'), null)
  fireEvent.keyDown(view.getByLabelText('迷你播放器'), {key: 'Escape'})
  assert.deepEqual(panels, [false, true, false])
})

function pointer(button, type, x, y) {
  const event = new dom.window.MouseEvent(type, {bubbles: true, button: 0, clientX: x, clientY: y})
  Object.defineProperties(event, {pointerId: {value: 1}, isPrimary: {value: true}})
  fireEvent(button, event)
}

test('dragging a quarter turn adjusts volume without skipping, and keyboard clicks still work', async t => {
  t.after(cleanup)
  const {WheelPlayer} = await loadComponent('src/features/player/WheelPlayer.tsx', mocks)
  let standard = false
  const view = render(
    createElement(WheelPlayer, {
      skin: 'lake',
      phone: {
        onClose: assert.fail,
        onStandard: () => {
          standard = true
        }
      }
    })
  )
  const next = view.getByLabelText('下一首')
  next.setPointerCapture = () => {}
  view.container.querySelector('.skin-wheel').getBoundingClientRect = () => ({left: 0, top: 0, width: 200})
  pointer(next, 'pointerdown', 180, 100)
  pointer(next, 'pointermove', 100, 180)
  pointer(next, 'pointerup', 100, 180)
  fireEvent.click(next, {detail: 1})
  assert.equal(usePlayerStore.getState().volume, 0.75)
  assert.equal(skipped, 0)
  fireEvent.click(next, {detail: 0})
  assert.equal(skipped, 1)
  fireEvent.click(view.getByLabelText('播放菜单'))
  fireEvent.click(view.getByText('打开完整播放页'))
  assert.equal(standard, true)
})
