import {useState, type ReactNode} from 'react'
import {invoke, isTauri} from '@tauri-apps/api/core'
import {pluginDisplayLink, type PluginDisplay} from '../../services/pluginMarketDisplay'
import {ArrowDownToLine, Flame, Music2, Palette, Puzzle, Star} from '../../shared/icons'
import {formatPlayCount} from '../../shared/count'
import {SharedDialog} from '../../shared/SharedDialog'
import {pluginPermissionLabel, pluginPlatformLabels, type PluginEntry, type PluginPlatform, type PluginRelease, type PluginStats} from '../../services/pluginRegistry'
import {PluginIconThemeChoices} from './PluginIconThemeChoices'
import {useDesktopExtensions} from '../plugins/host'
import {SafeAreaControls} from '../plugins/SafeAreaControls'
import {themeDeclarations, requestExtensionTheme} from '../plugins/theme'
import {PluginConfiguration} from './PluginConfiguration'

const categoryIcons = {
  'theme': Palette,
  'recommendation': Music2,
  'hot-search': Flame
} as const

export function PluginCommunityLine({id, stats}: Readonly<{id: string; stats: PluginStats}>) {
  const rating = stats.ratings[id]
  const downloads = formatPlayCount(stats.counts[id] ?? 0)
  const average = rating?.count ? rating.average.toFixed(1) : undefined
  return (
    <span className="plugin-community">
      <span className="plugin-metric plugin-metric-rating" data-rated={Boolean(average)} title={average ? `平均 ${average} 分，${formatPlayCount(rating.count)} 份评分` : undefined}>
        <Star size={14} strokeWidth={1.7} aria-hidden="true" />
        {average ? (
          <>
            <b>{average}</b>
            <span>{formatPlayCount(rating.count)} 份</span>
          </>
        ) : (
          '暂无评分'
        )}
      </span>
      <span className="plugin-metric plugin-metric-downloads">
        <ArrowDownToLine size={14} strokeWidth={1.65} aria-hidden="true" />
        <b>{downloads}</b>
        <span>次下载</span>
      </span>
    </span>
  )
}

export function PluginRatingSelector({name, score, disabled, pending, onRate}: Readonly<{name: string; score: number; disabled: boolean; pending: boolean; onRate: (score: number) => void}>) {
  const [hovered, setHovered] = useState(0)
  return (
    <section className="plugin-section plugin-rating">
      <div className="plugin-rating-heading">
        <h3>我的评分</h3>
        {score > 0 && <span role="status">已评 {score} 星</span>}
      </div>
      <div className="plugin-stars" role="group" aria-label={`为${name}评分`} aria-busy={pending} onPointerLeave={() => setHovered(0)}>
        {[1, 2, 3, 4, 5].map(value => (
          <button
            key={value}
            type="button"
            title={`${value} 星`}
            aria-label={`评为 ${value} 星`}
            aria-pressed={score === value}
            data-filled={value <= (hovered || score)}
            disabled={disabled}
            onPointerEnter={event => {
              if (event.pointerType === 'mouse') setHovered(value)
            }}
            onClick={() => onRate(value)}
          >
            <Star size={20} strokeWidth={1.65} aria-hidden="true" />
          </button>
        ))}
      </div>
    </section>
  )
}

export function PluginDetails({entry, release, platform, display}: Readonly<{entry: PluginEntry; release?: PluginRelease; platform?: PluginPlatform; display?: PluginDisplay}>) {
  return (
    <>
      <PluginThemeChoices plugin={entry.id} />
      <PluginIconThemeChoices plugin={entry.id} />
      <PluginConfiguration plugin={entry.id} />
      <SafeAreaControls plugin={entry.id} />
      {entry.screenshots.length > 0 && <PluginScreenshots entry={entry} />}
      {display && <PluginContacts display={display} />}
      {release && release.changelog.length > 0 && (
        <section className="plugin-section plugin-changes">
          <h3>更新记录</h3>
          <div className="plugin-release-note">
            <strong>{release.version}</strong>
            <ul>
              {release.changelog.map((change, index) => (
                <li key={index}>{change}</li>
              ))}
            </ul>
          </div>
        </section>
      )}
      <section className="plugin-section">
        <h3>插件信息</h3>
        <dl className="plugin-meta">
          {release && (
            <>
              <div>
                <dt>适用平台</dt>
                <dd>{release.platforms.map(item => pluginPlatformLabels[item]).join('、')}</dd>
              </div>
              <div>
                <dt>应用版本</dt>
                <dd>{release.minAppVersion} 及以上</dd>
              </div>
              {release.minWebView && (
                <div>
                  <dt>页面 WebView</dt>
                  <dd>
                    {release.platforms
                      .flatMap(item => {
                        const minimum = release.minWebView?.[item]
                        return minimum ? [`${pluginPlatformLabels[item]} ${minimum}+`] : []
                      })
                      .join('、')}
                  </dd>
                </div>
              )}
              {platform && !release.platforms.includes(platform) && (
                <div>
                  <dt>当前设备</dt>
                  <dd>{pluginPlatformLabels[platform]}</dd>
                </div>
              )}
              <div>
                <dt>权限</dt>
                <dd>{release.permissions.length ? release.permissions.map(pluginPermissionLabel).join('、') : '无额外权限'}</dd>
              </div>
            </>
          )}
          <div>
            <dt>插件 ID</dt>
            <dd>{entry.id}</dd>
          </div>
        </dl>
      </section>
    </>
  )
}

