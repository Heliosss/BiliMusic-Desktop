import {useState} from 'react'
import {ChartNoAxesColumn, ChevronRight} from '../../shared/icons'
import {ListeningStatistics} from './ListeningStatistics'
import {AccountControl} from '../account/AccountControl'
import {SettingsView} from './SettingsView'
export function MyView({onOpenExtensions, onOpenPluginSettings, loginRequested}: {readonly onOpenExtensions: () => void; readonly onOpenPluginSettings: () => void; readonly loginRequested: boolean}) {
  const [statisticsOpen, setStatisticsOpen] = useState(false)
  return (
    <section className="my-view">
      <AccountControl expanded openRequest={Number(loginRequested)} />
      <button type="button" className="settings-card settings-navigation settings-statistics-entry" data-material-role="surface" data-surface="card" onClick={() => setStatisticsOpen(true)}>
        <span className="settings-icon">
          <ChartNoAxesColumn size={20} />
        </span>
        <span>
          <strong>听歌统计</strong>
          <small>查看聆听时长、常听歌曲与聆听日历</small>
        </span>
        <ChevronRight size={18} />
      </button>
      {statisticsOpen && <ListeningStatistics onClose={() => setStatisticsOpen(false)} />}
      <SettingsView embedded onOpenExtensions={onOpenExtensions} onOpenPluginSettings={onOpenPluginSettings} />
    </section>
  )
}
