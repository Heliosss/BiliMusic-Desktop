import {useState} from 'react'
import {ListTree} from '../../shared/icons'
import {readListDivider, setListDivider, type ListDivider} from '../../services/listDivider'
import {SettingsDisclosure} from './SettingsDisclosure'

const labels: Record<ListDivider, string> = {on: '显示', off: '隐藏'}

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
      <p className="settings-disclosure-note">隐藏后歌曲列表与工具栏之间不再显示细线；卡片描边与播放栏顶边不受影响。</p>
    </SettingsDisclosure>
  )
}
