import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
async function moduleAt(path) {
  const result = await build({entryPoints: [path], bundle: true, write: false, format: 'esm', platform: 'node'})
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}
const {createLyricClock} = await moduleAt('src/features/lyrics/lyricClock.ts')
test('lyric rendering interpolates between samples without recoiling at each message', () => {
  const clock = createLyricClock()
  clock.update({id: 'a', position: 10, playing: true, rate: 1}, 0)
  assert.equal(clock.position(100), 10, 'playing intention alone cannot advance lyrics')
  clock.update({id: 'a', position: 10.25, playing: true, rate: 1}, 250)
  const before = clock.position(499)
  assert.equal(before, 10.499)
  clock.update({id: 'a', position: 10.48, playing: true, rate: 1}, 500)
  assert.ok(clock.position(500) >= before, 'small media quantization does not move the highlight backwards')
  const values = Array.from({length: 8}, (_, i) => clock.position(500 + i * 16.667))
  assert.equal(new Set(values).size, 8)
  assert.ok(clock.position(5000) < 11.3, 'stale samples have a bounded interpolation horizon')
})
test('lyric clock follows pauses, seeks, rate changes and track changes immediately', () => {
  const clock = createLyricClock()
  clock.update({id: 'a', position: 1, playing: true, rate: 1}, 0)
  clock.update({id: 'a', position: 1.25, playing: true, rate: 1}, 250)
  clock.update({id: 'a', position: 1.3, playing: false, rate: 1}, 300)
  assert.equal(clock.position(1000), 1.3)
  clock.update({id: 'a', position: 20, playing: true, rate: 2, revision: 1}, 1100)
  assert.equal(clock.position(1150), 20)
  clock.update({id: 'a', position: 20.5, playing: true, rate: 2, revision: 1}, 1350)
  assert.equal(clock.position(1450), 20.7)
  clock.update({id: 'a', position: 5, playing: true, rate: 1, revision: 2}, 1500)
  assert.equal(clock.position(1550), 5)
  clock.update({id: 'b', position: 0, playing: true, rate: 1}, 1600)
  assert.equal(clock.position(1650), 0)
})
const {wordProgress} = await moduleAt('src/features/lyrics/WordLyric.tsx')
test('word fill uses fractional frame positions and remains filled after a word ends', () => {
  assert.equal(wordProgress(1000, 1200, 900), '0%')
  assert.equal(wordProgress(1000, 1200, 1050), '25%')
  assert.equal(wordProgress(1000, 1200, 1066), '33%')
  assert.equal(wordProgress(1000, 1200, 1300), '100%')
})
globalThis.window = {addEventListener() {}}
const {readFloatingPreferences} = await moduleAt('src/services/floatingLyricsPreferences.ts')
test('existing lyric settings migrate with colors and invalid color input falls back safely', () => {
  assert.deepEqual(readFloatingPreferences('{"fontSize":32,"locked":true}'), {fontSize: 32, locked: true, showUnlockButton: true, activeColor: '#b4f3e9', inactiveColor: '#91a6b5', alignment: 'edges', language: 'original'})
  const value = readFloatingPreferences('{"fontSize":100,"activeColor":"#AABBCC","inactiveColor":"url(x)"}')
  assert.equal(value.fontSize, 48)
  assert.equal(value.activeColor, '#aabbcc')
  assert.equal(value.inactiveColor, '#91a6b5')
})
const {centeredLyricOffset, effectiveFloatingLanguage, floatingDisplaySlots, floatingCenteredSlots, packFloatingCenteredRows, hasLyricTranslation} = await moduleAt('src/domain/lyricTimeline.ts')
test('saved bilingual or translation preference keeps original slots when the track has no translation', () => {
  const lines = [
    {timeMs: 1000, text: '第一行', translation: ' '},
    {timeMs: 2000, text: '第二行'}
  ]
  assert.equal(hasLyricTranslation(lines), false)
  for (const mode of ['translation', 'bilingual']) {
    assert.equal(effectiveFloatingLanguage(lines, mode), 'original')
    assert.deepEqual(floatingDisplaySlots(lines, 1500, false, mode), floatingDisplaySlots(lines, 1500, false, 'original'))
  }
  const translated = [...lines, {timeMs: 3000, text: '第三行', translation: 'Third line'}]
  assert.equal(hasLyricTranslation(translated), true)
  assert.equal(effectiveFloatingLanguage(translated, 'translation'), 'translation')
  assert.equal(effectiveFloatingLanguage(translated, 'bilingual'), 'bilingual')
  assert.equal(effectiveFloatingLanguage(translated, 'original'), 'original')
})
test('floating translations follow the same line without inheriting original word timings', () => {
  const lyrics = [
    {timeMs: 1000, text: '原文', translation: 'Translation', words: [{text: '原文', startTimeMs: 1000, endTimeMs: 1800}]},
    {timeMs: 2000, text: '下一行'}
  ]
  assert.deepEqual(
    floatingDisplaySlots(lyrics, 1100, false, 'bilingual').map(slot => [slot.line?.text, slot.active]),
    [
      ['原文', true],
      ['Translation', false]
    ]
  )
  assert.equal(floatingDisplaySlots(lyrics, 1100, false, 'translation')[0].line.words, undefined)
  assert.equal(floatingDisplaySlots(lyrics, 2100, false, 'translation')[1].line.text, '下一行')
  assert.equal(floatingDisplaySlots(lyrics, 2100, false, 'bilingual')[1].line, undefined)
  assert.equal(readFloatingPreferences('{"language":"bilingual"}').language, 'bilingual')
})
test('centered floating lyrics use the other half as needed before marquee scrolling', () => {
  assert.equal(readFloatingPreferences('{"alignment":"center"}').alignment, 'center')
  assert.equal(centeredLyricOffset(0, 400, 80), 112)
  assert.equal(centeredLyricOffset(1, 400, 80), 208)
  assert.equal(centeredLyricOffset(0, 400, 260), 0)
  assert.equal(centeredLyricOffset(1, 400, 260), 140)
  assert.equal(centeredLyricOffset(1, 400, 450), 0)
})

