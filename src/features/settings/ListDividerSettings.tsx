import {useState} from 'react'
import {ListTree} from '../../shared/icons'
import {readListDivider, setListDivider, type ListDivider} from '../../services/listDivider'
import {SettingsDisclosure} from './SettingsDisclosure'

const labels: Record<ListDivider, string> = {on: '显示', off: '隐藏'}

/** 测试开关：列表里每首歌之间的 1px 分割线。宿主的 border 令牌写不出透明，
 * 这里用 data-list-divider 让样式层单独关掉这一条线。 */
export function ListDividerSettings() {
  const [value, setValue] = useState<ListDivider>(() => readListDivider())
  const choose = (next: ListDivider) => {
    setValue(next)
    setListDivider(next)
  }
  return (
    <SettingsDisclosure className="list-divider-setting" icon={<ListTree aria-hidden="true" />} title="列表分割线" description={`当前 ${labels[value]}`}>
      <div className="theme-options" role="group" aria-label="列表分割线">
        {(['on', 'off'] as const).map(option => (
          <button key={option} type="button" className={value === option ? 'selected' : undefined} aria-pressed={value === option} onClick={() => choose(option)}>
            <span>{labels[option]}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">关掉后歌曲之间不再有细线；卡片边与播放栏顶边不受影响。</p>
    </SettingsDisclosure>
  )
}