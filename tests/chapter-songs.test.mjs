import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const {outputFiles} = await build({entryPoints: ['src/domain/chapterSongs.ts'], bundle: true, format: 'esm', write: false})
const {chapterPlayback, chapterLength, chapterRawLyricLines, boundSong, songDraft, parentVideoArtist, applyChapterLyrics, replaceChapterSong} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const list = [
  {startMs: 30000, title: '遇见 - 孙燕姿'},
  {startMs: 260000, title: '开场', endMs: 275000}
]
test('match queries use the chapter title and segment duration, not the compilation', () => {
  const draft = songDraft(list[0], true)
  assert.deepEqual([draft.title, draft.artist], ['遇见', '孙燕姿'])
  assert.equal(chapterLength(list, 0, 500), 230)
  assert.equal(chapterLength(list, 1, 500), 15)
  assert.equal(chapterLength(list, 1, 270), 10)
})
test('parent BV title is only used as fallback when chapter title has no artist', () => {
  // Chapter already has an artist: parent BV title must NOT interfere.
  const explicit = songDraft(list[0], false, undefined, '【周杰伦】经典20首合集')
  assert.deepEqual([explicit.title, explicit.artist], ['遇见', '孙燕姿'])
  // Bare chapter title under single-artist BV title disambiguates same-name songs (e.g. BY2 vs S.H.E 《爱上你》).
  const disambiguated = songDraft({startMs: 0, title: '03 爱上你'}, false, undefined, '【BY2】青春回忆杀！经典必听15首连播')
  assert.deepEqual([disambiguated.title, disambiguated.artist], ['爱上你', 'By2'])
  // Chapter has only an unrecognized song name + single-artist compilation BV title: fallback extracts the single artist.
  const singleArtistFallback = songDraft({startMs: 0, title: '01 未收录测试曲'}, false, undefined, '【林俊杰】经典20首连播 无损纯享')
  assert.deepEqual([singleArtistFallback.title, singleArtistFallback.artist], ['未收录测试曲', '林俊杰'])
  // Multi-artist compilation BV title must NOT guess an artist, while hot-song fallback still works.
  assert.equal(parentVideoArtist('华语神曲串烧 周杰伦/林俊杰/邓紫棋'), '')
  const multiArtistHot = songDraft({startMs: 0, title: '01 凑热闹'}, false, undefined, '华语神曲串烧 周杰伦/林俊杰/邓紫棋')
  assert.deepEqual([multiArtistHot.title, multiArtistHot.artist], ['凑热闹', 'By2'])
  const multiArtist = songDraft({startMs: 0, title: '01 未收录测试曲'}, false, undefined, '华语神曲串烧 周杰伦/林俊杰/邓紫棋')
  assert.equal(multiArtist.artist, '')
})
test('edits isolate original and custom sources; ambiguous moves do not inherit lyrics', () => {
  const custom = songDraft(list[0], false)
  const official = songDraft(list[0], true)
  const moved = [{...list[0], startMs: 31000}]
  assert.equal(boundSong([custom, official], moved, 0, true), official)
  assert.equal(boundSong([custom], moved, 0, true), undefined)
  assert.equal(boundSong([custom], [...moved, list[0]], 0, false), undefined)
  assert.equal(boundSong([custom], [{...list[0], title: '其他歌曲'}], 0, false), undefined)
  const replacement = songDraft(moved[0], false, custom)
  assert.deepEqual(replaceChapterSong([custom, official], custom, replacement, false), [official, replacement])
  assert.deepEqual(replaceChapterSong([custom, official], custom, custom, true), [official])
})
test('pasting a lyric leaves metadata untouched, matching can adopt a candidate', () => {
  const draft = songDraft(list[1], false)
  const candidate = {syncedLyrics: '[00:01.00]第一句', translatedLyrics: '[00:01.00]one', trackName: '序曲', artistName: '歌手'}
  assert.equal(applyChapterLyrics(draft, candidate, false).title, '开场')
  const applied = applyChapterLyrics(draft, candidate, true)
  assert.equal(applied.title, '序曲')
  assert.equal(applied.translation, candidate.translatedLyrics)
  assert.throws(() => applyChapterLyrics(draft, {}, true))
  assert.equal(draft.lyrics, '')
})

test('chapter lyrics seek on the video clock, apply bias once and stop at the next marker', () => {
  const song = {...songDraft(list[0], false), lyrics: '[00:00.00]开头\n[00:05.00]第二行\n[03:49.50]越界', translation: '[00:05.00]second', biasMs: 500}
  const result = chapterPlayback([song], list, 0, false, 500)
  assert.equal(result.timed, true)
  assert.deepEqual(
    result.lines.map(l => l.timeMs),
    [30500, 35500]
  )
  assert.equal(result.lines[1].translation, 'second')
  assert.equal(chapterPlayback([{...song, biasMs: -1000}], list, 0, false, 500).lines[0].timeMs, 30000)
  for (const index of [-1, 1]) assert.equal(chapterPlayback([song], list, index, false, 500), undefined)
  assert.equal(chapterPlayback([song], list, 0, true, 500), undefined)
})
test('a plain lyric stays untimed and a metadata-only chapter does not reuse the compilation lyric', () => {
  const song = songDraft(list[1], true)
  assert.deepEqual(chapterPlayback([song], list, 1, true, 500).lines, [])
  const plain = chapterPlayback([{...song, lyrics: '第一行\n第二行'}], list, 1, true, 500)
  assert.equal(plain.timed, false)
  assert.deepEqual(
    plain.lines.map(l => l.text),
    ['第一行', '第二行']
  )
  assert.deepEqual(chapterRawLyricLines({...song, lyrics: '第一行\n第二行'}), [])
  const raw = chapterRawLyricLines({...song, lyrics: '[00:05.00]主歌第一句', translation: '[00:05.00]verse one', biasMs: 9000})
  assert.equal(raw.length, 1)
  assert.equal(raw[0].timeMs, 5000)
  assert.equal(raw[0].translation, 'verse one')
})
