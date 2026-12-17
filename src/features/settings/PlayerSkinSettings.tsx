import {Disc} from '../../shared/icons'
import {isMobile} from '../../services/platform'
import {SettingsDisclosure} from './SettingsDisclosure'
import {playerSkins, usePlayerSkin, type PlayerSkin} from '../player/skins/playerSkin'

export function PlayerSkinSettings() {
  const {skin, select} = usePlayerSkin()
  const label = isMobile ? '播放页主题' : '迷你播放器主题'
  return (
    <SettingsDisclosure icon={<Disc aria-hidden="true" />} title={label} description={playerSkins[skin]}>
      <div className="theme-options skin-options" role="group" aria-label={label}>
        {(Object.keys(playerSkins) as PlayerSkin[]).map(id => (
          <button key={id} type="button" className={id === skin ? 'selected' : undefined} aria-pressed={id === skin} onClick={() => select(id)}>
            {id !== 'default' && <i aria-hidden="true" data-skin={id} />}
            <span>{playerSkins[id]}</span>
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{isMobile ? '点开底部播放栏，沿转盘滑动调节音量，按中心键切换歌词。' : '打开置顶迷你播放器，点右侧箭头展开转盘。'}</p>
    </SettingsDisclosure>
  )
}
