import {PluginError} from '@bilimusic/plugin-sdk'

export const DIRECTORY = 'r18-sample-chart'
export const LIST_REVISION = 'r18-sample-v1'

// 独立修改这份静态榜单即可验证换包后的界面与解析结果变化。
export const TRACKS = Object.freeze([
  {
    sourceEntryId: 'sample-1',
    title: '独立样本 第一首',
    artists: ['样本歌手甲'],
    artistCredit: '样本歌手甲',
    album: '独立替换样本',
    durationMs: 201000,
    rank: 1,
    playback: {kind: 'resolve', resolver: 'sources'}
  },
  {
    sourceEntryId: 'sample-2',
    title: '独立样本 第二首',
    artists: ['样本歌手乙'],
    artistCredit: '样本歌手乙',
    album: '独立替换样本',
    durationMs: 188000,
    rank: 2,
    playback: {kind: 'resolve', resolver: 'sources'}
  },
  {
    sourceEntryId: 'sample-3',
    title: '独立样本 第三首',
    artists: ['样本歌手甲', '样本歌手丙'],
    artistCredit: '样本歌手甲 / 样本歌手丙',
    album: '独立替换样本',
    durationMs: 215000,
    rank: 3,
    playback: {kind: 'resolve', resolver: 'sources'}
  }
])

const SOURCES = Object.freeze({
  'sample-1': 'BV1r18samp01',
  'sample-2': 'BV1r18samp02',
  'sample-3': 'BV1r18samp03'
})

function initialState(summary = '静态榜单已就绪') {
  return {title: '独立替换样本', directory: DIRECTORY, summary}
}

export function browse(input) {
  return {
    directory: typeof input?.directory === 'string' && input.directory ? input.directory : DIRECTORY,
    listRevision: LIST_REVISION,
    reread: true,
    total: TRACKS.length,
    items: TRACKS.map(track => ({...track, artists: [...track.artists], playback: {...track.playback}}))
  }
}

export function resolve(input) {
  const videoId = SOURCES[input?.sourceEntryId]
  if (!videoId) return {kind: 'unavailable'}
  return {kind: 'candidates', items: [{kind: 'source', source: {provider: 'bilibili', videoId, part: 1}}]}
}

export function activate(sdk) {
  sdk.commands.bind('open', () => sdk.views.open('songs', initialState()))

  sdk.views.handle('songs', {
    refresh: () => initialState(`已刷新 ${TRACKS.length} 首曲目`),
    async play(sourceEntryId) {
      const target = typeof sourceEntryId === 'string' && SOURCES[sourceEntryId] ? sourceEntryId : TRACKS[0].sourceEntryId
      const info = await sdk.host.getInfo()
      if (!info.protocols?.['player.queue-entries']) return initialState('当前宿主不支持列表播放')
      await sdk.player.playList({snapshot: DIRECTORY, sourceEntryId: target})
      return initialState(`已交给播放器：${target}`)
    }
  })

  sdk.extensions.provide({id: 'charts', contract: 'bilimusic.content.browse', version: 1}, ({method, input}) => {
    if (method === 'browse') return browse(input)
    throw new PluginError('unsupported', '独立样本只提供浏览与解析')
  })

  sdk.extensions.provide({id: 'sources', contract: 'bilimusic.content.resolve', version: 1}, ({method, input}) => {
    if (method === 'resolve') return resolve(input)
    throw new PluginError('unsupported', '独立样本只提供浏览与解析')
  })
}
