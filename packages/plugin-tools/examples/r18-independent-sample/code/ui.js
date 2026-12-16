import {defineView, element} from '@bilimusic/plugin-ui'

const fallback = {title: '独立替换样本', directory: 'r18-sample-chart', summary: '等待宿主刷新'}

export default defineView((root, initial) => {
  const render = value => {
    const state = value ?? initial ?? fallback
    const heading = element('Text', {value: state.title})
    const summary = element('Text', {value: state.summary ?? '', tone: 'secondary'})
    const refresh = element('Button', {label: '刷新榜单', onPress: () => ({action: 'refresh'})})
    const play = element('Button', {label: '播放第一首', tone: 'primary', onPress: () => ({action: 'play'})})
    const list = element('TrackList', {
      snapshot: state.directory ?? fallback.directory,
      ranked: true,
      onPress: id => ({action: 'play', payload: id})
    })
    root.replaceChildren(
      element('Stack', {direction: 'column', gap: 'small', padding: 'medium'}, heading, summary, refresh, play, list)
    )
  }
  render(initial ?? fallback)
  return {update: value => render(value ?? initial ?? fallback)}
})