export function PluginOwnershipBadge({display}: Readonly<{display?: PluginDisplay}>) {
  return display ? (
    <span className="plugin-ownership-badge" data-ownership={display.official ? 'official' : 'community'}>
      {display.official ? '官方' : '社区'}
    </span>
  ) : null
}

function PluginContacts({display}: Readonly<{display: PluginDisplay}>) {
  const [failed, setFailed] = useState(false)
  const {author, maintainers, repository, supportUrl, official} = display
  if (official && !author?.description && !author?.url && !maintainers.length && !repository && !supportUrl) return null

  function external(url: string | undefined, label: ReactNode) {
    const href = pluginDisplayLink(url)
    if (!href) return <>{label}</>
    return (
      <a
        className="plugin-external-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={event => {
          if (!isTauri()) return
          event.preventDefault()
          setFailed(false)
          void invoke('extension_open_external', {url: href}).catch(() => setFailed(true))
        }}
      >
        {label}
      </a>
    )
  }

  return (
    <section className="plugin-section">
      <h3>维护与反馈</h3>
      <dl className="plugin-meta">
        {(author?.description || author?.url) && (
          <div>
            <dt>作者简介</dt>
            <dd>
              {author.description}
              {author.url && <div>{external(author.url, '作者主页')}</div>}
            </dd>
          </div>
        )}
        {maintainers.length > 0 && (
          <div>
            <dt>维护者</dt>
            <dd>
              <ul className="plugin-maintainers">
                {maintainers.map(({name, url}, index) => (
                  <li key={index}>{external(url, name)}</li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {repository && (
          <div>
            <dt>源码仓库</dt>
            <dd>{external(repository, '查看源码')}</dd>
          </div>
        )}
        {supportUrl && (
          <div>
            <dt>问题反馈</dt>
            <dd>{external(supportUrl, '前往反馈页')}</dd>
          </div>
        )}
      </dl>
      {!official && <p className="plugin-message">此插件由社区作者独立维护，请通过插件仓库或反馈页联系维护者。</p>}
      {failed && (
        <p className="plugin-message plugin-error" role="alert">
          无法打开链接，请重试。
        </p>
      )}
    </section>
  )
}

function PluginScreenshots({entry}: Readonly<{entry: PluginEntry}>) {
  const [selected, setSelected] = useState<number>()
  const caption = (index: number) => `${entry.name}预览 ${index + 1}`
  return (
    <section className="plugin-section">
      <h3>预览</h3>
      <div className="plugin-screenshots">
        {entry.screenshots.map((asset, index) => (
          <button type="button" key={asset} aria-label={`放大${caption(index)}`} onClick={() => setSelected(index)}>
            <PluginImage asset={asset} alt={caption(index)} />
          </button>
        ))}
      </div>
      {selected !== undefined && (
        <SharedDialog title={caption(selected)} className="plugin-screenshot-dialog" onClose={() => setSelected(undefined)}>
          <PluginImage asset={entry.screenshots[selected]} alt={caption(selected)} eager />
        </SharedDialog>
      )}
    </section>
  )
}

function PluginThemeChoices({plugin}: Readonly<{plugin: string}>) {
  const declarations = useDesktopExtensions(state => state.extensions.find(({manifest}) => manifest.id === plugin)?.manifest.contributes?.themes)
  const selected = useDesktopExtensions(state => (state.selectedTheme?.plugin === plugin ? state.selectedTheme.id : undefined))
  const choices = themeDeclarations(declarations)
  if (!choices.length) return null
  return (
    <section className="plugin-section">
      <h3>外观</h3>
      <div className="theme-options" role="group" aria-label="插件主题">
        {choices.map(theme => (
          <button key={theme.id} type="button" aria-pressed={selected === theme.id} className={selected === theme.id ? 'selected' : undefined} onClick={() => requestExtensionTheme({plugin, themeId: theme.id})}>
            {theme.title}
          </button>
        ))}
      </div>
    </section>
  )
}

export function PluginIcon({entry}: Readonly<{entry: PluginEntry}>) {
  const Icon = categoryIcons[entry.category as keyof typeof categoryIcons] ?? Puzzle
  return (
    <span className="plugin-icon" data-category={entry.category}>
      <Icon size={21} aria-hidden="true" />
      {entry.icon && <PluginImage key={entry.icon} asset={entry.icon} alt="" />}
    </span>
  )
}

const assetOrigins = ['https://bilimusic.cn/plugin-registry/', 'https://raw.giteeusercontent.com/yoaker/BiliMusic-Plugins/raw/main/plugin-registry/']
function PluginImage({asset, alt, eager = false}: Readonly<{asset: string; alt: string; eager?: boolean}>) {
  const [originIndex, setOrigin] = useState(0)
  const origin = assetOrigins[originIndex]
  if (!origin) return null
  return <img src={origin + asset} alt={alt} loading={eager ? 'eager' : 'lazy'} decoding="async" onError={() => setOrigin(index => index + 1)} />
}