test('centered floating rows pack whole short sentences up to the available width', () => {
  const rows = packFloatingCenteredRows([80, 40, 60, 300, 50], 200, 10)
  assert.deepEqual(
    rows.map(row => row.indices),
    [[0, 1, 2], [3], [4]]
  )
  assert.deepEqual(
    rows.map(row => row.scrolling),
    [false, true, false]
  )
  assert.deepEqual(
    rows.map(row => row.width),
    [200, 300, 50]
  )
  assert.deepEqual(
    packFloatingCenteredRows([80, 40, 90], 200, 10).map(row => row.indices),
    [[0, 1], [2]],
    'a sentence never splits across rows'
  )
  assert.deepEqual(
    packFloatingCenteredRows([260, 30], 200, 10).map(row => [row.indices, row.scrolling]),
    [
      [[0], true],
      [[1], false]
    ]
  )
  assert.deepEqual(packFloatingCenteredRows([], 200, 10), [])
})

test('centered floating slots keep a packed row stable and retain finished sentences', () => {
  const lines = [0, 1, 2, 3, 4].map(i => ({timeMs: i * 1000, text: `line ${i}`}))
  const widths = [80, 40, 60, 300, 50]
  const rows = packFloatingCenteredRows(widths, 200, 10)
  const at = time => floatingCenteredSlots(lines, time, false, rows)
  const state = slot => slot.segments.map(s => [s.index, s.active, s.sung])
  const before = at(-1)
  assert.deepEqual(state(before[0]), [
    [0, false, false],
    [1, false, false],
    [2, false, false]
  ])
  assert.deepEqual(state(before[1]), [[3, false, false]])
  assert.equal(before[1].scrolling, true)
  const first = at(0)
  assert.deepEqual(state(first[0]), [
    [0, true, false],
    [1, false, false],
    [2, false, false]
  ])
  const second = at(1000)
  assert.deepEqual(
    state(second[0]),
    [
      [0, false, true],
      [1, true, false],
      [2, false, false]
    ],
    'the finished sentence stays lit inside the same physical row'
  )
  assert.deepEqual(
    second[1].segments.map(s => s.index),
    [3]
  )
  const thirdSentence = at(2000)
  assert.deepEqual(
    state(thirdSentence[0]),
    [
      [0, false, true],
      [1, false, true],
      [2, true, false]
    ],
    'every sung sentence keeps its lit state'
  )
  const third = at(3000)
  assert.deepEqual(
    third[0].segments.map(s => [s.index, s.active, s.sung]),
    [[4, false, false]],
    'the next group fills the row released by the old group'
  )
  assert.deepEqual(
    third[1].segments.map(s => [s.index, s.active, s.sung]),
    [[3, true, false]],
    'the long sentence becomes active in the lower row'
  )
  assert.equal(third[1].scrolling, true)
  const fourth = at(4000)
  assert.deepEqual(
    fourth[0].segments.map(s => [s.index, s.active, s.sung]),
    [[4, true, false]]
  )
  assert.deepEqual(
    fourth[1].segments.map(s => [s.index, s.active, s.sung]),
    [[3, false, true]],
    'the previous group stays lit as context at the end'
  )
})

test('Android unlock target is visible by default and hiding it preserves the locked setting', () => {
  assert.equal(readFloatingPreferences(null).showUnlockButton, true)
  const hidden = readFloatingPreferences('{"locked":true,"showUnlockButton":false}')
  assert.equal(hidden.locked, true)
  assert.equal(hidden.showUnlockButton, false)
  assert.equal(readFloatingPreferences(JSON.stringify(hidden)).showUnlockButton, false)
})
